import { type ThreadId, TurnTokenUsage, type UsageReadError } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceSqlError } from "../persistence/Errors.ts";
import { forkParked } from "../serverActivation.ts";
import {
  correctSessionTurns,
  countedBeyondLog,
  loggedRequests,
  type SessionLog,
} from "./turnUsageCorrection.ts";
import { type AllowedTranscripts, UsageService } from "./UsageService.ts";
import {
  listTranscriptFiles,
  readTranscriptRecords,
  type TranscriptFile,
} from "./usageTranscriptReader.ts";

/** Subagents run on after their turn. Waiting for most of them saves reading a session again. */
const SETTLE = Duration.minutes(30);
const SWEEP_INTERVAL = Duration.minutes(30);
/** Time left idle after a session, as a multiple of the time it took. */
const IDLE_SHARE = 3;
const WRITE_CHUNK = 500;
/** Raised with `recordedSessions` naming the corrections an older rule got wrong. */
const COUNTING_RULE = 2;

const UsageJson = Schema.fromJsonString(TurnTokenUsage);
const decodeUsage = Schema.decodeUnknownOption(UsageJson);
const encodeUsage = Schema.encodeSync(UsageJson);

export interface TurnUsageCorrection {
  readonly completedAt: string;
  readonly usage: TurnTokenUsage;
}

/**
 * Turns whose recorded usage has gaps (stopped before it was measured, or stored without what its
 * price depends on), counted again from the provider's own session logs. The turns themselves stay
 * as recorded: corrections are kept beside them and win when a thread's usage is read.
 */
export class TurnUsageCorrections extends Context.Service<
  TurnUsageCorrections,
  {
    /** By provider turn id. One whose `completedAt` is not the turn's is of an earlier ending. */
    readonly forThreads: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyMap<string, TurnUsageCorrection>, PersistenceSqlError>;
    /** Corrects every turn that needs it, a session at a time, and returns how many it wrote. */
    readonly sweep: Effect.Effect<number, PersistenceSqlError | UsageReadError>;
  }
>()("t3/usage/TurnUsageCorrections") {}

/** A session's ended turns under one provider thread. */
interface RecordedSession {
  readonly driver: string;
  readonly instance_id: string;
  readonly session_id: string;
  readonly provider_thread_id: string;
  /** Size of the logs its corrections were counted from, null without any. */
  readonly log_bytes: number | null;
  readonly has_uncorrected: number;
  readonly has_gap: number;
  /** An older rule kept a record beside the requests it counts, which other turns were given. */
  readonly has_outdated: number;
}

type LogFile = TranscriptFile & { readonly main: boolean };

export const make = Effect.fn("TurnUsageCorrections.make")(function* (
  allowedTranscripts: UsageService["Service"]["allowedTranscripts"],
) {
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;

  const sqlError = (operation: string) =>
    Effect.mapError(
      (cause: unknown) =>
        new PersistenceSqlError({ operation: `TurnUsageCorrections.${operation}`, cause }),
    );

  // Fork-only table: a numbered migration would collide with main's next migration id, and a build
  // without it would refuse the database. `usage_json` is null where the logs show nothing.
  // `log_bytes` is the size of the session's logs then: once they grew, it is counted again.
  yield* sql`
    CREATE TABLE IF NOT EXISTS turn_usage_corrections (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      usage_json TEXT,
      log_bytes INTEGER NOT NULL,
      corrected_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('turn_usage_corrections')
  `;
  if (!columns.some((column) => column.name === "counting_rule")) {
    yield* sql`
      ALTER TABLE turn_usage_corrections ADD COLUMN counting_rule INTEGER NOT NULL DEFAULT 1
    `;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS turn_usage_corrections_thread_idx
    ON turn_usage_corrections(thread_id)
  `;

  const forThreads = Effect.fn("TurnUsageCorrections.forThreads")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    const corrections = new Map<string, TurnUsageCorrection>();
    if (threadIds.length === 0) return corrections;
    const rows = yield* sql<{
      readonly provider_turn_id: string;
      readonly completed_at: string;
      readonly usage_json: string;
    }>`
      SELECT provider_turn_id, completed_at, usage_json
      FROM turn_usage_corrections
      WHERE thread_id IN ${sql.in(threadIds)} AND usage_json IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
    for (const row of rows) {
      const usage = decodeUsage(row.usage_json);
      if (Option.isNone(usage)) continue;
      corrections.set(row.provider_turn_id, { completedAt: row.completed_at, usage: usage.value });
    }
    return corrections;
  }, sqlError("forThreads"));

  // A turn's own attempt names the session it ran in; its provider thread may have moved on since.
  const sessionId = sql.literal(`COALESCE(
    json_extract(attempt.payload_json, '$.nativeThreadId'),
    json_extract(provider.payload_json, '$.nativeThreadRef.nativeId')
  )`);

  // A turn without a correction is due when its record has gaps, and also when its session has one:
  // the correction may hold requests this turn's record counts too.
  const recordedSessions = (settledBefore: string) =>
    sql<RecordedSession>`
      SELECT provider.driver AS driver, provider.provider_instance_id AS instance_id,
        ${sessionId} AS session_id, turn.provider_thread_id,
        MAX(correction.log_bytes) AS log_bytes,
        MAX(correction.provider_turn_id IS NULL) AS has_uncorrected,
        MAX(correction.provider_turn_id IS NULL AND COALESCE(
          json_extract(turn.payload_json, '$.turnTokenUsage.usageStatus') = 'complete'
          AND json_extract(turn.payload_json, '$.turnTokenUsage.hasSubagents') = 0
          AND EXISTS (
            SELECT 1 FROM json_each(turn.payload_json, '$.turnTokenUsage.modelUsage')
            WHERE json_extract(value, '$.modelCalls') IS NOT NULL
          ), 0) = 0) AS has_gap,
        MAX(COALESCE(correction.counting_rule < ${COUNTING_RULE}
          AND correction.usage_json IS NULL
          AND correction.log_bytes > 0
          AND (json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens') > 0
            OR json_extract(turn.payload_json, '$.turnTokenUsage.otherUsage.inputTokens') > 0
          ), 0)) AS has_outdated
      FROM orchestration_v2_projection_provider_turns turn
      JOIN orchestration_v2_projection_provider_threads provider
        ON provider.provider_thread_id = turn.provider_thread_id
      LEFT JOIN orchestration_v2_projection_run_attempts attempt
        ON attempt.attempt_id = turn.run_attempt_id
      LEFT JOIN turn_usage_corrections correction
        ON correction.provider_turn_id = turn.provider_turn_id
        AND correction.completed_at = turn.completed_at
      WHERE provider.driver IN ('claudeAgent', 'codex')
        AND turn.started_at IS NOT NULL
        AND turn.completed_at < ${settledBefore}
        AND ${sessionId} IS NOT NULL
      GROUP BY provider.driver, provider.provider_instance_id, ${sessionId},
        turn.provider_thread_id
      ORDER BY MAX(turn.completed_at) DESC
    `.pipe(NodeSqliteClient.readOnly, sqlError("recordedSessions"));

  const sessionTurns = (session: RecordedSession, providerThreadIds: ReadonlyArray<string>) =>
    sql<{
      readonly id: string;
      readonly thread_id: string;
      readonly started_at: string;
      readonly completed_at: string | null;
      readonly usage_json: string | null;
    }>`
      SELECT turn.provider_turn_id AS id, turn.thread_id, turn.started_at, turn.completed_at,
        json_extract(turn.payload_json, '$.turnTokenUsage') AS usage_json
      FROM orchestration_v2_projection_provider_turns turn
      JOIN orchestration_v2_projection_provider_threads provider
        ON provider.provider_thread_id = turn.provider_thread_id
      LEFT JOIN orchestration_v2_projection_run_attempts attempt
        ON attempt.attempt_id = turn.run_attempt_id
      WHERE turn.provider_thread_id IN (
          SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id IN ${sql.in(providerThreadIds)}
          UNION
          SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
          WHERE driver = ${session.driver} AND provider_instance_id = ${session.instance_id}
            AND CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END = ${session.session_id}
        )
        AND turn.started_at IS NOT NULL
        AND ${sessionId} = ${session.session_id}
    `.pipe(NodeSqliteClient.readOnly, sqlError("sessionTurns"));

  /** The logs of the wanted sessions by session id, subagents' beside the session's own. */
  const findLogs = Effect.fn("TurnUsageCorrections.findLogs")(function* (
    { provider, dirs }: AllowedTranscripts,
    wanted: ReadonlySet<string>,
  ) {
    // A provider that never ran here has no folder, which is no failure to read one.
    const present = yield* Effect.filter(dirs, (dir) =>
      fileSystem.exists(dir).pipe(Effect.orElseSucceed(() => true)),
    );
    const { files, failedPaths } = yield* Effect.promise(() => listTranscriptFiles(present, 0));
    const logs = new Map<string, Array<LogFile>>();
    for (const file of files) {
      const dir = dirs.find((root) => file.path.startsWith(root + path.sep));
      if (dir === undefined) continue;
      const parts = path.relative(dir, file.path).split(path.sep);
      const name = parts.at(-1)!.replace(/\.jsonl(\.zst)?$/, "");
      // Claude: <project>/<session>.jsonl and <project>/<session>/subagents/**. Codex names a log
      // rollout-<time>-<session>, and its subagents are sessions of their own.
      const main = provider === "codex" || parts.length === 2;
      const session = provider === "codex" ? name.slice(-36) : main ? name : parts[1]!;
      if (!wanted.has(session)) continue;
      const known = logs.get(session);
      if (known === undefined) logs.set(session, [{ ...file, main }]);
      else known.push({ ...file, main });
    }
    return { logs, complete: failedPaths === 0 };
  });

  const correctSession = Effect.fn("TurnUsageCorrections.correctSession")(function* (
    transcripts: AllowedTranscripts,
    recorded: ReadonlyArray<RecordedSession>,
    files: ReadonlyArray<LogFile>,
    logBytes: number,
    /** The logs were larger when this session was last corrected. */
    shrunk: boolean,
  ) {
    const correctedAt = DateTime.formatIso(yield* DateTime.now);
    const logs: SessionLog[] = [];
    // The session's own log first: its copy of a request says which agent made it.
    for (const file of files.toSorted((a, b) => Number(b.main) - Number(a.main))) {
      const read = yield* Effect.promise(() =>
        readTranscriptRecords(file.path, transcripts.format),
      );
      // Read again at the next sweep rather than stored with a part missing.
      if (read === null) return 0;
      logs.push({
        path: file.path,
        main: file.main,
        records: read.records.concat(read.tailRecords),
      });
    }
    // Read after the logs, so every request in them finds the turn that made it.
    const turns = yield* sessionTurns(
      recorded[0]!,
      recorded.map((session) => session.provider_thread_id),
    );
    const speeds = yield* transcripts.resolveSpeeds(logs.flatMap((log) => log.records));
    const recordedTurns = turns.map((turn) => ({
      id: turn.id,
      startedMs: Date.parse(turn.started_at),
      endedMs: turn.completed_at === null ? null : Date.parse(turn.completed_at),
      usage: Option.getOrNull(decodeUsage(turn.usage_json)),
    }));
    const requests = loggedRequests(logs, speeds);
    const corrected = correctSessionTurns(recordedTurns, requests);
    const beyond = requests.length === 0 ? 0 : countedBeyondLog(recordedTurns, requests, corrected);
    if (beyond > 0) {
      yield* Effect.logWarning("A session's turns count more than its log holds.", {
        session: recorded[0]!.session_id,
        tokens: beyond,
      });
    }
    const rows = turns.flatMap((turn) => {
      if (turn.completed_at === null) return [];
      const usage = corrected.get(turn.id) ?? null;
      return [
        {
          provider_turn_id: turn.id,
          thread_id: turn.thread_id,
          completed_at: turn.completed_at,
          usage_json: usage === null ? null : encodeUsage(usage),
          log_bytes: logBytes,
          corrected_at: correctedAt,
          counting_rule: COUNTING_RULE,
        },
      ];
    });
    yield* Effect.forEach(
      Arr.chunksOf(rows, WRITE_CHUNK),
      (chunk) => sql`
        INSERT INTO turn_usage_corrections ${sql.insert(chunk)}
        ON CONFLICT (provider_turn_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          usage_json = CASE
            WHEN ${shrunk ? 1 : 0} = 1 AND completed_at = excluded.completed_at
              THEN COALESCE(excluded.usage_json, usage_json)
            ELSE excluded.usage_json
          END,
          completed_at = excluded.completed_at,
          log_bytes = excluded.log_bytes,
          corrected_at = excluded.corrected_at,
          counting_rule = excluded.counting_rule
      `,
      { discard: true },
    ).pipe(sql.withTransaction, sqlError("write"));
    return rows.filter((row) => row.usage_json !== null).length;
  });

  const sweep = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const recorded = yield* recordedSessions(
      DateTime.formatIso(DateTime.makeUnsafe(nowMs - Duration.toMillis(SETTLE))),
    );
    if (recorded.length === 0) return 0;
    let written = 0;
    let sessionsRead = 0;
    for (const transcripts of yield* allowedTranscripts) {
      // Newest first, as the rows are.
      const sessions = Map.groupBy(
        recorded.filter(
          (session) =>
            session.driver === transcripts.driver &&
            transcripts.instanceIds.has(session.instance_id),
        ),
        (session) => session.session_id,
      );
      for (const [id, rows] of sessions) {
        if (rows.every((row) => row.log_bytes === null && row.has_gap === 0)) sessions.delete(id);
      }
      if (sessions.size === 0) continue;
      const { logs, complete } = yield* findLogs(transcripts, new Set(sessions.keys()));
      for (const [session, rows] of sessions) {
        const files = logs.get(session) ?? [];
        const bytes = files.reduce((total, file) => total + file.size, 0);
        const corrected = Math.max(...rows.map((row) => row.log_bytes ?? -1));
        if (
          bytes <= corrected &&
          rows.every((row) => row.has_uncorrected === 0 && row.has_outdated === 0)
        ) {
          continue;
        }
        // An unreadable folder may hold the log, so its absence is not stored.
        if (!files.some((file) => file.main) && !complete) continue;
        const startedMs = yield* Clock.currentTimeMillis;
        written += yield* correctSession(transcripts, rows, files, bytes, bytes < corrected).pipe(
          Effect.catchTags({
            PersistenceSqlError: (cause) =>
              Effect.logWarning("A session's turn usage could not be corrected.", { cause }).pipe(
                Effect.as(0),
              ),
          }),
        );
        sessionsRead += 1;
        const tookMs = (yield* Clock.currentTimeMillis) - startedMs;
        yield* Effect.sleep(Duration.millis(tookMs * IDLE_SHARE));
      }
    }
    if (sessionsRead > 0) {
      yield* Effect.log("Corrected recorded turn usage from the providers' logs.").pipe(
        Effect.annotateLogs({ turns: written, sessions: sessionsRead }),
      );
    }
    return written;
  }).pipe(Effect.withSpan("TurnUsageCorrections.sweep"));

  return TurnUsageCorrections.of({ forThreads, sweep });
});

export const layer = Layer.effect(
  TurnUsageCorrections,
  Effect.flatMap(UsageService, (usageService) => make(usageService.allowedTranscripts)),
);

/** Sweeps after start and then at an interval, so a gap a later turn leaves closes by itself. */
export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const corrections = yield* TurnUsageCorrections;
    yield* forkParked(
      corrections.sweep.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Turn usage could not be corrected from the logs.", { cause }),
        ),
        Effect.andThen(Effect.sleep(SWEEP_INTERVAL)),
        Effect.forever,
      ),
    );
  }),
);
