import {
  EnvironmentId,
  OrchestratorMcpThreadInterruptResult,
  PEER_LINK_BUDGET_LINES_ROUTE,
  type ThreadBudgetId,
  ThreadBudgetLine,
  ThreadBudgetLinesInput,
  ThreadBudgetLinesResult,
  THREAD_USAGE_READ_MAX_THREADS,
  ThreadId,
  ThreadUsageRead,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { peerLinkSessions } from "../auth/peerLinkSessions.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { remoteThreads, senderThreadId } from "../orchestration-v2/purgedThreadUsage.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as BudgetMachineCosts from "./BudgetMachineCosts.ts";
import * as BudgetMessages from "./BudgetMessages.ts";
import {
  type BudgetOver,
  isAnotherSet,
  isOver,
  lineOf,
  linesByMachine,
  type RemoteThread,
  type WantedLines,
} from "./budgetSets.ts";

const ASK_EVERY_MS = 5 * 60_000;
const COSTS_WITHIN = Duration.seconds(8);
const THREADS_AT_ONCE = 500;
const READS = { runtimeMode: "approval-required", interactionMode: "plan" } as const;
const STOPS = { runtimeMode: "full-access", interactionMode: "default" } as const;

type LateNotice = ThreadBudgetLinesResult["late"][number];

export class BudgetLinks extends Context.Service<
  BudgetLinks,
  {
    readonly sync: (overs: ReadonlyArray<BudgetOver>) => Effect.Effect<void>;
    readonly wakeManagerHere: (linkSessionId: string, late: LateNotice) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/budget/BudgetLinks") {}

export const layerNone = Layer.succeed(BudgetLinks, {
  sync: Effect.fn("BudgetLinks.sync")(() => Effect.void),
  wakeManagerHere: Effect.fn("BudgetLinks.wakeManagerHere")(() => Effect.void),
  drain: Effect.void,
});

const Lines = Schema.fromJsonString(Schema.Array(ThreadBudgetLine));
const decodeLines = Schema.decodeUnknownOption(Lines);
const encodeLines = Schema.encodeSync(Lines);
const encodeInput = Schema.encodeSync(Schema.toCodecJson(ThreadBudgetLinesInput));
const decodeResult = Schema.decodeUnknownEffect(Schema.toCodecJson(ThreadBudgetLinesResult));

interface SentSet {
  readonly incarnation: string;
  readonly revision: number;
  readonly lines: ReadonlyArray<ThreadBudgetLine>;
  readonly isConfirmed: boolean;
}

interface MachineMemory {
  askAtMs: number;
  isAtWork: boolean;
  next: WantedLines | null;
  readonly stoppedAtUsd: Map<ThreadId, number>;
}

const ensureTables = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS budget_line_sends (
      environment_id TEXT PRIMARY KEY,
      incarnation TEXT NOT NULL,
      revision INTEGER NOT NULL,
      lines_json TEXT NOT NULL,
      confirmed INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_remote_idx
    ON orchestration_v2_projection_subagents(
      json_extract(payload_json, '$.remoteChild.environmentId'), thread_id
    )
    WHERE child_thread_id IS NULL AND json_type(payload_json, '$.remoteChild') = 'object'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_departed_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.handoff.state') END = 'departed'
  `;
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const httpClient = yield* HttpClient.HttpClient;
  const costs = yield* BudgetMachineCosts.BudgetMachineCosts;
  const messages = yield* BudgetMessages.BudgetMessages;
  const settling = yield* FiberSet.make();
  yield* ensureTables(sql).pipe(Effect.orDie);

  const memories = new Map<EnvironmentId, MachineMemory>();
  const isTold = new Set<string>();
  let workedWith: ReadonlyArray<EnvironmentId> = [];
  let listedAtMs = -Infinity;

  const memoryOf = (environmentId: EnvironmentId) => {
    const known = memories.get(environmentId);
    if (known !== undefined) return known;
    const memory: MachineMemory = {
      askAtMs: 0,
      isAtWork: false,
      next: null,
      stoppedAtUsd: new Map(),
    };
    memories.set(environmentId, memory);
    return memory;
  };

  const isDeparted = sql.literal(
    `CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.handoff.state') END = 'departed'`,
  );

  const remotesUnder = Effect.fnUntraced(function* (threadIds: ReadonlyArray<ThreadId>) {
    const found = yield* Effect.forEach(Arr.chunksOf(threadIds, THREADS_AT_ONCE), (ids) =>
      Effect.all([
        remoteThreads(sql, ids),
        sql<{
          readonly thread_id: string;
          readonly environment_id: string | null;
          readonly remote_id: string | null;
        }>`
          SELECT t.thread_id,
            json_extract(t.payload_json, '$.handoff.environmentId') AS environment_id,
            json_extract(t.payload_json, '$.handoff.threadId') AS remote_id
          FROM orchestration_v2_projection_threads t
          WHERE ${isDeparted} AND t.thread_id IN ${sql.in(ids)}
        `,
      ]),
    );
    return found.flatMap(([sent, moved]) =>
      [...sent.filter(({ delegated }) => delegated === 1), ...moved].flatMap(
        ({ thread_id, environment_id, remote_id }): ReadonlyArray<RemoteThread> =>
          environment_id === null || remote_id === null
            ? []
            : [
                {
                  parentId: ThreadId.make(thread_id),
                  environmentId: EnvironmentId.make(environment_id),
                  threadId: ThreadId.make(remote_id),
                },
              ],
      ),
    );
  });

  const machinesWorkedWith = sql<{ readonly environment_id: string | null }>`
    SELECT DISTINCT json_extract(payload_json, '$.remoteChild.environmentId') AS environment_id
    FROM orchestration_v2_projection_subagents
    WHERE child_thread_id IS NULL AND json_type(payload_json, '$.remoteChild') = 'object'
    UNION
    SELECT json_extract(t.payload_json, '$.handoff.environmentId')
    FROM orchestration_v2_projection_threads t
    WHERE ${isDeparted}
  `.pipe(
    Effect.map((rows) =>
      rows.flatMap(({ environment_id }) =>
        environment_id === null ? [] : [EnvironmentId.make(environment_id)],
      ),
    ),
  );

  const sentTo = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const rows = yield* sql<{
      readonly incarnation: string;
      readonly revision: number;
      readonly lines_json: string;
      readonly confirmed: number;
    }>`SELECT * FROM budget_line_sends WHERE environment_id = ${environmentId}`;
    return rows.map((row): SentSet => {
      const lines = decodeLines(row.lines_json);
      return {
        incarnation: row.incarnation,
        revision: row.revision,
        lines: Option.getOrElse(lines, () => []),
        isConfirmed: row.confirmed === 1 && Option.isSome(lines),
      };
    })[0];
  });

  const save = (environmentId: EnvironmentId, set: SentSet) => sql`
    INSERT INTO budget_line_sends (environment_id, incarnation, revision, lines_json, confirmed)
    VALUES (
      ${environmentId}, ${set.incarnation}, ${set.revision}, ${encodeLines(set.lines)},
      ${set.isConfirmed ? 1 : 0}
    )
    ON CONFLICT (environment_id) DO UPDATE SET
      incarnation = excluded.incarnation,
      revision = excluded.revision,
      lines_json = excluded.lines_json,
      confirmed = excluded.confirmed
  `;

  const linkNow = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    if (links.current !== undefined) return (yield* links.current(environmentId))?.incarnation;
    const link = yield* links.get(environmentId);
    return Option.isSome(link) ? DateTime.formatIso(link.value.linkedAt) : undefined;
  });

  const mayReadHere = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const now = yield* DateTime.now;
    return (yield* peerLinkSessions(sql, { machine: environmentId })).some(
      ({ revokedAt, expiresAt }) =>
        revokedAt === null && expiresAt !== null && Date.parse(expiresAt) > now.epochMilliseconds,
    );
  });

  const readCosts = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    wanted: WantedLines,
  ) {
    const costOf = new Map<ThreadId, number>();
    const bySince = Map.groupBy(wanted.values(), ({ startedAt }) => startedAt.epochMilliseconds);
    yield* Effect.forEach(
      bySince.values(),
      Effect.fnUntraced(function* (overs) {
        const [first] = overs;
        if (first === undefined) return;
        const threadIds = [...new Set(overs.flatMap((over) => over.threadIds))];
        const usdOf = yield* Effect.forEach(
          Arr.chunksOf(threadIds, THREAD_USAGE_READ_MAX_THREADS),
          (ids) =>
            peers.call({
              environmentId,
              tool: "t3_thread_usage",
              arguments: {
                threadIds: ids,
                since: DateTime.formatIso(first.startedAt),
                withinMs: Math.floor(Duration.toMillis(COSTS_WITHIN) / 2),
              },
              limits: READS,
              success: ThreadUsageRead,
              requires: {
                capability: "threadUsageTree",
                refused: "runs a T3 Code version that does not report its threads' usage.",
              },
            }),
        ).pipe(
          Effect.timeout(COSTS_WITHIN),
          Effect.map(
            (reads) =>
              new Map(
                reads
                  .flatMap(({ threads }) => threads)
                  .map(({ threadId, tree, launched }) => [
                    threadId,
                    tree.costUsd + (launched?.costUsd ?? 0),
                  ]),
              ),
          ),
          Effect.tapError((error) =>
            Effect.logDebug("thread-budget.machine-not-counted", { environmentId, error }),
          ),
          Effect.option,
        );
        for (const { id, threadIds: ids } of overs) {
          if (Option.isNone(usdOf)) {
            yield* costs.silent(id, environmentId);
            continue;
          }
          for (const threadId of ids) costOf.set(threadId, usdOf.value.get(threadId) ?? 0);
          yield* costs.answered(
            id,
            environmentId,
            ids.reduce((sum, threadId) => sum + (usdOf.value.get(threadId) ?? 0), 0),
          );
        }
      }),
      { discard: true },
    );
    return costOf;
  });

  const stopOneByOne = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    wanted: WantedLines,
    costOf: ReadonlyMap<ThreadId, number>,
    isAsked: (threadId: ThreadId) => boolean,
  ) {
    const { stoppedAtUsd } = memoryOf(environmentId);
    const now = yield* DateTime.now;
    const out = new Set(
      [...wanted.values()].flatMap((over) =>
        isOver(over, now) ? over.threadIds.filter(isAsked) : [],
      ),
    );
    for (const threadId of stoppedAtUsd.keys())
      if (!out.has(threadId)) stoppedAtUsd.delete(threadId);
    yield* Effect.forEach(
      out,
      Effect.fnUntraced(
        function* (threadId) {
          const before = stoppedAtUsd.get(threadId);
          const usd = costOf.get(threadId) ?? before ?? 0;
          if (before !== undefined && usd <= before) return;
          yield* peers.call({
            environmentId,
            tool: "t3_thread_interrupt",
            arguments: { threadId, reason: "The budget above it is used up" },
            limits: STOPS,
            success: OrchestratorMcpThreadInterruptResult,
          });
          stoppedAtUsd.set(threadId, usd);
        },
        Effect.ignoreCause({ log: true }),
      ),
      { discard: true },
    );
  });

  const post = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    { url, token }: PeerLinks.ResolvedPeerLink,
    input: ThreadBudgetLinesInput,
  ) {
    const timeout = PeerLinks.probeTimeout(url);
    return yield* Effect.gen(function* () {
      const request = yield* HttpClientRequest.post(`${url}${PEER_LINK_BUDGET_LINES_ROUTE}`).pipe(
        HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
        HttpClientRequest.bodyJson(encodeInput(input)),
      );
      const response = yield* HttpClient.withScope(httpClient).execute(request);
      if (response.status !== 200)
        return yield* Effect.logWarning("thread-budget.lines-refused", {
          environmentId,
          status: response.status,
        }).pipe(Effect.as(null));
      const expiresAt = Option.flatMap(
        Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
        DateTime.make,
      );
      if (Option.isSome(expiresAt)) yield* links.recordExpiry(environmentId, expiresAt.value);
      return yield* response.json.pipe(Effect.flatMap(decodeResult));
    }).pipe(
      Effect.scoped,
      Effect.timeout(timeout),
      Effect.catch((error) =>
        Effect.logDebug("thread-budget.lines-not-sent", { environmentId, error }).pipe(
          Effect.as(null),
        ),
      ),
    );
  });

  const isManagerThere = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const rows = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_subagents
      WHERE child_thread_id IS NULL AND json_type(payload_json, '$.remoteChild') = 'object'
        AND json_extract(payload_json, '$.remoteChild.environmentId') = ${environmentId}
        AND thread_id = ${threadId}
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_threads t
      WHERE ${isDeparted}
        AND json_extract(t.payload_json, '$.handoff.environmentId') = ${environmentId}
        AND ${threadId} IN (
          json_extract(t.payload_json, '$.lineage.parentThreadId'), ${senderThreadId(sql)}
        )
      LIMIT 1
    `;
    return rows.length > 0;
  });

  const wakeManagers = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    late: ThreadBudgetLinesResult["late"],
  ) {
    for (const { managerThreadId, key, text, summary } of late) {
      const told = `late:${environmentId}:${key}`;
      if (isTold.has(told) || !(yield* isManagerThere(environmentId, managerThreadId))) continue;
      if (yield* messages.wake(managerThreadId, { key: told, text, summary })) isTold.add(told);
    }
  });

  const wakeManagerHere = Effect.fn("BudgetLinks.wakeManagerHere")(
    function* (linkSessionId: string, late: LateNotice) {
      const [session] = yield* peerLinkSessions(sql, { sessionIds: [linkSessionId] });
      if (session?.environmentId != null) yield* wakeManagers(session.environmentId, [late]);
    },
    Effect.ignoreCause({ log: true }),
  );

  const knownThere = Effect.fnUntraced(function* (environmentId: EnvironmentId, over: BudgetOver) {
    if (over.leftUsd === null || over.leftUsd <= 0) return 0;
    const { machines } = yield* costs.of(over.id, over.machines);
    return machines.find((machine) => machine.environmentId === environmentId)?.usedUsd;
  });

  const settle = Effect.fn("BudgetLinks.settle")(function* (
    environmentId: EnvironmentId,
    wanted: WantedLines,
  ) {
    const memory = memoryOf(environmentId);
    const incarnation = yield* linkNow(environmentId);
    if (incarnation === undefined) {
      memories.delete(environmentId);
      yield* sql`DELETE FROM budget_line_sends WHERE environment_id = ${environmentId}`;
      return;
    }
    const sent = yield* sentTo(environmentId);
    const isAsking = (yield* Clock.currentTimeMillis) >= memory.askAtMs;
    const isOwed = sent !== undefined && (sent.lines.length > 0 || !sent.isConfirmed);
    if (wanted.size === 0 && !isOwed && !isAsking) return;

    const resolved = yield* links.resolve(environmentId).pipe(Effect.option);
    if (Option.isNone(resolved)) {
      yield* Effect.forEach(wanted.keys(), (id) => costs.silent(id, environmentId), {
        discard: true,
      });
      return;
    }
    const costOf = yield* readCosts(environmentId, wanted);
    if (resolved.value.capabilities.threadBudgets !== true) {
      memory.askAtMs = (yield* Clock.currentTimeMillis) + ASK_EVERY_MS;
      return yield* stopOneByOne(environmentId, wanted, costOf, () => true);
    }

    const isNamed = wanted.size > 0 && (yield* mayReadHere(environmentId));
    const lines: Array<ThreadBudgetLine> = [];
    for (const over of wanted.values()) {
      const usedThereUsd = yield* knownThere(environmentId, over);
      if (usedThereUsd === undefined) return;
      lines.push(lineOf({ ...over, title: isNamed ? over.title : null }, usedThereUsd));
    }
    const isSameLink = sent?.incarnation === incarnation;
    const isChanged = sent === undefined || !isSameLink || isAnotherSet(sent.lines, lines, wanted);
    if (!isChanged && sent.isConfirmed && !isAsking) return;

    let set: SentSet = isChanged
      ? { incarnation, revision: (sent?.revision ?? 0) + 1, lines, isConfirmed: false }
      : sent;
    if (isChanged) yield* save(environmentId, set);
    let answer = yield* post(environmentId, resolved.value, set);
    if (answer !== null && !answer.isTaken) {
      set = { ...set, revision: answer.revision + 1, isConfirmed: false };
      yield* save(environmentId, set);
      answer = yield* post(environmentId, resolved.value, set);
    }
    if (answer === null || !answer.isTaken) return;
    if (!set.isConfirmed) yield* save(environmentId, { ...set, isConfirmed: true });
    const nowMs = yield* Clock.currentTimeMillis;
    memory.askAtMs = Math.min(
      nowMs + ASK_EVERY_MS,
      answer.nextDueAt?.epochMilliseconds ?? Infinity,
    );
    for (const { id, usedUsd } of answer.used)
      if (wanted.has(id)) yield* costs.answered(id, environmentId, usedUsd);
    const isRefused = new Set(answer.refusedThreadIds);
    yield* stopOneByOne(environmentId, wanted, costOf, (threadId) => isRefused.has(threadId));
    yield* wakeManagers(environmentId, answer.late);
  });

  const settleLatest = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    wanted: WantedLines,
  ) {
    const memory = memoryOf(environmentId);
    if (memory.isAtWork) {
      memory.next = wanted;
      return;
    }
    memory.isAtWork = true;
    yield* Effect.gen(function* () {
      let now: WantedLines | null = wanted;
      while (now !== null) {
        memory.next = null;
        yield* settle(environmentId, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread-budget.machine-not-settled", { environmentId, cause }),
          ),
        );
        now = memory.next;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          memory.isAtWork = false;
        }),
      ),
      FiberSet.run(settling),
    );
  });

  const sync = Effect.fn("BudgetLinks.sync")(
    function* (overs: ReadonlyArray<BudgetOver>) {
      if (links.disabled !== undefined) return;
      const nowMs = yield* Clock.currentTimeMillis;
      if (nowMs - listedAtMs >= ASK_EVERY_MS) {
        workedWith = yield* machinesWorkedWith;
        listedAtMs = nowMs;
      }
      const threadIds = [...new Set(overs.flatMap((over) => over.threadIds))];
      const wanted = linesByMachine(overs, yield* remotesUnder(threadIds));
      const sent = yield* sql<{ readonly environment_id: string }>`
        SELECT environment_id FROM budget_line_sends
      `;
      const machines = new Set([
        ...wanted.keys(),
        ...workedWith,
        ...sent.map(({ environment_id }) => EnvironmentId.make(environment_id)),
      ]);
      const none: WantedLines = new Map<ThreadBudgetId, BudgetOver>();
      yield* Effect.forEach(
        machines,
        (environmentId) => settleLatest(environmentId, wanted.get(environmentId) ?? none),
        { discard: true },
      );
    },
    Effect.catchCause((cause) => Effect.logWarning("thread-budget.links-not-told", { cause })),
  );

  return BudgetLinks.of({
    sync,
    wakeManagerHere,
    drain: FiberSet.awaitEmpty(settling),
  });
});

export const layer = Layer.effect(BudgetLinks, make);
