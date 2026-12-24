import {
  type ComputeFailure,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  type ThreadRecordReadResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../../config.ts";
import { isFull } from "../../../compute/Authority.ts";
import { ComputeService } from "../../../compute/ComputeService.ts";
import * as ThreadArtifacts from "../../../persistence/ThreadArtifacts.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ArtifactFolder from "../../../threadRecords/ArtifactFolder.ts";
import * as CloudflareArtifacts from "../../../threadRecords/CloudflareArtifacts.ts";
import {
  MAX_NOTE_BYTES,
  NoteFileError,
  noteText,
  readNoteFile,
} from "../../../threadRecords/readNoteFile.ts";
import {
  isKeptNote,
  isUnfinished,
  renderRecord,
  scrubNote,
} from "../../../threadRecords/threadRecordText.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertFullAccess,
  type Caller,
  loadCaller,
  readCaller,
  threadNotFound,
  unavailable,
} from "../../threadAccess.ts";
import { ThreadRecordToolkit } from "./tools.ts";

const DEFAULT_LIMIT = 30;
const MAX_ANCESTORS = 20;
const OTHER_THREADS =
  "Only a full-access agent outside a sandbox may read other threads' records. You can read this thread's and its parents'.";

const IN_SANDBOX =
  "In a sandbox a thread reads only its own record, and with full access those of the threads it came from.";
const RECORDS_OFF =
  "Thread records are off on this machine. The user can turn them on in Settings → Threads.";

const CHANGED =
  "Saved with some text replaced: it looked like a secret, a token or an email address, or was one very long run. Compare with `t3_record_read`.";

const noRecord = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** What to call a thread, and when the user deleted it. T3 hides a deleted thread everywhere else. */
const nameOf = (
  shell: OrchestrationV2ThreadShell | null,
  { deletedTitle, deletedAt }: ThreadArtifacts.ThreadArtifact,
) => ({
  title: shell?.title ?? deletedTitle ?? "Deleted thread",
  deletion: shell !== null || deletedAt === null ? {} : { deletedAt },
});

/** A thread, then those it came from, nearest first. */
const lineOf = Effect.fnUntraced(function* (
  threads: Caller["threads"],
  start: OrchestrationV2ThreadShell | null,
) {
  const line: Array<ThreadId> = [];
  let shell = start;
  while (shell !== null && !line.includes(shell.id) && line.length < MAX_ANCESTORS) {
    line.push(shell.id);
    const parentId: ThreadId | null = shell.lineage.parentThreadId;
    shell =
      parentId === null
        ? null
        : yield* threads.getThreadShell(parentId).pipe(Effect.mapError(unavailable));
    // A deleted parent has no shell, but its record stays its children's to read.
    if (shell === null && parentId !== null && !line.includes(parentId)) line.push(parentId);
  }
  return line;
});

/** Why a file of the sandbox was not read. The machine's file of that name never stands in for it. */
const sandboxFileFailure = (path: string, { code, reason }: ComputeFailure) => {
  const denied = (message: string) =>
    new OrchestratorMcpFailure({ code: "capability_denied", message });
  if (reason === "quota") return noRecord(new NoteFileError({ path, reason: "tooLarge" }).message);
  if (reason === "withheld")
    return denied(`\`${path}\` stays in the sandbox: its name suggests logins.`);
  if (reason === "saved_value")
    return denied(
      `\`${path}\` holds a login or key saved for this project, so no note may hold it.`,
    );
  if (reason === "roots") return denied(`\`${path}\` is outside this sandbox's \`roots\`.`);
  if (reason === "grant" || reason === "permission")
    return denied(
      "In this thread's mode no file can be taken out of the sandbox. Pass what it says as `text`.",
    );
  if (code === "not_found") return noRecord(`There is no file \`${path}\` in this sandbox.`);
  if (code === "stale_binding")
    return noRecord(
      `\`${path}\` was not saved: this thread's sandbox changed. Look whether the file is still there, then try again.`,
    );
  return new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `\`${path}\` was not saved: the sandbox has ended or did not answer. Try again, or pass what it says as \`text\`.`,
  });
};

const make = Effect.gen(function* () {
  const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
  const folder = yield* ArtifactFolder.ArtifactFolder;
  const cloudflare = yield* CloudflareArtifacts.CloudflareArtifacts;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const compute = yield* ComputeService;
  const context = yield* Effect.context<Path.Path | ServerConfig.ServerConfig>();

  /**
   * The records a caller reads as its own: its thread's, then those it came from. In a sandbox the
   * code it runs may learn what it reads, so there only a full-access thread gets the others. That
   * counts the modes of the threads above it, as the sandbox's own rights do.
   */
  const ownLine = Effect.fnUntraced(function* ({ threads, caller, scope, limits }: Caller) {
    const line = yield* lineOf(threads, caller ?? null);
    if (!McpInvocationContext.isComputeBound(scope.compute) || line.length < 2) return line;
    const threadId = line[0]!;
    const full =
      isFull(limits) &&
      (yield* compute
        .authority({ kind: "thread", threadId }, { threadId })
        .pipe(Effect.map(isFull), Effect.mapError(unavailable)));
    return full ? line : [threadId];
  });

  /** The caller's own file, read for it: a thread without full access keeps to its checkout. */
  const readFile = Effect.fnUntraced(function* (path: string) {
    const { caller } = yield* loadCaller();
    if (caller === undefined) return yield* unavailable();
    const checkout =
      caller.worktreePath ??
      Option.getOrUndefined(
        yield* projects.getById(caller.projectId).pipe(Effect.mapError(unavailable)),
      )?.workspaceRoot;
    if (checkout === undefined) return yield* unavailable();
    return yield* readNoteFile({
      path,
      checkout,
      anywhere: caller.runtimeMode === "full-access",
    }).pipe(
      Effect.mapError(({ reason, message }) =>
        reason === "outside" || reason === "private"
          ? new OrchestratorMcpFailure({ code: "capability_denied", message })
          : noRecord(message),
      ),
      Effect.provideContext(context),
    );
  });

  /** A file of the caller's sandbox, by the rules for what may leave one. Never the machine's. */
  const readSandboxFile = Effect.fnUntraced(function* (threadId: ThreadId, path: string) {
    const actor = { kind: "thread", threadId } as const;
    const bytes = yield* compute
      .readToPublish(actor, { threadId, path, maxBytes: MAX_NOTE_BYTES })
      .pipe(Effect.mapError((error) => sandboxFileFailure(path, error)));
    return yield* noteText(path, bytes).pipe(Effect.mapError(({ message }) => noRecord(message)));
  });

  const recorded = Effect.fnUntraced(function* (threadId: ThreadId) {
    const artifact = Option.getOrNull(yield* artifacts.get(threadId));
    const notes = artifact === null ? [] : yield* artifacts.notes(threadId);
    return artifact === null || artifact.revision === 0 ? null : { artifact, notes };
  }, Effect.mapError(unavailable));

  /** The record a call may read: the thread it names, else the nearest one in its own line. */
  const locate = Effect.fnUntraced(function* (requested: ThreadId | undefined) {
    const context = yield* readCaller();
    const line = yield* ownLine(context);
    const inSandbox = McpInvocationContext.isComputeBound(context.scope.compute);
    if (requested === undefined && line.length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass threadId: this MCP client is not running inside a T3 thread.",
      });
    }
    if (requested !== undefined && !line.includes(requested)) {
      if (inSandbox) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: IN_SANDBOX,
        });
      }
      yield* assertFullAccess(context, OTHER_THREADS);
    }
    let found: Effect.Success<ReturnType<typeof recorded>> = null;
    for (const threadId of requested === undefined ? line : [requested]) {
      found = yield* recorded(threadId);
      if (found !== null) break;
    }
    const threadId = found?.artifact.threadId ?? requested ?? line[0]!;
    const shell = yield* context.threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(unavailable));
    if (shell === null && (found === null || found.artifact.deletedAt === null)) {
      return yield* threadNotFound(
        context.threads,
        context.scope,
        threadId,
        "The thread was not found.",
      );
    }
    if (found === null) {
      const { threadRecords } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (!threadRecords.enabled) return yield* noRecord(RECORDS_OFF);
      if (inSandbox && context.caller?.lineage.parentThreadId != null && line.length === 1)
        return yield* noRecord(
          "This thread has no record of its own, and its parent's is closed to it: that needs full access in a sandbox. What you need of it is in your task, or your parent can tell you.",
        );
      return yield* noRecord(
        "This thread has no record yet. T3 starts one about a minute after the user's second message, or their first when it is long.",
      );
    }
    const { title, deletion } = nameOf(shell, found.artifact);
    return { context, line, inSandbox, threadId, shell, title, deletion, ...found };
  });

  return {
    t3_record_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { context, line, inSandbox, threadId, shell, title, deletion, artifact, notes } =
          yield* locate(input.threadId);
        const note = notes.find(({ name }) => name === input.note);
        if (input.note !== undefined && note === undefined) {
          return yield* noRecord(
            `No note \`${input.note}\` now. Notes: ${notes.map(({ name }) => name).join(", ") || "none"}. \`t3_record_history\` has deleted ones.`,
          );
        }
        const names = notes.map(({ name }) => name);
        const sizeBytes = yield* folder.sizeBytes(threadId).pipe(Effect.mapError(unavailable));
        const noRoom =
          sizeBytes >= ArtifactFolder.FULL
            ? "This record is full, so T3 copies no more files from the thread's `keep` folder into it.\n\n"
            : "";
        const { threadRecords } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        const gone =
          "deletedAt" in deletion
            ? `The user deleted this thread on ${deletion.deletedAt.slice(0, 10)}. Only its record is left.\n\n`
            : "";
        const stopped = threadRecords.enabled
          ? ""
          : `${RECORDS_OFF} This one covers the thread up to ${artifact.record?.cursor.readThrough ?? "its start"}.\n\n`;
        const parents: Array<(typeof ThreadRecordReadResult.Type)["parents"][number]> = [];
        for (const parentId of (yield* lineOf(context.threads, shell)).slice(1)) {
          if (inSandbox && !line.includes(parentId)) continue;
          const parent = yield* context.threads
            .getThreadShell(parentId)
            .pipe(Effect.mapError(unavailable));
          const record = yield* recorded(parentId);
          if (record === null || (parent === null && record.artifact.deletedAt === null)) continue;
          const named = nameOf(parent, record.artifact);
          parents.push({
            threadId: parentId,
            title: named.title,
            link: McpInvocationContext.threadLinkFor(context.scope, parentId, named.title),
            ...named.deletion,
          });
        }
        return {
          threadId,
          link: McpInvocationContext.threadLinkFor(context.scope, threadId, title),
          ...deletion,
          text:
            note?.text ??
            (artifact.record === null
              ? "No record yet, only notes."
              : `${gone}${stopped}${noRoom}${renderRecord(title, artifact.record, names)}`),
          // The file is on the machine, where nothing in a sandbox can open it.
          ...(inSandbox ? {} : { path: yield* folder.recordPath(threadId, note?.name) }),
          notes: [
            ...names.filter((name) => !isKeptNote(name)),
            ...names.filter(isKeptNote).slice(0, 100),
          ],
          parents,
          updatedAt: artifact.updatedAt,
          behind: !threadRecords.enabled || artifact.dueAt !== null,
          cloudflare: Option.isNone(yield* cloudflare.account)
            ? ("off" as const)
            : artifact.saveError !== null
              ? ("failing" as const)
              : artifact.savedRevision < artifact.revision
                ? ("waiting" as const)
                : ("saved" as const),
        };
      }),
    ),
    t3_record_history: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threadId, artifact, deletion } = yield* locate(input.threadId);
        const { note, version } = input;
        const behind = artifact.writtenRevision < artifact.revision;
        if (
          !(yield* folder
            .holds(threadId, artifact.writtenCommit)
            .pipe(Effect.mapError(unavailable)))
        ) {
          if (!behind) yield* artifacts.rebuild(threadId).pipe(Effect.mapError(unavailable));
          const { threadRecords } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          return yield* noRecord(
            threadRecords.enabled
              ? "The history is being put together. Try again in a minute."
              : `${RECORDS_OFF} The history is put together once they are on.`,
          );
        }
        const failed = Effect.mapError(unavailable);
        if (version !== undefined) {
          const text = yield* folder.readVersion({ threadId, note, version }).pipe(failed);
          if (Option.isNone(text)) {
            return yield* noRecord(
              note === undefined
                ? `This record has no version \`${version}\`.`
                : `Version \`${version}\` has no note \`${note}\`. If that version deleted it, read the one before.`,
            );
          }
          return { threadId, ...deletion, text: text.value, changes: [], nextCursor: null, behind };
        }
        const offset = input.cursor ?? 0;
        const limit = input.limit ?? DEFAULT_LIMIT;
        const changes = yield* folder
          .history({ threadId, note, offset, limit: limit + 1 })
          .pipe(failed);
        return {
          threadId,
          ...deletion,
          changes: changes.slice(0, limit),
          nextCursor: changes.length > limit ? offset + limit : null,
          behind,
        };
      }),
    ),
    t3_record_list: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const context = yield* readCaller();
        yield* assertFullAccess(context, OTHER_THREADS);
        const offset = input.cursor ?? 0;
        const limit = input.limit ?? DEFAULT_LIMIT;
        const rows = yield* artifacts
          .list({ query: input.query, offset, limit: limit + 1 })
          .pipe(Effect.mapError(unavailable));
        return {
          records: rows
            .slice(0, limit)
            .map(({ threadId, title, record, matchedNotes, updatedAt, deletedAt }) => ({
              threadId,
              title,
              link: McpInvocationContext.threadLinkFor(context.scope, threadId, title),
              goal: record?.goal ?? "",
              unfinishedAsks: record?.asks.filter(isUnfinished).length ?? 0,
              matchedNotes,
              updatedAt,
              ...(deletedAt === null ? {} : { deletedAt }),
            })),
          nextCursor: rows.length > limit ? offset + limit : null,
        };
      }),
    ),
    t3_record_note: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "This tool");
        if (thread.subagent === true) {
          return yield* noRecord(
            "A delegated child keeps no notes. Put what must last in your result; the parent can save it.",
          );
        }
        const { threadRecords } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        if (!threadRecords.enabled) {
          return yield* noRecord(RECORDS_OFF);
        }
        const { threadId } = thread;
        if (isKeptNote(input.name)) {
          return yield* noRecord(
            "Notes in `keep/` are copies of this thread's `keep` folder in its sandbox. Change the file there, or pick another name.",
          );
        }
        if ((input.text === undefined) === (input.path === undefined)) {
          return yield* noRecord("Pass exactly one of `text` or `path`.");
        }
        const inSandbox = McpInvocationContext.isComputeBound(scope.compute);
        const read = (path: string) =>
          inSandbox ? readSandboxFile(threadId, path) : readFile(path);
        const passed = input.path === undefined ? (input.text ?? "") : yield* read(input.path);
        const given = inSandbox
          ? yield* compute.hideSavedValues(threadId, passed).pipe(Effect.mapError(unavailable))
          : passed;
        const text = scrubNote(input.name, given);
        yield* artifacts
          .setNote({
            threadId,
            name: input.name,
            text,
            now: DateTime.formatIso(yield* DateTime.now),
          })
          .pipe(Effect.mapError(unavailable));
        const notes = yield* artifacts.notes(threadId).pipe(Effect.mapError(unavailable));
        return {
          notes: notes.map(({ name }) => name),
          ...(text === passed ? {} : { warning: CHANGED }),
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof ThreadRecordToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(ThreadRecordToolkit, make);
