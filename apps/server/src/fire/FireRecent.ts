import {
  type EnvironmentId,
  type FireDelivery,
  type FirePastMoveEntry,
  type FireRecentDestination,
  type FireRecentEntry,
  type FireRoutingFeed,
  type OrchestrationV2ThreadShell,
  ThreadFired,
  ThreadId,
  type ThreadPlace,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";

const RECENT_FIRES_WINDOW_MS = 2 * 60 * 60 * 1000;
const RECENT_FIRES_LIMIT = 10;
const PAST_MOVES_LIMIT = 10;
export const PRESTART_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const WORDS_MAX_CHARS = 140;
const FOCUS_MAX_CHARS = 100;

export const FireRoutingFeedReader = Context.Reference<
  (threadId: ThreadId) => Effect.Effect<FireRoutingFeed | undefined>
>("t3/fire/FireRoutingFeedReader", {
  defaultValue: () => () => Effect.undefined,
});

export interface RecentlyStartedThread {
  readonly firedThreadId: ThreadId;
  readonly firedWords: string;
  readonly startedAt: string;
  readonly target: ThreadPlace;
}

const decodeFired = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadFired));

const collapseText = (text: string, maxChars: number): string => {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed
    .slice(0, maxChars - 1)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd()}…`;
};

export const activeDeliveriesOf = (
  deliveries: ReadonlyArray<FireDelivery>,
  pendingFollowIds: ReadonlySet<string> = new Set(),
): ReadonlyArray<FireDelivery> => {
  const byId = new Map(deliveries.map((delivery) => [delivery.id, delivery]));
  const result: FireDelivery[] = [];
  const seenTargets = new Set<string>();
  const addActive = (delivery: FireDelivery) => {
    if (pendingFollowIds.has(delivery.id)) return;
    if (delivery.state !== "sent" && !(delivery.state === "held" && !delivery.started)) return;
    const key = `${delivery.to.environmentId}:${delivery.to.threadId}`;
    if (seenTargets.has(key)) return;
    seenTargets.add(key);
    result.push(delivery);
  };
  const movedTargets = new Set<string>();
  for (const delivery of deliveries) {
    if (delivery.state === "moved" && delivery.movedTo) movedTargets.add(delivery.movedTo);
  }
  for (const delivery of deliveries) {
    if (pendingFollowIds.has(delivery.id)) continue;
    if (delivery.state === "moved") {
      if (movedTargets.has(delivery.id)) continue;
      const visited = new Set<string>([delivery.id]);
      let current: FireDelivery | undefined = delivery;
      while (current?.state === "moved" && current.movedTo && !visited.has(current.movedTo)) {
        visited.add(current.movedTo);
        current = byId.get(current.movedTo);
      }
      if (current && current.state !== "moved") addActive(current);
      continue;
    }
    if (!movedTargets.has(delivery.id)) addActive(delivery);
  }
  return result;
};

export const isPlacingShell = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "status" | "lastError" | "pendingRuntimeRequest" | "latestRunCompletedAt"
  >,
  hasPendingFollow: boolean,
): boolean => {
  if (hasPendingFollow) return true;
  if (thread.pendingRuntimeRequest || thread.lastError) return false;
  return (
    thread.status === "queued" ||
    thread.status === "preparing" ||
    thread.status === "starting" ||
    thread.status === "running" ||
    thread.status === "waiting" ||
    (thread.status === "idle" && thread.latestRunCompletedAt === null)
  );
};

const extractPastMoves = (
  entries: ReadonlyArray<{
    readonly words: string;
    readonly fired: ThreadFired;
  }>,
  here: EnvironmentId,
  limit = PAST_MOVES_LIMIT,
): ReadonlyArray<FirePastMoveEntry> => {
  const moves: Array<FirePastMoveEntry & { readonly sortMs: number }> = [];
  for (const { words, fired } of entries) {
    const byId = new Map(fired.deliveries.map((delivery) => [delivery.id, delivery]));
    const movedTargets = new Set<string>();
    for (const delivery of fired.deliveries) {
      if (delivery.state === "moved" && delivery.movedTo) movedTargets.add(delivery.movedTo);
    }
    for (const delivery of fired.deliveries) {
      if (delivery.state !== "moved" || !delivery.movedTo || movedTargets.has(delivery.id)) {
        continue;
      }
      const visited = new Set<string>([delivery.id]);
      let current: FireDelivery | undefined = delivery;
      while (current?.state === "moved" && current.movedTo && !visited.has(current.movedTo)) {
        visited.add(current.movedTo);
        current = byId.get(current.movedTo);
      }
      if (!current || current.state !== "sent") continue;
      if (
        current.to.environmentId === delivery.to.environmentId &&
        current.to.threadId === delivery.to.threadId
      ) {
        continue;
      }
      const sortMs = Date.parse(current.at);
      moves.push({
        firedAt: current.at,
        words: collapseText(delivery.focus ?? words, 120),
        from: {
          ...(delivery.to.environmentId !== here && { environmentId: delivery.to.environmentId }),
          threadId: delivery.to.threadId,
          title: delivery.to.title,
          started: delivery.started,
        },
        to: {
          ...(current.to.environmentId !== here && { environmentId: current.to.environmentId }),
          threadId: current.to.threadId,
          title: current.to.title,
        },
        sortMs: Number.isFinite(sortMs) ? sortMs : 0,
      });
    }
  }
  moves.sort((left, right) => right.sortMs - left.sortMs);
  return moves.slice(0, limit).map(({ sortMs: _sortMs, ...move }) => move);
};

interface FiredRow {
  readonly thread_id: string;
  readonly title: string;
  readonly fired_json: string;
  readonly message_text: string | null;
  readonly has_live_run: number;
  readonly run_count: number;
  readonly has_pending_request: number;
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const here = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;

  const hasTable = (name: string) =>
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${name}`.pipe(
      Effect.map((rows) => rows.length > 0),
    );

  const pendingFollowSets = Effect.gen(function* () {
    if (!(yield* hasTable("fire_follow_outbox"))) {
      return { deliveryIds: new Set<string>(), sourceThreads: new Set<string>() };
    }
    const rows = yield* sql<{
      readonly delivery_id: string;
      readonly source: string | null;
    }>`
      SELECT delivery_id, json_extract(payload_json, '$.source') AS source
      FROM fire_follow_outbox
    `;
    const deliveryIds = new Set<string>();
    const sourceThreads = new Set<string>();
    for (const row of rows) {
      deliveryIds.add(row.delivery_id);
      if (row.source) sourceThreads.add(row.source);
    }
    return { deliveryIds, sourceThreads };
  });

  const readFeed = Effect.fn("FireRecent.readFeed")(
    function* (excludeThreadId: ThreadId) {
      if (!(yield* hasTable("orchestration_v2_projection_threads"))) return undefined;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const { deliveryIds: pendingFollowDeliveryIds, sourceThreads: pendingFollowSources } =
        yield* pendingFollowSets;

      const recentRows = yield* sql<FiredRow>`
      SELECT
        t.thread_id,
        t.title,
        json_extract(t.payload_json, '$.fired') AS fired_json,
        json_extract(m.payload_json, '$.text') AS message_text,
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = t.thread_id
            AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ) AS has_live_run,
        (
          SELECT COUNT(*) FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = t.thread_id
        ) AS run_count,
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests req
          WHERE req.thread_id = t.thread_id
            AND req.status = 'pending'
        ) AS has_pending_request
      FROM orchestration_v2_projection_threads t
      LEFT JOIN orchestration_v2_projection_messages m
        ON m.thread_id = t.thread_id
       AND m.message_id = json_extract(t.payload_json, '$.fired.messageId')
      WHERE t.deleted_at IS NULL
        AND t.thread_id != ${excludeThreadId}
        AND json_valid(t.payload_json)
        AND json_extract(t.payload_json, '$.fired.messageId') IS NOT NULL
      ORDER BY json_extract(t.payload_json, '$.fired.firedAt') DESC, t.created_at DESC
      LIMIT 30
    `;

      const recentFires: Array<FireRecentEntry & { readonly sortMs: number }> = [];
      for (const row of recentRows) {
        const parsed = decodeFired(row.fired_json);
        if (parsed._tag === "None") continue;
        const fired = parsed.value;
        const firedMs = Date.parse(fired.firedAt);
        if (!Number.isFinite(firedMs) || nowMs - firedMs > RECENT_FIRES_WINDOW_MS) continue;
        const active = activeDeliveriesOf(fired.deliveries, pendingFollowDeliveryIds);
        const stillPlacing =
          active.length === 0 &&
          (pendingFollowSources.has(row.thread_id) ||
            (row.has_pending_request === 0 && (row.has_live_run === 1 || row.run_count === 0)));
        const destinations: FireRecentDestination[] = active.map((delivery) => ({
          ...(delivery.to.environmentId !== here && { environmentId: delivery.to.environmentId }),
          threadId: delivery.to.threadId,
          title: delivery.to.title,
          started: delivery.started,
          state: delivery.state === "moved" ? null : delivery.state,
          ...(delivery.focus && { focus: collapseText(delivery.focus, FOCUS_MAX_CHARS) }),
        }));
        recentFires.push({
          firedThreadId: ThreadId.make(row.thread_id),
          firedAt: fired.firedAt,
          words: collapseText(row.message_text ?? row.title, WORDS_MAX_CHARS),
          status: destinations.length > 0 ? "delivered" : stillPlacing ? "placing" : "not_placed",
          destinations,
          sortMs: firedMs,
        });
      }
      recentFires.sort((left, right) => right.sortMs - left.sortMs);

      const movedRows = yield* sql<{
        readonly thread_id: string;
        readonly title: string;
        readonly fired_json: string;
        readonly message_text: string | null;
      }>`
      SELECT
        t.thread_id,
        t.title,
        json_extract(t.payload_json, '$.fired') AS fired_json,
        json_extract(m.payload_json, '$.text') AS message_text
      FROM orchestration_v2_projection_threads t
      LEFT JOIN orchestration_v2_projection_messages m
        ON m.thread_id = t.thread_id
       AND m.message_id = json_extract(t.payload_json, '$.fired.messageId')
      WHERE t.deleted_at IS NULL
        AND t.thread_id != ${excludeThreadId}
        AND json_valid(t.payload_json)
        AND json_extract(t.payload_json, '$.fired.messageId') IS NOT NULL
        AND instr(t.payload_json, '"movedTo"') > 0
      ORDER BY t.updated_at DESC
      LIMIT 40
    `;

      const moveEntries: Array<{ readonly words: string; readonly fired: ThreadFired }> = [];
      for (const row of movedRows) {
        const parsed = decodeFired(row.fired_json);
        if (parsed._tag === "None") continue;
        moveEntries.push({
          words: row.message_text ?? row.title,
          fired: parsed.value,
        });
      }
      const pastMoves = extractPastMoves(moveEntries, here, PAST_MOVES_LIMIT);
      const trimmedRecent = recentFires
        .slice(0, RECENT_FIRES_LIMIT)
        .map(({ sortMs: _sortMs, ...entry }) => entry);
      if (trimmedRecent.length === 0 && pastMoves.length === 0) return undefined;
      return { recentFires: trimmedRecent, pastMoves };
    },
    Effect.orElseSucceed(() => undefined),
  );

  const recentlyStarted = Effect.fn("FireRecent.recentlyStarted")(
    function* (excludeThreadId: ThreadId, windowMs = PRESTART_DEDUPE_WINDOW_MS) {
      if (!(yield* hasTable("orchestration_v2_projection_threads"))) return [];
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly title: string;
        readonly fired_json: string;
        readonly message_text: string | null;
      }>`
      SELECT
        t.thread_id,
        t.title,
        json_extract(t.payload_json, '$.fired') AS fired_json,
        json_extract(m.payload_json, '$.text') AS message_text
      FROM orchestration_v2_projection_threads t
      LEFT JOIN orchestration_v2_projection_messages m
        ON m.thread_id = t.thread_id
       AND m.message_id = json_extract(t.payload_json, '$.fired.messageId')
      WHERE t.deleted_at IS NULL
        AND t.thread_id != ${excludeThreadId}
        AND json_valid(t.payload_json)
        AND json_extract(t.payload_json, '$.fired.messageId') IS NOT NULL
      ORDER BY t.updated_at DESC
      LIMIT 30
    `;
      const candidates: Array<RecentlyStartedThread & { readonly sortMs: number }> = [];
      const localIds: ThreadId[] = [];
      for (const row of rows) {
        const parsed = decodeFired(row.fired_json);
        if (parsed._tag === "None") continue;
        const active = activeDeliveriesOf(parsed.value.deliveries);
        for (const delivery of active) {
          if (!delivery.started || delivery.state !== "sent") continue;
          const startedMs = Date.parse(delivery.at);
          if (!Number.isFinite(startedMs) || nowMs - startedMs > windowMs) continue;
          if (delivery.to.environmentId === here) localIds.push(delivery.to.threadId);
          candidates.push({
            firedThreadId: ThreadId.make(row.thread_id),
            firedWords: collapseText(row.message_text ?? row.title, WORDS_MAX_CHARS),
            startedAt: delivery.at,
            target: {
              environmentId: delivery.to.environmentId,
              threadId: delivery.to.threadId,
              title: delivery.to.title,
            },
            sortMs: startedMs,
          });
        }
      }
      if (candidates.length === 0) return [];
      const openLocal = new Set<string>();
      if (localIds.length > 0) {
        const liveRows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE thread_id IN ${sql.in(localIds)}
          AND deleted_at IS NULL
          AND archived_at IS NULL
          AND json_extract(payload_json, '$.settledAt') IS NULL
      `;
        for (const row of liveRows) openLocal.add(row.thread_id);
      }
      const seen = new Set<string>();
      candidates.sort((left, right) => right.sortMs - left.sortMs);
      const results: RecentlyStartedThread[] = [];
      for (const { sortMs: _sortMs, ...entry } of candidates) {
        if (entry.target.environmentId === here && !openLocal.has(entry.target.threadId)) continue;
        const key = `${entry.target.environmentId}:${entry.target.threadId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(entry);
      }
      return results;
    },
    Effect.orElseSucceed(() => []),
  );

  return { readFeed, recentlyStarted };
});

export const layer = Layer.effect(
  FireRoutingFeedReader,
  make.pipe(Effect.map(({ readFeed }) => readFeed)),
);
