import {
  type ThreadArtifactHistory,
  type ThreadArtifactHistoryInput,
  type ThreadArtifactReadInput,
  type ThreadArtifactsOverview,
  type ThreadArtifactText,
  ThreadArtifactReadError,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadArtifacts from "../persistence/ThreadArtifacts.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ArtifactFolder from "./ArtifactFolder.ts";
import * as CloudflareArtifacts from "./CloudflareArtifacts.ts";
import { isUnfinished, renderRecord } from "./threadRecordText.ts";

const HISTORY_PAGE = 50;

const isReadError = Schema.is(ThreadArtifactReadError);
const readFailed = Effect.mapError((cause: unknown) =>
  isReadError(cause) ? cause : new ThreadArtifactReadError({ reason: "storage", cause }),
);
const notFound = () => new ThreadArtifactReadError({ reason: "notFound" });

export class ThreadArtifactReader extends Context.Service<
  ThreadArtifactReader,
  {
    readonly overview: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadArtifactsOverview, ThreadArtifactReadError>;
    readonly read: (
      input: ThreadArtifactReadInput,
    ) => Effect.Effect<ThreadArtifactText, ThreadArtifactReadError>;
    readonly history: (
      input: ThreadArtifactHistoryInput,
    ) => Effect.Effect<ThreadArtifactHistory, ThreadArtifactReadError>;
  }
>()("t3/threadRecords/ThreadArtifactReader") {}

const make = Effect.gen(function* () {
  const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
  const folder = yield* ArtifactFolder.ArtifactFolder;
  const cloudflare = yield* CloudflareArtifacts.CloudflareArtifacts;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const stored = Effect.fnUntraced(function* (threadId: ThreadId) {
    const artifact = Option.getOrNull(yield* artifacts.get(threadId));
    return artifact === null || artifact.revision === 0 ? yield* notFound() : artifact;
  });

  const requireHistory = Effect.fnUntraced(function* (artifact: ThreadArtifacts.ThreadArtifact) {
    if (yield* folder.holds(artifact.threadId, artifact.writtenCommit)) return;
    if (artifact.writtenRevision >= artifact.revision) yield* artifacts.rebuild(artifact.threadId);
    return yield* new ThreadArtifactReadError({ reason: "preparing" });
  });

  return ThreadArtifactReader.of({
    overview: Effect.fn("ThreadArtifactReader.overview")(function* (threadId) {
      const { threadRecords } = yield* settings.getSettings;
      const artifact = Option.getOrNull(yield* artifacts.get(threadId));
      const account = yield* cloudflare.account;
      if (artifact === null || artifact.revision === 0) {
        return {
          enabled: threadRecords.enabled,
          record: null,
          notes: [],
          updatedAt: null,
          behind: threadRecords.enabled && artifact !== null && artifact.dueAt !== null,
          cloudflare: Option.isNone(account) ? ("off" as const) : ("saved" as const),
        };
      }
      return {
        enabled: threadRecords.enabled,
        record:
          artifact.record === null
            ? null
            : {
                asks: artifact.record.asks.length,
                unfinishedAsks: artifact.record.asks.filter(isUnfinished).length,
              },
        notes: yield* artifacts.noteNames(threadId),
        updatedAt: artifact.updatedAt,
        behind: threadRecords.enabled && artifact.dueAt !== null,
        cloudflare: CloudflareArtifacts.saveState(account, artifact),
      };
    }, readFailed),
    read: Effect.fn("ThreadArtifactReader.read")(function* ({ threadId, note, version }) {
      const artifact = yield* stored(threadId);
      if (version !== undefined) {
        yield* requireHistory(artifact);
        const text = yield* folder.readVersion({ threadId, note, version });
        return Option.isSome(text) ? { text: text.value } : yield* notFound();
      }
      if (note !== undefined) {
        const found = (yield* artifacts.notes(threadId)).find(({ name }) => name === note);
        return found === undefined ? yield* notFound() : { text: found.text };
      }
      if (artifact.record === null) return yield* notFound();
      const thread = yield* projections.findThread(threadId);
      const title = thread?.title ?? artifact.deletedTitle ?? "Deleted thread";
      return { text: renderRecord(title, artifact.record) };
    }, readFailed),
    history: Effect.fn("ThreadArtifactReader.history")(function* ({ threadId, note, cursor }) {
      const artifact = yield* stored(threadId);
      yield* requireHistory(artifact);
      const offset = cursor ?? 0;
      const changes = yield* folder.history({ threadId, note, offset, limit: HISTORY_PAGE + 1 });
      return {
        changes: changes.slice(0, HISTORY_PAGE),
        nextCursor: changes.length > HISTORY_PAGE ? offset + HISTORY_PAGE : null,
        behind: artifact.writtenRevision < artifact.revision,
      };
    }, readFailed),
  });
});

export const layer = Layer.effect(ThreadArtifactReader, make);
