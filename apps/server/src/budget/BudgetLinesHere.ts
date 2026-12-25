import {
  type AuthSessionId,
  CommandId,
  type EnvironmentId,
  ForwardCompatibleArray,
  ThreadBudgetAbove,
  ThreadBudgetError,
  type ThreadBudgetId,
  type ThreadBudgetLateThread,
  ThreadBudgetLinkedMachine,
  type ThreadBudgetLinesInput,
  type ThreadBudgetLinesResult,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ensurePeerLinkSessions,
  type PeerLinkSession,
  peerLinkSessions,
  setHoldsBudgetLines,
} from "../auth/peerLinkSessions.ts";
import * as LinkStops from "../auth/LinkStops.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as BudgetCounting from "./BudgetCounting.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import {
  type HeldLine,
  heldLineOf,
  isHeldOut,
  linedThreadsOf,
  type LinedThreads,
  lineKey,
  linesAfterWrite,
} from "./budgetLines.ts";
import {
  costsOf,
  costsStoredIn,
  highestCosts,
  jointCount,
  linkedOf,
  type LinkedCount,
  type MachineCosts,
  silentUsdOf,
  summedCosts,
} from "./budgetMachines.ts";
import { areAtRest, type BudgetTree, COUNT_AT_REST_EVERY_MS } from "./budgetTree.ts";

const ENDS_AFTER = { minutes: 2 } as const;
const KEEP_SHARE = 0.05;
const KEEP_USD_WITHOUT_AMOUNT = 5;
const THREADS_AT_ONCE = 500;

export interface ManagedElsewhere {
  readonly linkSessionId: string;
  readonly environmentId: EnvironmentId;
  readonly dueAt: DateTime.Utc | null;
  readonly late: ThreadBudgetLateThread | null;
}

export class BudgetLinesHere extends Context.Service<
  BudgetLinesHere,
  {
    readonly take: (
      sessionId: AuthSessionId,
      input: ThreadBudgetLinesInput,
    ) => Effect.Effect<ThreadBudgetLinesResult, ThreadBudgetError>;
    readonly lined: Effect.Effect<ReadonlyArray<ThreadId>, ThreadBudgetError>;
    readonly held: (
      tree: BudgetTree,
      now: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<HeldLine>, ThreadBudgetError>;
    readonly keepManaged: (managed: ReadonlyArray<ManagedElsewhere>) => Effect.Effect<void>;
    readonly keepStopped: (counts: ReadonlyMap<AuthSessionId, number>) => Effect.Effect<void>;
  }
>()("t3/budget/BudgetLinesHere") {}

const decodeLines = Schema.decodeUnknownOption(
  Schema.fromJsonString(ForwardCompatibleArray(ThreadBudgetAbove)),
);
const Machines = Schema.fromJsonString(ForwardCompatibleArray(ThreadBudgetLinkedMachine));
const decodeMachines = Schema.decodeUnknownOption(Machines);
const encodeMachines = Schema.encodeSync(Machines);

interface LineUse {
  readonly usedUsd: number;
  readonly savedUsd: number;
  readonly machines: MachineCosts;
}

interface LineCount {
  readonly usedUsd: number;
  readonly machines: MachineCosts;
  readonly there: LinkedCount | null;
}

const NOT_COUNTED: LineCount = { usedUsd: 0, machines: new Map(), there: null };

interface LinedRow {
  readonly thread_id: string;
  readonly link_session: string | null;
  readonly budgets_above: string | null;
}

const ensureTables = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* ensurePeerLinkSessions(sql);
  yield* sql`
    CREATE TABLE IF NOT EXISTS budget_line_sets (
      session_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS budget_line_use (
      session_id TEXT NOT NULL,
      budget_id TEXT NOT NULL,
      used_usd REAL NOT NULL,
      machines_json TEXT NOT NULL,
      PRIMARY KEY (session_id, budget_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_budget_lines_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.budgetsAbove[0].id') END IS NOT NULL
  `;
});

const hasEnded = ({ revokedAt, expiresAt }: PeerLinkSession) =>
  revokedAt !== null || expiresAt === null;

const hasExpired = ({ expiresAt }: PeerLinkSession, now: DateTime.Utc) =>
  expiresAt !== null && Date.parse(expiresAt) <= now.epochMilliseconds;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { dispatch } = yield* Orchestrator.OrchestratorV2;
  const counting = yield* BudgetCounting.BudgetCounting;
  const figures = yield* BudgetFigures.BudgetFigures;
  const linkStops = yield* LinkStops.LinkStops;
  const oneAtATime = yield* Semaphore.make(1);
  yield* ensureTables(sql).pipe(Effect.orDie);

  const uses = new Map<string, LineUse>();
  const countedAtMs = new Map<string, number>();
  let managedElsewhere: ReadonlyArray<ManagedElsewhere> = [];

  const failed = (cause: unknown) =>
    new ThreadBudgetError({
      reason: "failed",
      detail: "The budgets of linked machines could not be read or saved.",
      cause,
    });

  const linedRow = sql`
    SELECT t.thread_id,
      json_extract(t.payload_json, '$.linkOrigin.sessionId') AS link_session,
      json_extract(t.payload_json, '$.budgetsAbove') AS budgets_above
    FROM orchestration_v2_projection_threads t
  `;
  const linedRows = sql<LinedRow>`
    ${linedRow}
    WHERE CASE WHEN json_valid(t.payload_json)
      THEN json_extract(t.payload_json, '$.budgetsAbove[0].id') END IS NOT NULL
  `.pipe(NodeSqliteClient.readOnly);

  const rowsOf = Effect.fnUntraced(function* (threadIds: ReadonlyArray<ThreadId>) {
    const read = yield* Effect.forEach(
      Arr.chunksOf(threadIds, THREADS_AT_ONCE),
      (ids) => sql<LinedRow>`${linedRow} WHERE t.thread_id IN ${sql.in(ids)}`,
    );
    return read.flat();
  });

  const linesOf = (row: LinedRow) => Option.getOrElse(decodeLines(row.budgets_above), () => []);

  const revisionOf = Effect.fnUntraced(function* (sessionId: AuthSessionId) {
    const rows = yield* sql<{ readonly revision: number }>`
      SELECT revision FROM budget_line_sets WHERE session_id = ${sessionId}
    `;
    return rows[0]?.revision ?? null;
  });

  const useOf = Effect.fnUntraced(function* (
    line: Pick<ThreadBudgetAbove, "linkSessionId" | "id">,
  ) {
    const known = uses.get(lineKey(line));
    if (known !== undefined) return known;
    const rows = yield* sql<{ readonly used_usd: number; readonly machines_json: string }>`
      SELECT used_usd, machines_json FROM budget_line_use
      WHERE session_id = ${line.linkSessionId} AND budget_id = ${line.id}
    `;
    return rows.reduce<LineUse>(
      (_, row) => ({
        usedUsd: row.used_usd,
        savedUsd: row.used_usd,
        machines: highestCosts(
          costsStoredIn(Option.getOrElse(decodeMachines(row.machines_json), () => [])),
        ),
      }),
      { usedUsd: 0, savedUsd: 0, machines: new Map() },
    );
  });

  const saveUse = (
    { linkSessionId, id }: Pick<ThreadBudgetAbove, "linkSessionId" | "id">,
    { usedUsd, machines }: Pick<LineUse, "usedUsd" | "machines">,
  ) => sql`
    INSERT INTO budget_line_use (session_id, budget_id, used_usd, machines_json)
    VALUES (${linkSessionId}, ${id}, ${usedUsd}, ${encodeMachines(linkedOf(machines))})
    ON CONFLICT (session_id, budget_id) DO UPDATE SET
      used_usd = MAX(used_usd, excluded.used_usd),
      machines_json = excluded.machines_json
  `;

  const takeOverUse = Effect.fnUntraced(function* (
    sessionId: AuthSessionId,
    replaced: ReadonlyArray<AuthSessionId>,
    budgetIds: ReadonlySet<ThreadBudgetId>,
  ) {
    for (const id of budgetIds) {
      let next = yield* useOf({ linkSessionId: sessionId, id });
      for (const linkSessionId of replaced) {
        const before = yield* useOf({ linkSessionId, id });
        const usedUsd = Math.max(next.usedUsd, before.usedUsd);
        next = {
          usedUsd,
          savedUsd: usedUsd,
          machines: highestCosts(costsOf(next.machines), costsOf(before.machines)),
        };
      }
      const line = { linkSessionId: sessionId, id };
      uses.set(lineKey(line), next);
      yield* saveUse(line, next);
    }
  });

  const forgetSessions = Effect.fnUntraced(function* (sessionIds: ReadonlyArray<AuthSessionId>) {
    if (sessionIds.length === 0) return;
    for (const key of uses.keys())
      if (sessionIds.some((sessionId) => key.startsWith(`${sessionId} `))) uses.delete(key);
    yield* sql`DELETE FROM budget_line_use WHERE session_id IN ${sql.in(sessionIds)}`;
    yield* Effect.forEach(sessionIds, (sessionId) => setHoldsBudgetLines(sql, sessionId, false), {
      discard: true,
    });
  });

  const write = Effect.fnUntraced(function* (
    row: LinedRow,
    replaces: ReadonlyArray<AuthSessionId>,
    lines: ReadonlyArray<ThreadBudgetAbove>,
  ) {
    if (linesAfterWrite(linesOf(row), { replaces, lines }) === null) return;
    yield* dispatch({
      type: "thread.budget-lines.write",
      commandId: CommandId.make(`server:thread-budget-lines:${yield* randomUuidV4}`),
      threadId: ThreadId.make(row.thread_id),
      replaces,
      lines,
    });
  });

  const endedSessionsOfSameMachine = Effect.fnUntraced(function* (
    sessionId: AuthSessionId,
    now: DateTime.Utc,
  ) {
    const [own] = yield* peerLinkSessions(sql, { sessionIds: [sessionId] });
    if (own === undefined || own.environmentId === null) return [];
    const sessions = yield* peerLinkSessions(sql, { machine: own.environmentId });
    return sessions
      .filter((one) => one.sessionId !== sessionId && (hasEnded(one) || hasExpired(one, now)))
      .map((one) => one.sessionId);
  });

  const answer = Effect.fnUntraced(function* (
    sessionId: AuthSessionId,
    set: Pick<ThreadBudgetLinesResult, "revision" | "isTaken" | "refusedThreadIds">,
    now: DateTime.Utc,
  ): Effect.fn.Return<ThreadBudgetLinesResult> {
    const [own] = yield* peerLinkSessions(sql, { sessionIds: [sessionId] }).pipe(
      Effect.orElseSucceed(() => []),
    );
    const managed = managedElsewhere.filter(
      ({ linkSessionId, environmentId }) =>
        linkSessionId === sessionId &&
        (own === undefined || own.environmentId === null || own.environmentId === environmentId),
    );
    const coming = managed.flatMap(({ dueAt }) =>
      dueAt !== null && DateTime.isGreaterThan(dueAt, now) ? [dueAt] : [],
    );
    return {
      ...set,
      late: managed.flatMap(({ late }) => (late === null ? [] : [late])),
      nextDueAt: coming.length === 0 ? null : coming.reduce((a, b) => DateTime.min(a, b)),
    };
  });

  const take = Effect.fn("BudgetLinesHere.take")(function* (
    sessionId: AuthSessionId,
    { revision, lines }: ThreadBudgetLinesInput,
  ) {
    const now = yield* DateTime.now;
    const known = yield* revisionOf(sessionId);
    if (known !== null && revision < known)
      return yield* answer(
        sessionId,
        { revision: known, isTaken: false, refusedThreadIds: [] },
        now,
      );
    const replaced = yield* endedSessionsOfSameMachine(sessionId, now);
    const replaces = [sessionId, ...replaced];
    const isTheirs = new Set<string | null>(replaces);
    const asked = [...new Set(lines.flatMap(({ threadIds }) => threadIds))];
    const rows = new Map((yield* rowsOf(asked)).map((row) => [row.thread_id, row]));
    const refusedThreadIds = asked.filter(
      (id) => !isTheirs.has(rows.get(id)?.link_session ?? null),
    );
    const isRefused = new Set(refusedThreadIds);
    const nextLines = new Map<ThreadId, Map<ThreadBudgetId, ThreadBudgetAbove>>();
    for (const { threadIds, ...line } of lines)
      for (const threadId of threadIds) {
        if (isRefused.has(threadId)) continue;
        const above = nextLines.get(threadId) ?? new Map<ThreadBudgetId, ThreadBudgetAbove>();
        nextLines.set(
          threadId,
          above.set(line.id, { ...line, revision, linkSessionId: sessionId }),
        );
      }
    for (const row of yield* linedRows)
      if (linesOf(row).some(({ linkSessionId }) => isTheirs.has(linkSessionId)))
        rows.set(row.thread_id, row);
    if (lines.length > 0) yield* setHoldsBudgetLines(sql, sessionId, true);
    yield* takeOverUse(sessionId, replaced, new Set(lines.map(({ id }) => id)));
    yield* Effect.forEach(
      [...rows.values()].filter(({ thread_id }) => !isRefused.has(ThreadId.make(thread_id))),
      (row) =>
        write(row, replaces, [...(nextLines.get(ThreadId.make(row.thread_id))?.values() ?? [])]),
      { discard: true },
    );
    yield* forgetSessions(replaced);
    if (lines.length === 0) yield* forgetSessions([sessionId]);
    yield* sql`
      INSERT INTO budget_line_sets (session_id, revision) VALUES (${sessionId}, ${revision})
      ON CONFLICT (session_id) DO UPDATE SET revision = excluded.revision
    `;
    if (revision !== known) yield* figures.askToLook;
    return yield* answer(sessionId, { revision, isTaken: true, refusedThreadIds }, now);
  });

  const endLinesOfEndedLinks = Effect.fnUntraced(function* (rows: ReadonlyArray<LinedRow>) {
    const sessionIds = [
      ...new Set(rows.flatMap((row) => linesOf(row).map(({ linkSessionId }) => linkSessionId))),
    ];
    if (sessionIds.length === 0) return false;
    const endsBefore = DateTime.subtract(yield* DateTime.now, ENDS_AFTER).epochMilliseconds;
    const ended = (yield* peerLinkSessions(sql, { sessionIds })).filter(
      (session) =>
        hasEnded(session) &&
        (session.revokedAt === null || Date.parse(session.revokedAt) <= endsBefore),
    );
    if (ended.length === 0) return false;
    const replaces = ended.map(({ sessionId }) => sessionId);
    yield* Effect.forEach(rows, (row) => write(row, replaces, []), { discard: true });
    yield* forgetSessions(replaces);
    return true;
  });

  const lined = Effect.gen(function* () {
    let rows = yield* linedRows;
    if (yield* endLinesOfEndedLinks(rows)) rows = yield* linedRows;
    return rows.map(({ thread_id }) => ThreadId.make(thread_id));
  }).pipe(oneAtATime.withPermits(1), Effect.mapError(failed));

  const countOf = Effect.fnUntraced(function* (groups: ReadonlyArray<LinedThreads>) {
    const bySince = Map.groupBy(groups, ({ line }) => line.startedAt.epochMilliseconds);
    const counts = new Map<string, LineCount>();
    for (const together of bySince.values()) {
      const read = yield* counting
        .readAll(
          together.flatMap(({ counted, line }) =>
            counted.map((threadId) => ({ threadId, since: line.startedAt })),
          ),
        )
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("thread-budget.lines-not-counted", { error }).pipe(
              Effect.as(new Map<ThreadId, BudgetCounting.BudgetCount>()),
            ),
          ),
        );
      for (const { key, counted } of together) {
        const found = counted.flatMap((threadId) => read.get(threadId) ?? []);
        counts.set(key, {
          usedUsd: found.reduce((sum, { usedUsd }) => sum + usedUsd, 0),
          machines: summedCosts(found.flatMap(({ machines }) => machines)),
          there: found.length < counted.length ? null : jointCount(found),
        });
      }
    }
    return counts;
  });

  const useAfter = Effect.fnUntraced(function* (
    group: LinedThreads,
    count: LineCount,
    now: DateTime.Utc,
  ) {
    const { key, line } = group;
    const before = yield* useOf(line);
    const machines = highestCosts(costsOf(before.machines), costsOf(count.machines));
    const silentUsd = silentUsdOf(machines, count.machines);
    const usedUsd = Math.max(before.usedUsd, count.usedUsd + silentUsd);
    const one = heldLineOf(group, { usedUsd, there: count.there, now });
    const keepEvery = line.stopUsd === null ? KEEP_USD_WITHOUT_AMOUNT : line.stopUsd * KEEP_SHARE;
    const unsavedUsd = usedUsd - before.savedUsd;
    const isSaved = unsavedUsd > 0 && (unsavedUsd >= keepEvery || silentUsd > 0 || isHeldOut(one));
    if (isSaved) yield* saveUse(line, { usedUsd, machines });
    uses.set(key, { usedUsd, savedUsd: isSaved ? usedUsd : before.savedUsd, machines });
    return one;
  });

  const held = Effect.fn("BudgetLinesHere.held")(function* (tree: BudgetTree, now: DateTime.Utc) {
    const groups = linedThreadsOf(tree);
    if (groups.length === 0) return [];
    const keys = new Set(groups.map(({ key }) => key));
    for (const key of countedAtMs.keys()) if (!keys.has(key)) countedAtMs.delete(key);
    const counts = yield* countOf(
      groups.filter(
        ({ key, threads, under }) =>
          !areAtRest(threads, under) ||
          now.epochMilliseconds - (countedAtMs.get(key) ?? -Infinity) >= COUNT_AT_REST_EVERY_MS,
      ),
    );
    for (const key of counts.keys()) countedAtMs.set(key, now.epochMilliseconds);
    return yield* Effect.forEach(groups, (group) =>
      useAfter(group, counts.get(group.key) ?? NOT_COUNTED, now),
    ).pipe(oneAtATime.withPermits(1));
  });

  return BudgetLinesHere.of({
    take: flow(take, oneAtATime.withPermits(1), Effect.mapError(failed)),
    lined,
    held: flow(held, Effect.mapError(failed)),
    keepManaged: Effect.fn("BudgetLinesHere.keepManaged")((managed) =>
      Effect.sync(() => {
        managedElsewhere = managed;
      }),
    ),
    keepStopped: linkStops.keep,
  });
});

export const layer = Layer.effect(BudgetLinesHere, make);
