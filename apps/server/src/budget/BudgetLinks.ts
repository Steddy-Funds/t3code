import {
  EnvironmentId,
  OrchestratorMcpThreadInterruptResult,
  PEER_LINK_BUDGET_LINES_ROUTE,
  ThreadBudgetLine,
  ThreadBudgetLinesInput,
  ThreadBudgetLinesResult,
  ThreadId,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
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
import * as BudgetMessages from "./BudgetMessages.ts";
import {
  type BudgetOver,
  isAnotherSet,
  isOver,
  lineOf,
  linesByMachine,
  linesThatFit,
  type RemoteThread,
  type WantedLine,
  type WantedLines,
} from "./budgetSets.ts";
import { ensureRemoteSenders } from "./RemoteSenders.ts";

const ASK_EVERY_MS = 5 * 60_000;
const THREADS_AT_ONCE = 500;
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
const Used = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number));
const decodeUsed = Schema.decodeUnknownOption(Used);
const encodeUsed = Schema.encodeSync(Used);
const encodeInput = Schema.encodeSync(Schema.toCodecJson(ThreadBudgetLinesInput));
const decodeResult = Schema.decodeUnknownEffect(Schema.toCodecJson(ThreadBudgetLinesResult));

interface SentSet {
  readonly incarnation: string;
  readonly revision: number;
  readonly lines: ReadonlyArray<ThreadBudgetLine>;
  readonly usedUsd: Readonly<Record<string, number>>;
  readonly isConfirmed: boolean;
}

interface MachineMemory {
  askAtMs: number;
  isAtWork: boolean;
  next: WantedLines | null;
  tooOldLink: string | null;
  notHeldThere: ReadonlySet<ThreadId>;
  readonly stoppedAtUsd: Map<ThreadId, number>;
  usedUsd: Map<string, number> | null;
}

const ensureTables = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* ensureRemoteSenders(sql);
  yield* sql`
    CREATE TABLE IF NOT EXISTS budget_line_sends (
      environment_id TEXT PRIMARY KEY,
      incarnation TEXT NOT NULL,
      revision INTEGER NOT NULL,
      lines_json TEXT NOT NULL,
      used_json TEXT NOT NULL,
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
      tooOldLink: null,
      notHeldThere: new Set(),
      stoppedAtUsd: new Map(),
      usedUsd: null,
    };
    memories.set(environmentId, memory);
    return memory;
  };

  const usedNowThere = (memory: MachineMemory, saved: SentSet | undefined, wanted: WantedLines) => {
    const before = memory.usedUsd ?? new Map(Object.entries(saved?.usedUsd ?? {}));
    const usedUsd = new Map<string, number>();
    memory.usedUsd = usedUsd;
    for (const { id, threadIds, usedUsd: counted } of wanted.values())
      for (const threadId of threadIds) {
        const key = `${id} ${threadId}`;
        const usd = Math.max(counted.get(threadId) ?? -1, before.get(key) ?? -1);
        if (usd >= 0) usedUsd.set(key, usd);
      }
    return ({ id, threadIds }: WantedLine) => {
      const known = threadIds.flatMap((threadId) => usedUsd.get(`${id} ${threadId}`) ?? []);
      return known.length === 0 ? null : known.reduce((sum, usd) => sum + usd, 0);
    };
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
    UNION
    SELECT environment_id FROM budget_remote_senders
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
      readonly used_json: string;
      readonly confirmed: number;
    }>`SELECT * FROM budget_line_sends WHERE environment_id = ${environmentId}`;
    return rows.map((row): SentSet => {
      const lines = decodeLines(row.lines_json);
      return {
        incarnation: row.incarnation,
        revision: row.revision,
        lines: Option.getOrElse(lines, () => []),
        usedUsd: Option.getOrElse(decodeUsed(row.used_json), () => ({})),
        isConfirmed: row.confirmed === 1 && Option.isSome(lines),
      };
    })[0];
  });

  const save = (environmentId: EnvironmentId, set: SentSet) => sql`
    INSERT INTO budget_line_sends (
      environment_id, incarnation, revision, lines_json, used_json, confirmed
    )
    VALUES (
      ${environmentId}, ${set.incarnation}, ${set.revision}, ${encodeLines(set.lines)},
      ${encodeUsed(set.usedUsd)}, ${set.isConfirmed ? 1 : 0}
    )
    ON CONFLICT (environment_id) DO UPDATE SET
      incarnation = excluded.incarnation,
      revision = excluded.revision,
      lines_json = excluded.lines_json,
      used_json = excluded.used_json,
      confirmed = excluded.confirmed
  `;

  const saveUsed = (environmentId: EnvironmentId, usedUsd: SentSet["usedUsd"]) => sql`
    UPDATE budget_line_sends SET used_json = ${encodeUsed(usedUsd)}
    WHERE environment_id = ${environmentId}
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

  const stopOneByOne = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    wanted: WantedLines,
    isAsked: (threadId: ThreadId) => boolean,
  ) {
    const { stoppedAtUsd } = memoryOf(environmentId);
    const now = yield* DateTime.now;
    const out = new Map<ThreadId, number>();
    for (const over of wanted.values())
      if (isOver(over, now))
        for (const threadId of over.threadIds.filter(isAsked))
          out.set(threadId, Math.max(out.get(threadId) ?? 0, over.usedUsd.get(threadId) ?? 0));
    for (const threadId of stoppedAtUsd.keys())
      if (!out.has(threadId)) stoppedAtUsd.delete(threadId);
    yield* Effect.forEach(
      out,
      Effect.fnUntraced(
        function* ([threadId, usd]) {
          const before = stoppedAtUsd.get(threadId);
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
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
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
      UNION ALL
      SELECT 1 FROM budget_remote_senders
      WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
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
      if (yield* messages.wake(managerThreadId, told, Effect.succeed({ text, summary })))
        isTold.add(told);
    }
  });

  const wakeManagerHere = Effect.fn("BudgetLinks.wakeManagerHere")(
    function* (linkSessionId: string, late: LateNotice) {
      const [session] = yield* peerLinkSessions(sql, { sessionIds: [linkSessionId] });
      if (session?.environmentId != null) yield* wakeManagers(session.environmentId, [late]);
    },
    Effect.ignoreCause({ log: true }),
  );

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

    if (memory.tooOldLink === incarnation && !isAsking)
      return yield* stopOneByOne(environmentId, wanted, () => true);

    const isNamed = wanted.size > 0 && (yield* mayReadHere(environmentId));
    const usedThere = usedNowThere(memory, sent, wanted);
    const all = [...wanted.values()].flatMap((over): ReadonlyArray<ThreadBudgetLine> => {
      const usedThereUsd = usedThere(over);
      const line = lineOf({ ...over, title: isNamed ? over.title : null }, usedThereUsd ?? 0);
      if (usedThereUsd !== null || line.stopUsd === null || line.stopUsd === 0) return [line];
      const stopUsd = sent?.lines.find(({ id }) => id === over.id)?.stopUsd ?? null;
      return stopUsd === null && line.dueAt === null ? [] : [{ ...line, stopUsd }];
    });
    const lines = linesThatFit(all, wanted);
    const isSameLink = sent?.incarnation === incarnation;
    const usedUsd = Object.fromEntries(memory.usedUsd ?? []);
    const isChanged = sent === undefined || !isSameLink || isAnotherSet(sent.lines, lines, wanted);
    const isUsedSaved =
      sent === undefined ||
      Object.entries(usedUsd).every(([key, usd]) => sent.usedUsd[key] === usd);
    if (!isChanged && !isUsedSaved) yield* saveUsed(environmentId, usedUsd);
    if (!isChanged && sent.isConfirmed && !isAsking)
      return yield* stopOneByOne(environmentId, wanted, (id) => memory.notHeldThere.has(id));

    const resolved = yield* links.resolve(environmentId).pipe(Effect.option);
    if (Option.isNone(resolved)) return;
    if (resolved.value.capabilities.threadBudgets !== true) {
      memory.tooOldLink = incarnation;
      memory.askAtMs = (yield* Clock.currentTimeMillis) + ASK_EVERY_MS;
      return yield* stopOneByOne(environmentId, wanted, () => true);
    }
    memory.tooOldLink = null;
    if (isChanged && lines !== all)
      yield* Effect.logWarning("thread-budget.lines-too-many", { environmentId });

    let set: SentSet = isChanged
      ? { incarnation, revision: (sent?.revision ?? 0) + 1, lines, usedUsd, isConfirmed: false }
      : { ...sent, usedUsd };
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
    const isSent = new Set(lines.flatMap(({ threadIds }) => threadIds));
    memory.notHeldThere = new Set([
      ...answer.refusedThreadIds,
      ...(lines === all ? [] : all.flatMap(({ threadIds }) => threadIds)).filter(
        (threadId) => !isSent.has(threadId),
      ),
    ]);
    yield* stopOneByOne(environmentId, wanted, (id) => memory.notHeldThere.has(id));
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
      const sent = new Map(
        (yield* sql<{ readonly environment_id: string; readonly lines_json: string }>`
          SELECT environment_id, lines_json FROM budget_line_sends
        `).map((row) => [
          EnvironmentId.make(row.environment_id),
          Option.getOrElse(decodeLines(row.lines_json), () => []),
        ]),
      );
      const wanted = linesByMachine(overs, yield* remotesUnder(threadIds), sent);
      const machines = new Set([...wanted.keys(), ...workedWith, ...sent.keys()]);
      const none: WantedLines = new Map();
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
