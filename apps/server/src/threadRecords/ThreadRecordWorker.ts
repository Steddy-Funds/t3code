import {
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
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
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
  describeChange,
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

/** How orch hands over the comments the user left on a page or gallery: numbered, with the place. */
const PAGE_COMMENTS = /Review of \d+ comments? \([^]*?\n\s*1\. \[/u;

const asPassage = (text: string) => `\n${text.trim().replace(/^/gmu, "> ")}\n`;

/**
 * A user's message with what they attached written out. A comment on an image, a diff or a page,
 * and a passage they quote, sit beside the text, which holds only a label for them.
 */
function writtenOut({ text, context }: OrchestrationV2ConversationMessage): string {
  const attached = new Map<string, string>();
  for (const record of context?.records ?? []) {
    // Of a kind this server does not know.
    if ("payload" in record) continue;
    if (record.kind === "review-comment" && record.text.trim() !== "") {
      attached.set(
        record.contextId,
        `\n[comment on ${record.filePath}, ${record.rangeLabel}]\n${record.text.trim()}\n`,
      );
    } else if (record.kind === "preview-annotation" && record.comment.trim() !== "") {
      const place = `${record.pageTitle || record.pageUrl}, ${record.targetSummary}`;
      attached.set(record.contextId, `\n[comment on ${place}]\n${record.comment.trim()}\n`);
    }
  }
  const named = new Set<string>();
  const body = replaceComposerContextReferences(text, (reference) => {
    named.add(reference.contextId);
    return attached.get(reference.contextId) ?? `[${reference.label}]`;
  });
  let result = "";
  let end = 0;
  for (const { citation, start, end: next } of collectAssistantCitations(body)) {
    result += `${body.slice(end, start)}${asPassage(citation.text)}${citation.comment ?? ""}`;
    end = next;
  }
  const unnamed = [...attached].filter(([id]) => !named.has(id)).map(([, comment]) => comment);
  return `${result}${body.slice(end)}${unnamed.join("")}`;
}

const iso = (at: DateTime.Utc) => DateTime.formatIso(at);
/** Keeps both ends: a report's outcome is as often in its last lines as its first. */
const shorten = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.ceil(max * 0.7)).toWellFormed()}\n[…]\n${text.slice(-Math.floor(max * 0.3)).toWellFormed()}`;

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
        "user answered",
        question === undefined
          ? `Q: ${message.text.replace(/\s+/gu, " ")}`
          : formatAnswers(question),
      ];
    }
    if (isUserMessage(message)) return ["user", writtenOut(message)];
    if (PAGE_COMMENTS.test(message.text)) return ["page comments", message.text];
    if (message.context?.guest !== undefined) return ["guest", message.text];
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
        "user answered",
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

const maxChars = (kind: RecordEntry["kind"], other: number) =>
  kind === "agent" || kind === "other agent" || kind === "guest" ? other : USER_CHARS;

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

export class ThreadRecordWorker extends Context.Service<
  ThreadRecordWorker,
  {
    readonly start: (
      events: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly observe: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly updateNext: () => Effect.Effect<void, WorkError>;
    readonly saveChanged: () => Effect.Effect<void, WorkError>;
    /** Deletes everything kept for a thread, on Cloudflare too. Its record starts over from now. */
    readonly remove: (threadId: ThreadId) => Effect.Effect<void, ThreadRecordRemoveError>;
  }
>()("t3/threadRecords/ThreadRecordWorker") {}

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
    if (thread === null || thread.deletedAt !== null) {
      return yield* artifacts.finish({ ...unchanged, dueAt: null });
    }

    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const stored = artifact.record ?? EMPTY_RECORD;
    const latestRun = runs.reduce((highest, { ordinal }) => Math.max(highest, ordinal), 0);
    // Fewer turns than were read: the thread was deleted and imported anew, or restored.
    const record =
      latestRun < stored.cursor.runOrdinal
        ? { ...stored, cursor: cursorAfterRestore(stored.cursor, runs) }
        : stored;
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
      const fromUser = entries.filter(({ kind }) => kind === "user");
      const asked = entries.filter(({ kind }) => kind === "user" || kind === "brief");
      const chars = asked.reduce((total, { text }) => total + text.length, 0);
      if (fromUser.length === 0 || (fromUser.length < 2 && chars < LONG_REQUEST_CHARS)) {
        return yield* artifacts.finish({ ...unchanged, dueAt: null });
      }
    }
    const matters =
      batch.some(({ kind }) => !["agent", "other agent", "guest"].includes(kind)) ||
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

  const save = Effect.fn("ThreadRecordWorker.save")(function* (
    artifact: ThreadArtifacts.ThreadArtifact,
  ) {
    const { threadId } = artifact;
    const thread = yield* projections.findThread(threadId);
    const remote = yield* cloudflare.remote({
      repo: yield* folder.repoName(threadId),
      description: titleOf(thread).slice(0, 200),
    });
    if (Option.isNone(remote)) return;
    const result = yield* folder.push(artifact, remote.value);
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

  /** Commits what changed, version by version. */
  const write = Effect.fn("ThreadRecordWorker.write")(function* (threadId: ThreadId) {
    if (!(yield* folder.exists(threadId))) yield* artifacts.rebuild(threadId);
    const snapshot = yield* artifacts.snapshot(threadId);
    if (Option.isNone(snapshot)) return;
    const { artifact, versions } = snapshot.value;
    const title = titleOf(yield* projections.findThread(threadId));
    const { commit } = yield* folder.write(title, snapshot.value);
    yield* artifacts.written({
      threadId,
      revision: artifact.revision,
      commit,
      throughVersion: versions.at(-1)?.id ?? 0,
    });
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
      const { threadId } = artifact;
      yield* write(threadId).pipe(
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
  }, folderLock.withPermits(1));

  const removeRecord = Effect.fn("ThreadRecordWorker.remove")(
    function* (threadId: ThreadId) {
      const artifact = yield* artifacts.get(threadId);
      if (Option.isNone(artifact)) {
        return yield* new ThreadRecordRemoveError({ reason: "notFound" });
      }
      const connected = yield* cloudflare.connected;
      if (!connected && artifact.value.savedCommit !== null) {
        return yield* new ThreadRecordRemoveError({ reason: "notConnected" });
      }
      yield* cloudflare
        .remove(yield* folder.repoName(threadId))
        .pipe(
          Effect.mapError((cause) => new ThreadRecordRemoveError({ reason: "cloudflare", cause })),
        );
      yield* folder.remove(threadId);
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
    // Two loops, so slow pushes do not hold up the writer.
    yield* forever(updateNext());
    yield* forever(saveChanged());
  });
  return ThreadRecordWorker.of({
    observe,
    updateNext,
    saveChanged,
    start,
    remove: removeRecord,
  });
});

export const layer = Layer.effect(ThreadRecordWorker, make);
