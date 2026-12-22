import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { scrubSecrets } from "../../../feedback/scrubFeedback.ts";
import * as ThreadArtifacts from "../../../persistence/ThreadArtifacts.ts";
import * as ArtifactFolder from "../../../threadRecords/ArtifactFolder.ts";
import * as CloudflareArtifacts from "../../../threadRecords/CloudflareArtifacts.ts";
import { isUnfinished, renderRecord } from "../../../threadRecords/threadRecordText.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertFullAccess,
  type Caller,
  readCaller,
  threadNotFound,
  unavailable,
} from "../../threadAccess.ts";
import { ThreadRecordToolkit } from "./tools.ts";

const DEFAULT_LIMIT = 30;
const MAX_ANCESTORS = 20;
const OTHER_THREADS =
  "Only a full-access agent outside a sandbox may read other threads' records. You can read this thread's and its parents'.";

const noRecord = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** The calling thread, then its parents, nearest first. */
const ownLine = Effect.fnUntraced(function* ({ caller, threads }: Caller) {
  const line: Array<ThreadId> = [];
  let shell = caller ?? null;
  while (shell !== null && !line.includes(shell.id) && line.length < MAX_ANCESTORS) {
    line.push(shell.id);
    const parentId: ThreadId | null = shell.lineage.parentThreadId;
    shell =
      parentId === null
        ? null
        : yield* threads.getThreadShell(parentId).pipe(Effect.mapError(unavailable));
  }
  return line;
});

const make = Effect.gen(function* () {
  const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
  const folder = yield* ArtifactFolder.ArtifactFolder;
  const cloudflare = yield* CloudflareArtifacts.CloudflareArtifacts;

  const recorded = Effect.fnUntraced(function* (threadId: ThreadId) {
    const artifact = Option.getOrNull(yield* artifacts.get(threadId));
    const notes = artifact === null ? [] : yield* artifacts.notes(threadId);
    return artifact === null || (artifact.record === null && notes.length === 0)
      ? null
      : { artifact, notes };
  }, Effect.mapError(unavailable));

  return {
    t3_record_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const context = yield* readCaller();
        const line = yield* ownLine(context);
        if (input.threadId === undefined && line.length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass threadId: this MCP client is not running inside a T3 thread.",
          });
        }
        if (input.threadId !== undefined && !line.includes(input.threadId)) {
          yield* assertFullAccess(context, OTHER_THREADS);
        }
        let found: Effect.Success<ReturnType<typeof recorded>> = null;
        for (const threadId of input.threadId === undefined ? line : [input.threadId]) {
          found = yield* recorded(threadId);
          if (found !== null) break;
        }
        const threadId = found?.artifact.threadId ?? input.threadId ?? line[0]!;
        const shell = yield* context.threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(unavailable));
        if (shell === null || shell.deletedAt !== null) {
          return yield* threadNotFound(
            context.threads,
            context.scope,
            threadId,
            "The thread was not found.",
          );
        }
        if (found === null) {
          return yield* noRecord(
            "This thread has no record yet. T3 starts one about a minute after the user's second message, or their first when it is long.",
          );
        }
        const { artifact, notes } = found;
        const note = notes.find(({ name }) => name === input.note);
        if (input.note !== undefined && note === undefined) {
          return yield* noRecord(
            `No note \`${input.note}\`. Notes: ${notes.map(({ name }) => name).join(", ") || "none"}.`,
          );
        }
        const names = notes.map(({ name }) => name);
        return {
          threadId,
          link: McpInvocationContext.threadLinkFor(context.scope, threadId, shell.title),
          text:
            note?.text ??
            (artifact.record === null
              ? "No record yet, only notes."
              : renderRecord(shell.title, artifact.record, names)),
          path: yield* folder.recordPath(threadId),
          notes: names,
          updatedAt: artifact.updatedAt,
          behind: artifact.dueAt !== null,
          cloudflare: !(yield* cloudflare.connected)
            ? ("off" as const)
            : artifact.saveError !== null
              ? ("failing" as const)
              : artifact.savedRevision < artifact.revision
                ? ("waiting" as const)
                : ("saved" as const),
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
          records: rows.slice(0, limit).map(({ threadId, title, record, updatedAt }) => ({
            threadId,
            title,
            link: McpInvocationContext.threadLinkFor(context.scope, threadId, title),
            goal: record.goal,
            unfinishedAsks: record.asks.filter(isUnfinished).length,
            updatedAt,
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
        const { threadId } = thread;
        yield* artifacts
          .setNote({
            threadId,
            name: input.name,
            text: scrubSecrets(input.text),
            now: DateTime.formatIso(yield* DateTime.now),
          })
          .pipe(Effect.mapError(unavailable));
        const notes = yield* artifacts.notes(threadId).pipe(Effect.mapError(unavailable));
        return { notes: notes.map(({ name }) => name) };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof ThreadRecordToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(ThreadRecordToolkit, make);
