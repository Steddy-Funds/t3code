import {
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProviderInstanceId,
  type RunId,
  type ThreadRecord,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { scrubSecrets } from "../feedback/scrubFeedback.ts";
import * as ThreadArtifacts from "../persistence/ThreadArtifacts.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ArtifactFolder from "./ArtifactFolder.ts";
import * as CloudflareArtifacts from "./CloudflareArtifacts.ts";
import {
  applyRecordChanges,
  EMPTY_RECORD,
  formatEntries,
  isUnfinished,
  type RecordEntry,
  renderRecord,
} from "./threadRecordText.ts";

/** The user's order: one writer, on the first of these that can run. */
const WRITERS: ReadonlyArray<ModelSelection> = [
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-6",
    options: [{ id: "effort", value: "medium" }],
  },
  { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" },
  { instanceId: ProviderInstanceId.make("cursor"), model: "gemini-4-neon" },
  {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.3-astra",
    options: [{ id: "reasoningEffort", value: "medium" }],
  },
];

const TICK = "15 seconds";
const MINUTE_MS = 60_000;
const AFTER_USER_MS = MINUTE_MS;
// A thread that children keep waking ends turns all the time; one update covers several.
const AFTER_TURN_MS = 5 * MINUTE_MS;
const RETRY_MS = 10 * MINUTE_MS;
const MAX_RETRY_MS = 120 * MINUTE_MS;
// Longer than every writer timing out in turn.
const LEASE_MS = 15 * MINUTE_MS;

const BATCH_CHARS = 60_000;
const USER_CHARS = 12_000;
const AGENT_CHARS = 4_000;
const OTHER_CHARS = 2_000;
/** A first message this long is worth a record at once; below it, a second one is. */
const LONG_REQUEST_CHARS = 500;

const TERMINAL = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

const isUserMessage = (message: OrchestrationV2ConversationMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.context?.guest === undefined &&
  message.scheduledTaskId === undefined;

/** Queued, or taken out of the queue: its message can still change, or was never sent. */
const isUnsent = (run: OrchestrationV2Run) =>
  run.status === "queued" || (run.status === "cancelled" && run.startedAt === null);

const isNoise = (message: OrchestrationV2ConversationMessage) =>
  message.notification !== undefined ||
  message.idleCompaction !== undefined ||
  message.workflowScript === true ||
  message.text.trim() === "" ||
  /^\/\w+$/u.test(message.text.trim());

const iso = (at: DateTime.Utc) => DateTime.formatIso(at);
/** Keeps both ends: a report's outcome is as often in its last lines as its first. */
const shorten = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.ceil(max * 0.7)).toWellFormed()}\n[…]\n${text.slice(-Math.floor(max * 0.3)).toWellFormed()}`;

interface CursorEntry extends RecordEntry {
  readonly source:
    | { readonly type: "message"; readonly id: string; readonly runOrdinal: number }
    | { readonly type: "imported" }
    | { readonly type: "answer" }
    | { readonly type: "turn"; readonly ordinal: number };
}

type History = ProjectionStore.ProjectionRecords<"messages" | "turnItems">;

/**
 * What happened after the cursor, oldest first. `runs` are the turns past it. A turn's outcome
 * comes after all its messages, and only once every turn before it has ended too, so the cursor
 * can stand for whole turns.
 */
function readEntries(
  { cursor }: ThreadRecord,
  runs: ReadonlyArray<OrchestrationV2Run>,
  { messages, turnItems }: History,
): ReadonlyArray<CursorEntry> {
  const entries: Array<CursorEntry> = [];
  const add = (
    source: CursorEntry["source"],
    kind: RecordEntry["kind"],
    at: string,
    text: string,
    max: number,
    // Scrubbed whole: a cut through a secret would leave a piece no pattern recognizes.
  ) => entries.push({ source, kind, at, text: shorten(scrubSecrets(text.trim()), max) });

  const ordered = messages
    .filter((message) => !message.streaming)
    .toSorted((a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt));
  const opening = ordered.find((message) => message.role === "user");
  const runById = new Map(runs.map((run) => [run.id, run]));
  const read = new Set(cursor.readMessageIds);
  const lastMessageAt = new Map<RunId, string>();
  for (const message of ordered) {
    const at = iso(message.createdAt);
    if (message.runId === null) {
      // Imported history belongs to no turn, and is all there before the first update.
      if (cursor.caughtUp || (cursor.importedAt !== null && at <= cursor.importedAt)) continue;
      if (isNoise(message) || message.role === "system") continue;
      const fromUser = isUserMessage(message);
      const kind = fromUser ? "user" : message.role === "assistant" ? "agent" : "other agent";
      add({ type: "imported" }, kind, at, message.text, fromUser ? USER_CHARS : OTHER_CHARS);
      continue;
    }
    const run = runById.get(message.runId);
    if (run === undefined || isUnsent(run) || message.role !== "user") continue;
    lastMessageAt.set(run.id, at);
    if (read.has(message.id) || isNoise(message)) continue;
    const kind = isUserMessage(message)
      ? "user"
      : message.context?.guest !== undefined
        ? "guest"
        : message === opening && cursor.readThrough === null
          ? "brief"
          : "other agent";
    const source = { type: "message", id: message.id, runOrdinal: run.ordinal } as const;
    const max = kind === "user" || kind === "brief" ? USER_CHARS : OTHER_CHARS;
    add(source, kind, at, message.text, max);
  }

  let endedAt = "";
  for (const run of runs.toSorted((a, b) => a.ordinal - b.ordinal)) {
    if (!TERMINAL.has(run.status)) break;
    endedAt = [
      endedAt,
      iso(run.completedAt ?? run.requestedAt),
      lastMessageAt.get(run.id) ?? "",
    ].reduce((latest, at) => (at > latest ? at : latest));
    for (const item of turnItems) {
      if (item.type !== "user_input_request" || item.runId !== run.id) continue;
      const answers = item.questionAnswer?.answers;
      if (answers === undefined) continue;
      const text = item.questions
        .map(({ id, question }) => {
          const answer = answers[id];
          return `Q: ${question.replace(/\s+/gu, " ")}\nA: ${Array.isArray(answer) ? answer.join(", ") : String(answer ?? "(none)")}`;
        })
        .join("\n");
      const at = iso(item.completedAt ?? item.updatedAt);
      add({ type: "answer" }, "user answered", at < endedAt ? at : endedAt, text, USER_CHARS);
    }
    const report = isUnsent(run)
      ? undefined
      : ordered.findLast(
          (message) =>
            message.role === "assistant" && message.runId === run.id && !isNoise(message),
        );
    const outcome = run.status === "completed" || isUnsent(run) ? "" : `(turn ${run.status}) `;
    add(
      { type: "turn", ordinal: run.ordinal },
      "agent",
      endedAt,
      `${outcome}${report?.text ?? ""}`,
      AGENT_CHARS,
    );
  }
  return entries.toSorted((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

const titleOf = (thread: { readonly title: string } | null) =>
  scrubSecrets(thread?.title ?? "Deleted thread");

const takeBatch = (entries: ReadonlyArray<CursorEntry>) => {
  let chars = 0;
  const end = entries.findIndex(({ text }, index) => {
    chars += text.length;
    return index > 0 && chars > BATCH_CHARS;
  });
  return end === -1 ? entries : entries.slice(0, end);
};

function advance(
  cursor: ThreadRecord["cursor"],
  batch: ReadonlyArray<CursorEntry>,
  openMessageIds: ReadonlyMap<string, number>,
  caughtUp: boolean,
): ThreadRecord["cursor"] {
  let { runOrdinal, importedAt, readThrough } = cursor;
  const ids = new Set(cursor.readMessageIds);
  for (const { source, at } of batch) {
    if (source.type === "turn") runOrdinal = Math.max(runOrdinal, source.ordinal);
    if (source.type === "message") ids.add(source.id);
    if (source.type === "imported") importedAt = at;
    if (readThrough === null || at > readThrough) readThrough = at;
  }
  return {
    runOrdinal,
    readMessageIds: [...ids].filter((id) => (openMessageIds.get(id) ?? 0) > runOrdinal),
    importedAt,
    readThrough,
    caughtUp: cursor.caughtUp || caughtUp,
  };
}

/**
 * Where to go on after taking a copy from Cloudflare. A restored thread numbers its next turns
 * from where the backup ended, so only turns the copy can have seen, by time, count as read.
 */
const cursorAfterRestore = (
  cursor: ThreadRecord["cursor"],
  runs: ReadonlyArray<OrchestrationV2Run>,
): ThreadRecord["cursor"] => {
  const { readThrough } = cursor;
  const seen = runs
    .filter((run) => readThrough !== null && iso(run.requestedAt) <= readThrough)
    .reduce((highest, { ordinal }) => Math.max(highest, ordinal), 0);
  return { ...cursor, runOrdinal: Math.min(cursor.runOrdinal, seen) };
};

/**
 * Keeps a record of every thread the user writes in: one background writer per server, driven by
 * the database rather than timers, so a restart loses no update.
 */
export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const folder = yield* ArtifactFolder.ArtifactFolder;
  const cloudflare = yield* CloudflareArtifacts.CloudflareArtifacts;

  // An update reads a record and writes it back a minute later; a restored copy must not land between.
  const recordLock = yield* Semaphore.make(1);

  const enabled = settings.getSettings.pipe(
    Effect.map(({ threadRecords }) => threadRecords.enabled),
    Effect.orElseSucceed(() => false),
  );

  const observe = Effect.fn("ThreadRecordWorker.observe")(
    function* (event: OrchestrationV2DomainEvent) {
      const fromUser = event.type === "message.updated" && isUserMessage(event.payload);
      const turnEnded = event.type === "run.updated" && TERMINAL.has(event.payload.status);
      if ((!fromUser && !turnEnded) || !(yield* enabled)) return;
      const now = yield* DateTime.now;
      yield* artifacts.touch({
        threadId: event.threadId,
        attach: fromUser,
        dueAt: DateTime.toEpochMillis(now) + (fromUser ? AFTER_USER_MS : AFTER_TURN_MS),
        now: iso(now),
      });
    },
    Effect.catch((cause) => Effect.logWarning("Could not note thread activity", { cause })),
  );

  const generate = Effect.fn("ThreadRecordWorker.generate")(function* (
    threadTitle: string,
    record: ThreadRecord,
    entries: ReadonlyArray<RecordEntry>,
  ) {
    for (const modelSelection of WRITERS) {
      const changes = yield* textGeneration
        .generateThreadRecord({
          cwd: folder.root,
          threadTitle: scrubSecrets(threadTitle),
          record: renderRecord(threadTitle, record),
          messages: formatEntries(entries),
          modelSelection,
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.logInfo("A thread record writer could not run", {
              instanceId: modelSelection.instanceId,
              model: modelSelection.model,
              detail: error.detail.slice(0, 200),
            }),
          ),
          Effect.option,
        );
      if (Option.isSome(changes)) {
        const { instanceId, model } = modelSelection;
        return Option.some({
          ...applyRecordChanges(record, changes.value, entries),
          writer: { instanceId, model },
        });
      }
    }
    return Option.none<ThreadRecord>();
  });

  const update = Effect.fn("ThreadRecordWorker.update")(function* (
    artifact: ThreadArtifacts.ThreadArtifact,
  ) {
    const { threadId, activity } = artifact;
    const nowUtc = yield* DateTime.now;
    const now = iso(nowUtc);
    const nowMs = DateTime.toEpochMillis(nowUtc);
    const unchanged = { threadId, activity, record: artifact.record, changed: false, now };
    const thread = yield* projections.findThread(threadId);
    if (thread === null || thread.deletedAt !== null) {
      return yield* artifacts.finish({ ...unchanged, dueAt: null });
    }

    const record = artifact.record ?? EMPTY_RECORD;
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const pending = runs.filter((run) => run.ordinal > record.cursor.runOrdinal);
    const pendingIds = pending.map(({ id }) => id);
    const history = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"], {
      messageRoles: ["user", "assistant"],
      turnItemTypes: ["user_input_request"],
      ...(record.cursor.caughtUp ? { messageRunIds: pendingIds, turnItemRunIds: pendingIds } : {}),
    });
    const ordinals = new Map(pending.map(({ id, ordinal }) => [id, ordinal]));
    const openMessageIds = new Map(
      history.messages.map(({ id, runId }): readonly [string, number] => [
        id,
        runId === null ? 0 : (ordinals.get(runId) ?? 0),
      ]),
    );
    const entries = readEntries(record, pending, history);
    const batch = takeBatch(entries);
    const rest = batch.length < entries.length;
    const dueAt = rest ? nowMs : null;
    const cursor = advance(record.cursor, batch, openMessageIds, !rest);

    if (artifact.record === null) {
      const fromUser = entries.filter(({ kind }) => kind === "user");
      const asked = entries.filter(({ kind }) => kind === "user" || kind === "brief");
      const chars = asked.reduce((total, { text }) => total + text.length, 0);
      if (fromUser.length === 0 || (fromUser.length < 2 && chars < LONG_REQUEST_CHARS)) {
        return yield* artifacts.finish({ ...unchanged, dueAt: null });
      }
    }
    const matters =
      batch.some(({ kind }) => kind === "user" || kind === "user answered" || kind === "brief") ||
      (batch.some(({ text }) => text !== "") &&
        (record.asks.some(isUnfinished) || !record.cursor.caughtUp));
    if (!matters) {
      return yield* artifacts.finish({
        ...unchanged,
        record: artifact.record === null ? null : { ...record, cursor },
        dueAt,
      });
    }

    const next = yield* generate(
      thread.title,
      record,
      batch.filter(({ text }) => text !== ""),
    );
    if (Option.isNone(next)) {
      yield* Effect.logWarning("No thread record writer could run", { threadId });
      const wait = Math.min(RETRY_MS * 2 ** Math.min(artifact.failures, 10), MAX_RETRY_MS);
      return yield* artifacts.finish({ ...unchanged, failed: true, dueAt: nowMs + wait });
    }
    yield* artifacts.finish({
      threadId,
      activity,
      record: { ...next.value, cursor },
      changed: true,
      dueAt,
      now: iso(yield* DateTime.now),
    });
  });

  const contentsOf = Effect.fnUntraced(function* (artifact: ThreadArtifacts.ThreadArtifact) {
    const thread = yield* projections.findThread(artifact.threadId);
    return {
      threadId: artifact.threadId,
      title: titleOf(thread),
      revision: artifact.revision,
      record: artifact.record,
      notes: yield* artifacts.notes(artifact.threadId),
    };
  });

  const save = Effect.fn("ThreadRecordWorker.save")(function* (
    artifact: ThreadArtifacts.ThreadArtifact,
  ) {
    const { threadId, savedCommit } = artifact;
    const thread = yield* projections.findThread(threadId);
    const remote = yield* cloudflare.remote({
      repo: yield* folder.repoName(threadId),
      description: titleOf(thread).slice(0, 200),
    });
    if (Option.isNone(remote)) return;
    const result = yield* folder.push({ threadId, savedCommit }, remote.value);
    if (result._tag === "Pushed") {
      // The folder holds what was last written, which may be behind the database by now.
      return yield* artifacts.saved({
        threadId,
        revision: artifact.writtenRevision,
        commit: result.commit,
      });
    }
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const now = yield* DateTime.now;
    yield* Effect.logInfo("Took a newer thread record back from Cloudflare", { threadId });
    yield* recordLock.withPermits(1)(
      artifacts.adopt({
        threadId,
        ...result,
        record:
          result.record === null
            ? null
            : { ...result.record, cursor: cursorAfterRestore(result.record.cursor, runs) },
        dueAt: DateTime.toEpochMillis(now),
        now: iso(now),
      }),
    );
  });

  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

  /** Updates at most one record: the thread that waited longest. */
  const updateNext = Effect.fn("ThreadRecordWorker.updateNext")(function* () {
    if (!(yield* enabled)) return;
    const now = yield* nowMs;
    const due = yield* artifacts.takeDue({ now, leaseUntil: now + LEASE_MS });
    if (Option.isSome(due)) yield* update(due.value);
  }, recordLock.withPermits(1));

  /** Writes changed folders and pushes them. One that fails waits its turn, apart from the rest. */
  const saveChanged = Effect.fn("ThreadRecordWorker.saveChanged")(function* () {
    if (!(yield* enabled)) return;
    const now = yield* nowMs;
    const retryAt = now + RETRY_MS;
    for (const artifact of yield* artifacts.unwritten(now)) {
      const { threadId, revision } = artifact;
      yield* contentsOf(artifact).pipe(
        Effect.flatMap(folder.write),
        Effect.andThen(artifacts.written(threadId, revision)),
        Effect.catch((cause) =>
          Effect.logWarning("Could not write a thread record folder", { threadId, cause }).pipe(
            Effect.andThen(artifacts.writeFailed(threadId, retryAt)),
          ),
        ),
      );
    }
    if (!(yield* cloudflare.connected)) return;
    for (const artifact of yield* artifacts.unsaved(now)) {
      const { threadId } = artifact;
      yield* save(artifact).pipe(
        Effect.catch((error) =>
          artifacts.saveFailed({
            threadId,
            retryAt,
            error:
              error._tag === "CloudflareArtifactsError" || error._tag === "ArtifactFolderError"
                ? error.message
                : "Could not save this record.",
          }),
        ),
      );
    }
  });

  const forever = <E, R>(effect: Effect.Effect<void, E, R>) =>
    forkParked(
      effect.pipe(
        Effect.catchCause((cause) => Effect.logWarning("Thread record work failed", { cause })),
        Effect.repeat(Schedule.spaced(TICK)),
      ),
    );

  const start = Effect.fn("ThreadRecordWorker.start")(function* (
    events: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>,
  ) {
    yield* forkParked(Stream.runForEach(events, observe));
    // Two loops, so slow pushes do not hold up the writer.
    yield* forever(updateNext());
    yield* forever(saveChanged());
  });
  return { observe, updateNext, saveChanged, start };
});
