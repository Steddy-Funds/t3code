import {
  type ComputeDigest,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProviderInstanceId,
  type RunId,
  type ThreadId,
  type ThreadRecord,
  ThreadRecordRemoveError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ComputeService } from "../compute/ComputeService.ts";
import { digest } from "../compute/Core.ts";
import type { KeptFiles } from "../compute/KeptFiles.ts";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { scrubSecrets } from "../feedback/scrubFeedback.ts";
import { isMailReply } from "../mailbox/mailReplyMessage.ts";
import * as ThreadArtifacts from "../persistence/ThreadArtifacts.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ArtifactFolder from "./ArtifactFolder.ts";
import * as CloudflareArtifacts from "./CloudflareArtifacts.ts";
import { MAX_NOTE_BYTES, noteText } from "./readNoteFile.ts";
import {
  applyRecordChanges,
  describeChange,
  EMPTY_RECORD,
  foldedName,
  formatEntries,
  goalIn,
  isGoal,
  isKeptNote,
  isUnfinished,
  keptNoteName,
  type RecordEntry,
  renderRecord,
  scrubNote,
} from "./threadRecordText.ts";
import { fit, mailReplyWrittenOut, pageInput, shorten, writtenOut } from "./userWords.ts";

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

/** What a record holds of the thread's `keep` folder. The rest is only in the sandbox's saves. */
const KEPT_FILES = 300;
const KEPT_BYTES = 10_000_000;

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
  (message.text.trim() === "" && (message.context?.records.length ?? 0) === 0) ||
  /^\/\w+$/u.test(message.text.trim());

const iso = (at: DateTime.Utc) => DateTime.formatIso(at);

interface CursorEntry extends RecordEntry {
  readonly source:
    /** A message or answer inside a turn past the cursor. */
    | { readonly type: "inTurn"; readonly id: string; readonly runOrdinal: number }
    /** One that came in under a turn already read, such as a late answer. */
    | { readonly type: "late" }
    | { readonly type: "imported"; readonly id: string }
    | { readonly type: "turnEnd"; readonly ordinal: number };
}

/** An answer can arrive this many turns after the one that asked. */
const LATE_TURNS = 10;
const ASYNC_ANSWER = "async-answer:";

type Question = Extract<History["turnItems"][number], { readonly type: "user_input_request" }>;

/** Who answered. One nobody is named for was probably the user, but cannot drop an ask for them. */
const answeredBy = (
  question: Question | undefined,
  message?: OrchestrationV2ConversationMessage,
) => {
  const by = question?.questionAnswer?.answeredBy;
  if (by === "user") return "user answered";
  const isOther =
    by !== undefined ||
    (message !== undefined && message.createdBy !== "user") ||
    message?.context?.guest !== undefined;
  return isOther ? "other agent" : "answered";
};

const formatAnswers = ({ questions, questionAnswer }: Question) =>
  questions
    .map(({ id, question }) => {
      const answer = questionAnswer?.answers[id];
      return `Q: ${question.replace(/\s+/gu, " ")}\nA: ${Array.isArray(answer) ? answer.join(", ") : String(answer ?? "(none)")}`;
    })
    .join("\n");

type History = ProjectionStore.ProjectionRecords<"messages" | "turnItems">;

/**
 * What happened after the cursor, oldest first. `runs` are the turns past it. A turn's end comes
 * after everything in it and after every turn before it, so the cursor can stand for whole turns.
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
  const questions = turnItems.filter(
    (item): item is Question =>
      item.type === "user_input_request" && item.questionAnswer !== undefined,
  );
  const questionById = new Map(questions.map((item) => [String(item.requestId), item]));
  const answeredInMessage = new Set<string>();
  const read = new Set(cursor.readMessageIds);
  const readImported = new Set(cursor.importedIds);
  const lastMessageAt = new Map<RunId, string>();
  const isUnread = (at: string) => cursor.readThrough === null || at > cursor.readThrough;

  const describe = (
    message: OrchestrationV2ConversationMessage,
  ): readonly [kind: RecordEntry["kind"], text: string] => {
    if (message.id.startsWith(ASYNC_ANSWER)) {
      const requestId = message.id.slice(ASYNC_ANSWER.length);
      answeredInMessage.add(requestId);
      const question = questionById.get(requestId);
      // Its own text mixes the agent's question with the answer, so none of it may be quoted.
      return [
        answeredBy(question, message),
        question === undefined
          ? `Q: ${message.text.replace(/\s+/gu, " ")}`
          : fit(formatAnswers(question), USER_CHARS),
      ];
    }
    if (isUserMessage(message) && isMailReply(message.id)) {
      const { hasAnswers, text } = mailReplyWrittenOut(message);
      return [hasAnswers ? "user answered" : "user", text];
    }
    if (isUserMessage(message)) return ["user", writtenOut(message)];
    if (message.context?.guest !== undefined) return ["guest", message.text];
    const page = pageInput(message.text);
    if (page !== null) return ["page comments", page];
    return [
      message === opening && cursor.readThrough === null ? "brief" : "other agent",
      message.text,
    ];
  };

  for (const message of ordered) {
    const at = iso(message.createdAt);
    if (message.runId === null) {
      const { importedAt } = cursor;
      const isRead =
        importedAt !== null &&
        (at < importedAt || (at === importedAt && readImported.has(message.id)));
      if (isRead || isNoise(message) || message.role === "system") continue;
      const [kind, text] =
        message.role === "assistant" ? (["agent", message.text] as const) : describe(message);
      add({ type: "imported", id: message.id }, kind, at, text, maxChars(kind, OTHER_CHARS));
      continue;
    }
    if (message.role !== "user") continue;
    const run = runById.get(message.runId);
    if (run === undefined) {
      if (cursor.caughtUp && isUnread(at) && !isNoise(message)) {
        const [kind, text] = describe(message);
        add({ type: "late" }, kind, at, text, maxChars(kind, OTHER_CHARS));
      }
      continue;
    }
    if (isUnsent(run)) continue;
    lastMessageAt.set(run.id, at);
    if (isNoise(message)) continue;
    const [kind, text] = describe(message);
    if (read.has(message.id)) continue;
    const source = { type: "inTurn", id: message.id, runOrdinal: run.ordinal } as const;
    add(source, kind, at, text, maxChars(kind, OTHER_CHARS));
  }

  let endedAt = "";
  let queueHeld = false;
  for (const run of runs.toSorted((a, b) => a.ordinal - b.ordinal)) {
    if (run.status === "queued") {
      // It takes a later number if a turn after it starts first, so it holds up none of those.
      queueHeld = true;
      continue;
    }
    if (!TERMINAL.has(run.status)) break;
    // Never sent, so a queued turn before it keeps its number. The cursor must not pass that one.
    if (isUnsent(run) && queueHeld) continue;
    endedAt = [
      endedAt,
      iso(run.completedAt ?? run.requestedAt),
      lastMessageAt.get(run.id) ?? "",
    ].reduce((latest, at) => (at > latest ? at : latest));
    for (const item of questions) {
      const id = `answer:${item.id}`;
      if (item.runId !== run.id || read.has(id) || answeredInMessage.has(String(item.requestId))) {
        continue;
      }
      const at = iso(item.completedAt ?? item.updatedAt);
      add(
        { type: "inTurn", id, runOrdinal: run.ordinal },
        answeredBy(item),
        at < endedAt ? at : endedAt,
        formatAnswers(item),
        USER_CHARS,
      );
    }
    const report = isUnsent(run)
      ? undefined
      : ordered.findLast(
          (message) =>
            message.role === "assistant" && message.runId === run.id && !isNoise(message),
        );
    const outcome = run.status === "completed" || isUnsent(run) ? "" : `(turn ${run.status}) `;
    add(
      { type: "turnEnd", ordinal: run.ordinal },
      "agent",
      endedAt,
      `${outcome}${report?.text ?? ""}`,
      AGENT_CHARS,
    );
  }
  return entries.toSorted((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

const maxChars = (kind: RecordEntry["kind"], other: number) => {
  // Its parts have their own limits.
  if (kind === "user" || kind === "user answered" || kind === "page comments") return BATCH_CHARS;
  return kind === "agent" || kind === "other agent" || kind === "guest" ? other : USER_CHARS;
};

const titleOf = (
  thread: { readonly title: string; readonly deletedAt: unknown } | null,
  { deletedTitle }: ThreadArtifacts.ThreadArtifact,
) =>
  scrubSecrets(
    (thread === null || thread.deletedAt !== null ? deletedTitle : null) ??
      thread?.title ??
      "Deleted thread",
  );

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
  ordinalOf: (id: string) => number,
  caughtUp: boolean,
): ThreadRecord["cursor"] {
  let { runOrdinal, importedAt, importedIds, readThrough } = cursor;
  const ids = new Set(cursor.readMessageIds);
  for (const { source, at } of batch) {
    if (source.type === "turnEnd") runOrdinal = Math.max(runOrdinal, source.ordinal);
    if (source.type === "inTurn") ids.add(source.id);
    if (source.type === "imported") {
      importedIds = at === importedAt ? [...importedIds, source.id] : [source.id];
      importedAt = at;
    }
    if (readThrough === null || at > readThrough) readThrough = at;
  }
  return {
    runOrdinal,
    readMessageIds: [...ids].filter((id) => ordinalOf(id) > runOrdinal),
    importedAt,
    importedIds,
    readThrough,
    caughtUp: cursor.caughtUp || caughtUp,
  };
}

/**
 * Where to go on reading. A thread that was restored from a backup, or deleted and imported anew,
 * numbers its turns again, so only turns the record can have seen, by time, count as read.
 */
const cursorFor = (
  cursor: ThreadRecord["cursor"],
  runs: ReadonlyArray<OrchestrationV2Run>,
): ThreadRecord["cursor"] => {
  const { readThrough } = cursor;
  const seen = runs
    .filter((run) => readThrough !== null && iso(run.requestedAt) <= readThrough)
    .reduce((highest, { ordinal }) => Math.max(highest, ordinal), 0);
  return { ...cursor, runOrdinal: Math.min(cursor.runOrdinal, seen) };
};

export class ThreadRecordWorker extends Context.Service<
  ThreadRecordWorker,
  {
    readonly start: (
      events: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly observe: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Has T3 erase the messages of deleted threads, once their records have read the rest. */
    readonly settleDeleted: () => Effect.Effect<void, WorkError>;
    readonly updateNext: () => Effect.Effect<void, WorkError>;
    /** Copies the text files of threads' `keep` folders into their records, once a save has them. */
    readonly copyKept: () => Effect.Effect<void, WorkError>;
    /** Puts the last real goal back where a writer's "no change" was stored as one. */
    readonly restoreGoals: () => Effect.Effect<void, WorkError>;
    readonly saveChanged: () => Effect.Effect<void, WorkError>;
    /** Deletes everything kept for a thread, on Cloudflare too. Its record starts over from now. */
    readonly remove: (threadId: ThreadId) => Effect.Effect<void, ThreadRecordRemoveError>;
  }
>()("t3/threadRecords/ThreadRecordWorker") {}

const isSameRepo = (a: ThreadArtifacts.SavedRepo, b: ThreadArtifacts.SavedRepo) =>
  a.account === b.account && a.repo === b.repo;

type WorkError = ThreadArtifacts.ThreadArtifactsError | ProjectionStore.ProjectionStoreV2Error;

const isRemoveError = Schema.is(ThreadRecordRemoveError);

/**
 * Keeps a record of every thread the user writes in: one background writer per server, driven by
 * the database rather than timers, so a restart loses no update.
 */
const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const folder = yield* ArtifactFolder.ArtifactFolder;
  const cloudflare = yield* CloudflareArtifacts.CloudflareArtifacts;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const compute = yield* ComputeService;

  // An update reads a record and writes it back a minute later; a restored copy must not land between.
  const recordLock = yield* Semaphore.make(1);
  // Taken before `recordLock` when both are needed.
  const folderLock = yield* Semaphore.make(1);

  const enabled = settings.getSettings.pipe(
    Effect.map(({ threadRecords }) => threadRecords.enabled),
    Effect.orElseSucceed(() => false),
  );

  const observe = Effect.fn("ThreadRecordWorker.observe")(
    function* (event: OrchestrationV2DomainEvent) {
      const fromUser = event.type === "message.updated" && isUserMessage(event.payload);
      // An import brings in whole threads at once. Each gets its record when the user writes there.
      const attach = fromUser && event.payload.runId !== null;
      const turnEnded = event.type === "run.updated" && TERMINAL.has(event.payload.status);
      if ((!fromUser && !turnEnded) || !(yield* enabled)) return;
      const now = yield* DateTime.now;
      yield* artifacts.touch({
        threadId: event.threadId,
        attach,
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
    const unchanged = { threadId, activity, record: artifact.record, change: null, now };
    const thread = yield* projections.findThread(threadId);
    if (thread === null) {
      return yield* artifacts.finish({ ...unchanged, dueAt: null });
    }

    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const stored = artifact.record ?? EMPTY_RECORD;
    const record = { ...stored, cursor: cursorFor(stored.cursor, runs) };
    const pending = runs.filter((run) => run.ordinal > record.cursor.runOrdinal);
    const readable = runs
      .filter((run) => run.ordinal > record.cursor.runOrdinal - LATE_TURNS)
      .map(({ id }) => id);
    const history = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"], {
      messageRoles: ["user", "assistant"],
      turnItemTypes: ["user_input_request"],
      // Imported messages have no turn to ask for, so a thread that has some is read whole.
      ...(record.cursor.caughtUp && record.cursor.importedAt === null
        ? { messageRunIds: readable, turnItemRunIds: readable }
        : {}),
    });
    const ordinals = new Map(pending.map(({ id, ordinal }) => [id, ordinal]));
    const openIds = new Map(
      [
        ...history.messages.map(({ id, runId }) => ({ id: String(id), runId })),
        ...history.turnItems.map(({ id, runId }) => ({ id: `answer:${id}`, runId })),
      ].map(({ id, runId }) => [id, runId === null ? 0 : (ordinals.get(runId) ?? 0)] as const),
    );
    const entries = readEntries(record, pending, history);
    const batch = takeBatch(entries);
    const rest = batch.length < entries.length;
    const dueAt = rest ? nowMs : null;
    const cursor = advance(record.cursor, batch, (id) => openIds.get(id) ?? 0, !rest);

    if (artifact.record === null) {
      const fromUser = entries.filter(({ kind, text }) => kind === "user" && text !== "");
      const asked = entries.filter(({ kind }) => kind === "user" || kind === "brief");
      const chars = asked.reduce((total, { text }) => total + text.length, 0);
      if (fromUser.length === 0 || (fromUser.length < 2 && chars < LONG_REQUEST_CHARS)) {
        return yield* artifacts.finish({ ...unchanged, dueAt: null });
      }
    }
    const matters =
      batch.some(
        ({ kind, text }) => text !== "" && !["agent", "other agent", "guest"].includes(kind),
      ) ||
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
      titleOf(thread, artifact),
      record,
      batch.filter(({ text }) => text !== ""),
    );
    if (Option.isNone(next)) {
      yield* Effect.logWarning("No thread record writer could run", { threadId });
      const wait = Math.min(RETRY_MS * 2 ** Math.min(artifact.failures, 10), MAX_RETRY_MS);
      return yield* artifacts.finish({ ...unchanged, failed: true, dueAt: nowMs + wait });
    }
    const change = describeChange(record, next.value);
    yield* artifacts.finish({
      threadId,
      activity,
      record: { ...next.value, cursor },
      // A record starts with its first version, whatever is in it.
      change: change === "" ? (artifact.record === null ? "record started" : null) : change,
      dueAt,
      now: iso(yield* DateTime.now),
    });
  });

  /** A new one after each removal: Cloudflare may still answer for the deleted one for a while. */
  const repoOf = ({ threadId, generation }: ThreadArtifacts.ThreadArtifact) =>
    folder
      .repoName(threadId)
      .pipe(Effect.map((name) => (generation === 0 ? name : `${name}-${generation}`)));

  const save = Effect.fn("ThreadRecordWorker.save")(function* (
    artifact: ThreadArtifacts.ThreadArtifact,
  ) {
    const { threadId, savedRepos } = artifact;
    // An older folder was put in its place: the next write brings back what it lacks.
    if (!(yield* folder.holds(threadId, artifact.writtenCommit))) {
      return yield* artifacts.rebuild(threadId);
    }
    const account = yield* cloudflare.account;
    if (Option.isNone(account)) return;
    const saved = { account: account.value, repo: yield* repoOf(artifact) };
    // Noted before the repository exists, so removal always finds it.
    const isNew = !savedRepos.some((other) => isSameRepo(other, saved));
    if (isNew) yield* artifacts.savingTo(threadId, [...savedRepos, saved]);
    const thread = yield* projections.findThread(threadId);
    const remote = yield* cloudflare
      .remote({ ...saved, description: titleOf(thread, artifact).slice(0, 200) })
      .pipe(
        // A mistyped account or a refused token leaves nothing there to remove later.
        Effect.tapError((error) =>
          isNew && !CloudflareArtifacts.mayHaveCreated(error)
            ? artifacts.savingTo(threadId, savedRepos)
            : Effect.void,
        ),
      );
    if (Option.isNone(remote)) return;
    const result = yield* folder.push(artifact, remote.value, (commit, arrived) =>
      artifacts.pushing(threadId, commit, arrived),
    );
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
            : { ...result.record, cursor: cursorFor(result.record.cursor, runs) },
        dueAt: DateTime.toEpochMillis(now),
        now: iso(now),
      }),
    );
  });

  /** Commits what changed, version by version. */
  const write = Effect.fn("ThreadRecordWorker.write")(function* ({
    threadId,
    writtenCommit,
  }: ThreadArtifacts.ThreadArtifact) {
    if (writtenCommit !== null && !(yield* folder.holds(threadId, writtenCommit))) {
      yield* artifacts.rebuild(threadId);
    }
    const snapshot = yield* artifacts.snapshot(threadId);
    if (Option.isNone(snapshot)) return;
    const { artifact, versions } = snapshot.value;
    const title = titleOf(yield* projections.findThread(threadId), artifact);
    const { commit } = yield* folder.write(title, snapshot.value);
    yield* artifacts.written({
      threadId,
      revision: artifact.revision,
      commit,
      throughVersion: versions.at(-1)?.id ?? 0,
    });
  });

  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

  const settleDeleted = Effect.fn("ThreadRecordWorker.settleDeleted")(function* () {
    yield* artifacts.noticeDeleted(yield* nowMs);
    for (const threadId of yield* artifacts.readDeleted(!(yield* enabled))) {
      yield* artifacts.releaseDeleted(threadId);
      yield* maintenance
        .purgeDeletedThread(threadId)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not erase a deleted thread's messages", { threadId, cause }),
          ),
        );
    }
  });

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
      const { threadId } = artifact;
      yield* write(artifact).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not write a thread record folder", { threadId, cause }).pipe(
            Effect.andThen(artifacts.writeFailed(threadId, retryAt)),
          ),
        ),
      );
    }
    if (Option.isNone(yield* cloudflare.account)) return;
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
  }, folderLock.withPermits(1));

  /** The last save that was looked at for each thread. False where it has no record yet. */
  const looked = new Map<ThreadId, { readonly save: ComputeDigest; readonly hasRecord: boolean }>();

  /** The files as notes, by name: text without secrets, under names that every disk takes. */
  const keptNotes = Effect.fn("ThreadRecordWorker.keptNotes")(function* (
    threadId: ThreadId,
    files: KeptFiles["files"],
  ) {
    const removed = yield* artifacts.removed(threadId);
    const notes = new Map<string, string>();
    // Every file and folder by its folded name: many disks take two of the same for one.
    const places = new Map<string, string>();
    let bytes = 0;
    for (const { path, digest: id, sizeBytes } of files.toSorted((a, b) =>
      a.path < b.path ? -1 : 1,
    )) {
      const name = keptNoteName(path);
      if (name === null || sizeBytes === 0 || sizeBytes > MAX_NOTE_BYTES) continue;
      if (notes.size >= KEPT_FILES || bytes + sizeBytes > KEPT_BYTES) continue;
      const parts = path.split("/");
      const way = parts.map((_, at) => ({
        key: foldedName(parts.slice(0, at + 1).join("/")),
        place: `${parts.slice(0, at + 1).join("/")}${at === parts.length - 1 ? "" : "/"}`,
      }));
      if (way.some(({ key, place }) => (places.get(key) ?? place) !== place)) continue;
      const text = yield* compute.readKept(id).pipe(
        Effect.flatMap((content) => noteText(path, content)),
        Effect.map((content) => scrubNote(name, content)),
        Effect.option,
      );
      if (Option.isNone(text) || removed.has(digest(text.value))) continue;
      for (const { key, place } of way) places.set(key, place);
      notes.set(name, text.value);
      bytes += sizeBytes;
    }
    return notes;
  });

  const copyKept = Effect.fn("ThreadRecordWorker.copyKept")(function* () {
    if (!(yield* enabled)) return;
    for (const [threadId, { hasRecord }] of looked)
      if (!hasRecord && Option.isSome(yield* artifacts.get(threadId))) looked.delete(threadId);
    const known = new Map([...looked].map(([threadId, { save }]) => [threadId, save]));
    const changed = yield* compute
      .keptSince(known)
      .pipe(
        Effect.catch(({ code, reason }) =>
          Effect.logWarning("Kept files were not looked at", { code, reason }).pipe(Effect.as([])),
        ),
      );
    for (const { threadId, snapshotDigest, files } of changed) {
      const hasRecord = Option.isSome(yield* artifacts.get(threadId));
      looked.set(threadId, { save: snapshotDigest, hasRecord });
      if (!hasRecord) continue;
      const before = (yield* artifacts.notes(threadId)).filter(({ name }) => isKeptNote(name));
      if (!before.length && !files.length) continue;
      const size = yield* folder.sizeBytes(threadId).pipe(Effect.orElseSucceed(() => 0));
      if (size >= ArtifactFolder.FULL) {
        yield* Effect.logWarning("A full thread record takes no more kept files", { threadId });
        continue;
      }
      const notes = yield* keptNotes(threadId, files);
      const now = iso(yield* DateTime.now);
      // First what is gone, whose name something else can have now.
      for (const { name } of before)
        if (!notes.has(name)) yield* artifacts.setNote({ threadId, name, text: "", now });
      for (const [name, text] of notes) yield* artifacts.setNote({ threadId, name, text, now });
    }
  }, folderLock.withPermits(1));

  /** The last real goal of a thread, or none. */
  const goalBefore = Effect.fn("ThreadRecordWorker.goalBefore")(function* (threadId: ThreadId) {
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const changes = yield* folder.history({ threadId, note: undefined, offset, limit });
      for (const { version } of changes) {
        const rendered = yield* folder.readVersion({ threadId, note: undefined, version });
        const goal = Option.isSome(rendered) ? goalIn(rendered.value) : null;
        if (goal !== null) return goal;
      }
      if (changes.length < limit) return "";
    }
  });

  /** Older versions stored a writer's "no change" as the goal, which no later update replaced. */
  const restoreGoals = Effect.fn("ThreadRecordWorker.restoreGoals")(function* () {
    if (!(yield* enabled)) return;
    const all = yield* artifacts.list({ query: undefined, offset: 0, limit: 100_000 });
    for (const { threadId } of all) {
      yield* Effect.gen(function* () {
        const artifact = yield* artifacts.get(threadId);
        if (Option.isNone(artifact)) return;
        const { record, activity, dueAt, revision, writtenRevision } = artifact.value;
        if (record === null || isGoal(record.goal)) return;
        // The real goal may be in a version that its history does not have yet.
        if (revision !== writtenRevision) return;
        yield* artifacts.finish({
          threadId,
          activity,
          record: { ...record, goal: yield* goalBefore(threadId) },
          change: "goal restored",
          dueAt,
          now: iso(yield* DateTime.now),
        });
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not restore a thread record's goal", { threadId, cause }),
        ),
      );
    }
  }, recordLock.withPermits(1));

  const removeRecord = Effect.fn("ThreadRecordWorker.remove")(
    function* (threadId: ThreadId) {
      yield* artifacts.noticeDeleted(yield* nowMs);
      const artifact = yield* artifacts.get(threadId);
      if (Option.isNone(artifact)) {
        return yield* new ThreadRecordRemoveError({ reason: "notFound" });
      }
      const { savedRepos, generation } = artifact.value;
      const account = yield* cloudflare.account;
      const left = savedRepos.filter((saved) => saved.account !== Option.getOrNull(account));
      if (Option.isSome(account)) {
        // A database restored from a backup may not know it saved there.
        const current = { account: account.value, repo: yield* repoOf(artifact.value) };
        const known = savedRepos.filter((saved) => saved.account === account.value);
        const isKnown = known.some((saved) => isSameRepo(saved, current));
        for (const saved of isKnown ? known : [current, ...known]) {
          yield* cloudflare.remove(saved).pipe(
            Effect.catch((error) => {
              if (!CloudflareArtifacts.isRefused(error)) {
                return Effect.fail(
                  new ThreadRecordRemoveError({ reason: "cloudflare", cause: error }),
                );
              }
              // A token that is not accepted must not keep the record on this machine.
              if (savedRepos.includes(saved)) left.push(saved);
              return Effect.void;
            }),
          );
        }
      }
      yield* folder.remove(threadId);
      const kept = (yield* artifacts.notes(threadId)).filter(({ name }) => isKeptNote(name));
      // From here on, so the removed text is not simply written down again from the thread.
      const { runs, messages } = yield* projections.getThreadRecords(
        threadId,
        ["runs", "messages"],
        { messageRoles: ["user"] },
      );
      const now = iso(yield* DateTime.now);
      const open = runs.filter((run) => !TERMINAL.has(run.status) && run.status !== "queued");
      const runOrdinal = runs
        .filter((run) => TERMINAL.has(run.status))
        .filter((run) => open.every((other) => other.ordinal > run.ordinal))
        .reduce((highest, { ordinal }) => Math.max(highest, ordinal), 0);
      yield* artifacts.startOver({
        threadId,
        now,
        generation: generation + 1,
        savedRepos: left,
        // They can still be in the sandbox, and the next save there must not bring them back.
        removed: kept.map(({ text }) => digest(text)),
        record: {
          ...EMPTY_RECORD,
          cursor: {
            ...EMPTY_RECORD.cursor,
            runOrdinal,
            readMessageIds: messages
              .filter(({ runId }) =>
                runs.some(({ id, ordinal }) => id === runId && ordinal > runOrdinal),
              )
              .map(({ id }) => id),
            importedAt: messages.some(({ runId }) => runId === null) ? now : null,
            readThrough: now,
            caughtUp: true,
          },
        },
      });
      if (left.length > 0) {
        return yield* new ThreadRecordRemoveError({ reason: "copyLeft" });
      }
    },
    Effect.mapError((cause) =>
      isRemoveError(cause) ? cause : new ThreadRecordRemoveError({ reason: "storage", cause }),
    ),
    recordLock.withPermits(1),
    folderLock.withPermits(1),
  );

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
    yield* forkParked(
      saveChanged().pipe(
        Effect.andThen(restoreGoals()),
        Effect.catchCause((cause) => Effect.logWarning("Thread record work failed", { cause })),
      ),
    );
    // Two loops, so slow pushes do not hold up the writer.
    yield* forever(settleDeleted().pipe(Effect.andThen(updateNext())));
    yield* forever(copyKept().pipe(Effect.andThen(saveChanged())));
  });
  return ThreadRecordWorker.of({
    observe,
    settleDeleted,
    updateNext,
    copyKept,
    restoreGoals,
    saveChanged,
    start,
    remove: removeRecord,
  });
});

export const layer = Layer.effect(ThreadRecordWorker, make);
