// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stands in for deleting the remote repository.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ComposerContextId,
  EnvironmentId,
  GuestMessageId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  RunId,
  TextGenerationError,
  ThreadId,
  type ThreadRecordChanges,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { formatComposerContextHref } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makePersistenceLayers,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { scrubSecrets } from "../feedback/scrubFeedback.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadArtifacts from "../persistence/ThreadArtifacts.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ArtifactFolder from "./ArtifactFolder.ts";
import * as CloudflareArtifacts from "./CloudflareArtifacts.ts";
import * as ThreadRecordWorker from "./ThreadRecordWorker.ts";
import { applyRecordChanges, EMPTY_RECORD, type RecordEntry } from "./threadRecordText.ts";

const threadId = ThreadId.make("thread-1");
const NO_CHANGES: ThreadRecordChanges = {
  goal: null,
  asks: [],
  decisions: [],
  remarks: [],
  questions: [],
};

const ask = (
  change: Partial<ThreadRecordChanges["asks"][number]>,
): ThreadRecordChanges["asks"][number] => ({
  id: null,
  message: "m1",
  summary: "Owner tabs on the application page",
  quote: null,
  status: "open",
  statusQuote: null,
  note: "",
  ...change,
});

const entry = (kind: RecordEntry["kind"], text: string): RecordEntry => ({
  kind,
  text,
  at: "2026-11-12T10:00:00.000Z",
});

const recordWith = (changes: Partial<ThreadRecordChanges>, text = "I want owner tabs") =>
  applyRecordChanges(EMPTY_RECORD, { ...NO_CHANGES, ...changes }, [entry("user", text)]);

it("keeps an ask until the user's own words drop it", () => {
  const record = recordWith({ asks: [ask({ quote: "I want owner tabs" })] });
  const drop = (kind: RecordEntry["kind"], statusQuote: string | null) =>
    applyRecordChanges(
      record,
      { ...NO_CHANGES, asks: [ask({ id: "A1", status: "dropped", statusQuote })] },
      [entry(kind, "Skip the owner tabs, not worth it")],
    ).asks[0]?.status;

  assert.deepEqual(applyRecordChanges(record, NO_CHANGES, []).asks, record.asks);
  assert.equal(drop("agent", "Skip the owner tabs"), "open");
  assert.equal(drop("user", null), "open");
  assert.equal(drop("user", "Forget about the tabs"), "open");
  assert.equal(drop("user", "skip the owner tabs"), "dropped");
  const answer = entry("user answered", "Q: Drop the owner tabs?\nA: No, keep them");
  const claimed = ask({ id: "A1", status: "dropped", statusQuote: "Drop the owner tabs" });
  assert.equal(
    applyRecordChanges(record, { ...NO_CHANGES, asks: [claimed] }, [answer]).asks[0]?.status,
    "open",
    "the agent's question is not the user's word",
  );
});

it("stores no invented quote and calls nothing built without proof", () => {
  const record = recordWith({
    asks: [
      ask({ quote: "Please add owner tabs everywhere", status: "built" }),
      ask({ quote: "owner tabs", status: "built", note: "PR 1175" }),
    ],
  });
  assert.deepEqual(
    record.asks.map(({ id, quote, status }) => ({ id, quote, status })),
    [
      { id: "A1", quote: null, status: "in_progress" },
      { id: "A2", quote: "owner tabs", status: "built" },
    ],
  );
});

it("removes secrets and keeps the evidence a record cites", () => {
  const link =
    "t3-thread://v2/14bb0476/mcp:launch:9afca25cf348d3b0a06960071c505c9e93d6497ec606e774";
  const kept = `Commit 7103a0da8257efc4bd29a9ad8f3f0f7d5e0f3b11 in apps/server/src/ws.ts, see ${link}`;
  assert.equal(scrubSecrets(kept), kept);
  for (const secret of [
    "ghp_abcdefghijklmnop1234567890",
    "art_v2_x_0123456789abcdef0123456789abcdef01234567",
    "sk_test_4eC39HqLyjWD",
    "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLE9k2",
    "postgres://admin:hunter2@db.internal/prod",
    "someone@example.com",
    "correct-horse",
    "abcdefghijklmnop.qrstuv",
    "battery staple",
    "abc,defghij",
    "MIIEvQ",
  ]) {
    const text = [
      `see ${secret} here`,
      `DB_PASSWORD=${secret}`,
      `Authorization: Bearer ${secret}`,
      `password: "correct horse, ${secret}"`,
      `{"password":"${secret}"}`,
      `passphrase: '${secret}'`,
      `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----`,
    ].slice(/^(?:correct|abcdef|battery|abc,|MII)/u.test(secret) ? 3 : 0);
    for (const line of text) assert.notInclude(scrubSecrets(line), secret, line);
  }
  assert.notInclude(scrubSecrets("DB_PASSWORD=correct-horse"), "correct-horse");
  assert.notInclude(scrubSecrets("Authorization: Bearer abcdefghijklmnop.qrstuv"), "qrstuv");
});

const testLayer = () =>
  Layer.mergeAll(ThreadArtifacts.layer, ArtifactFolder.layer).pipe(
    Layer.provideMerge(ServerEnvironment.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        ProcessRunner.layer,
        makePersistenceLayers().layerAll,
        ServerSettings.layerTest(),
        ServerSecretStore.layer,
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-records-" })),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-11-12T10:${String(minute).padStart(2, "0")}:00.000Z`);

/** The two outside parties: the writer models and Cloudflare, whose remote is a local repository. */
const outside = (
  write: (
    selection: ModelSelection,
    messages: string,
  ) => Effect.Effect<ThreadRecordChanges, TextGenerationError>,
  remote?: string,
) =>
  Layer.merge(
    Layer.succeed(TextGeneration.TextGeneration, {
      generateThreadRecord: ({
        modelSelection,
        messages,
      }: Parameters<TextGeneration.TextGeneration["Service"]["generateThreadRecord"]>[0]) =>
        write(modelSelection, messages),
    } as TextGeneration.TextGeneration["Service"]),
    Layer.succeed(CloudflareArtifacts.CloudflareArtifacts, {
      remove: () =>
        remote === undefined
          ? Effect.void
          : Effect.sync(() => NodeFS.rmSync(`${remote}/refs/heads/main`, { force: true })),
      connected: Effect.succeed(remote !== undefined),
      remote: () =>
        Effect.succeed(
          remote === undefined ? Option.none() : Option.some({ url: remote, token: "push-token" }),
        ),
    }),
  );

const workerWith = (...input: Parameters<typeof outside>) =>
  ThreadRecordWorker.layer.pipe(Layer.provide(outside(...input)));

/** Answers with one ask per message, so a record shows what was read. */
const echo = (seen: Array<string>) => (_: ModelSelection, messages: string) =>
  Effect.sync(() => {
    seen.push(messages);
    return { ...NO_CHANGES, asks: [ask({ summary: messages.split("\n")[1] ?? "" })] };
  });

const threadDriver = Effect.fnUntraced(function* () {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({ events: [threadCreatedEvent("created", makeThread(threadId, at(0)))] });
  let events = 0;
  const run = Effect.fnUntraced(function* (
    ordinal: number,
    minute: number,
    status: OrchestrationV2Run["status"],
    overrides: Partial<OrchestrationV2Run> = {},
  ) {
    const id = RunId.make(`run-${ordinal}`);
    const row = makeRun(threadId, id, at(minute), { ordinal, status, ...overrides });
    const event = runEvent(`event-${++events}`, "run.updated", row);
    yield* sink.write({ events: [event] });
    return event;
  });
  const says = Effect.fnUntraced(function* (
    ordinal: number,
    minute: number,
    text: string,
    overrides: Partial<OrchestrationV2ConversationMessage> = {},
  ) {
    const row = makeMessage(threadId, MessageId.make(`message-${ordinal}-${minute}`), at(minute), {
      role: "user",
      runId: RunId.make(`run-${ordinal}`),
      text,
      ...overrides,
    });
    const event = messageUpdatedEvent(`event-${++events}`, row);
    yield* sink.write({ events: [event] });
    return event;
  });
  const reports = (ordinal: number, minute: number, text: string) =>
    says(ordinal, minute, text, {
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
    });
  return { run, says, reports };
});

it.effect("falls back between writers and misses nothing that arrives while one writes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(at(30)));
    const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
    const thread = yield* threadDriver();
    yield* thread.run(1, 1, "running");
    const asked: Array<string> = [];
    const seen: Array<string> = [];
    let meanwhile: Effect.Effect<void> = Effect.void;
    const worker = yield* ThreadRecordWorker.ThreadRecordWorker.pipe(
      Effect.provide(
        workerWith((selection, messages) => {
          asked.push(selection.model);
          if (asked.length === 1) {
            return Effect.fail(
              new TextGenerationError({ operation: "generateThreadRecord", detail: "usage limit" }),
            );
          }
          seen.push(messages);
          return Effect.as(meanwhile, {
            ...NO_CHANGES,
            asks: [ask({ summary: `Ask ${seen.length}` })],
          });
        }),
      ),
    );

    yield* worker.observe(yield* thread.says(1, 1, "I want owner tabs"));
    yield* TestClock.adjust("61 seconds");
    yield* worker.updateNext();
    assert.deepEqual(asked, [], "one short message is no record yet");

    yield* worker.observe(yield* thread.says(1, 2, "And ship it in the next release"));
    meanwhile = thread
      .says(1, 3, "Actually keep the old sidebar")
      .pipe(Effect.flatMap(worker.observe), Effect.orDie);
    yield* TestClock.adjust("61 seconds");
    yield* worker.updateNext();
    assert.deepEqual(asked, ["claude-opus-5-6", "gemini-4-neon"]);

    meanwhile = Effect.void;
    yield* TestClock.adjust("61 seconds");
    yield* worker.updateNext();
    assert.include(seen[1], "keep the old sidebar");
    assert.notInclude(seen[1], "next release", "no message is read twice");

    const stored = Option.getOrThrow(yield* artifacts.get(threadId));
    assert.deepEqual(
      stored.record?.asks.map(({ summary }) => summary),
      ["Ask 1", "Ask 2"],
    );
    assert.isNull(stored.dueAt);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("reads turns whole and in order, around a changing queue", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(at(30)));
    const thread = yield* threadDriver();
    const seen: Array<string> = [];
    const worker = yield* ThreadRecordWorker.ThreadRecordWorker.pipe(
      Effect.provide(
        workerWith((_, messages) =>
          Effect.sync(() => {
            seen.push(messages);
            return { ...NO_CHANGES, asks: [ask({ summary: `Ask ${seen.length}` })] };
          }),
        ),
      ),
    );
    const update = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      yield* worker.observe(event);
      yield* TestClock.adjust("301 seconds");
      yield* worker.updateNext();
      return seen.at(-1) ?? "";
    });

    yield* thread.run(1, 1, "running");
    // T3 stores some of the user's own words itself, such as answers and imported messages.
    yield* thread.says(1, 1, "I want owner tabs", { creationSource: "server" });
    yield* thread.run(2, 3, "queued");
    yield* thread.says(2, 3, "Draft wording");
    yield* thread.run(3, 4, "queued");
    const queued = yield* thread.says(3, 4, "Taken out of the queue");
    yield* thread.says(1, 2, "Second ask");
    const first = yield* update(queued);
    assert.include(first, "user, 2026-11-12T10:01\nI want owner tabs");
    assert.notInclude(first, "Draft wording");

    // The queued message goes away before the running turn ends, then the other is edited.
    yield* update(yield* thread.run(3, 4, "cancelled", { startedAt: null, completedAt: at(5) }));
    yield* thread.says(2, 3, "Final wording");
    yield* thread.reports(1, 6, "Built in PR 1175");
    const ended = yield* update(yield* thread.run(1, 1, "completed", { completedAt: at(7) }));
    assert.include(ended, "Built in PR 1175");
    yield* thread.run(2, 8, "running");
    yield* thread.says(2, 9, "A guest wants it blue", {
      context: {
        version: 1,
        records: [],
        guest: { guestMessageId: GuestMessageId.make("guest-1"), name: "Sam", text: "Blue" },
      },
    });
    yield* thread.reports(2, 10, "Wording done");
    const last = yield* update(yield* thread.run(2, 8, "completed", { completedAt: at(11) }));
    assert.include(last, "user, 2026-11-12T10:03\nFinal wording");
    assert.include(last, "guest, 2026-11-12T10:09");
    assert.include(last, "Wording done");
    const all = seen.join("\n");
    assert.notInclude(all, "Draft wording");
    assert.notInclude(all, "Taken out of the queue");
  }).pipe(Effect.provide(testLayer())),
);

it.effect("reads the user's comments and quotes, which sit beside the message text", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(at(30)));
    const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
    const thread = yield* threadDriver();
    const seen: Array<string> = [];
    const worker = yield* ThreadRecordWorker.ThreadRecordWorker.pipe(
      Effect.provide(
        workerWith((_, messages) =>
          Effect.sync(() => {
            seen.push(messages);
            return {
              ...NO_CHANGES,
              remarks: ["remove the caveat", "Totals use the labeller", "Too much blue here"].map(
                (text) => ({ message: "m1", summary: `About: ${text}`, quote: text }),
              ),
            };
          }),
        ),
      ),
    );
    const cited = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment-1"),
      threadId,
      messageId: MessageId.make("cited"),
      text: "Totals use the labeller",
      comment: "Yes, next release",
      start: 0,
      end: 23,
      prefix: "",
      suffix: "",
    });
    const contextId = ComposerContextId.make("review-comment_1");
    const comment = {
      version: 1 as const,
      contextId,
      label: "home.png pin 1",
      kind: "review-comment" as const,
      sectionId: "image:1",
      sectionTitle: "Image comment",
      filePath: "home.png",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "pin 1",
      text: "remove the caveat",
      diff: "",
    };
    yield* thread.run(1, 1, "running");
    const pin = `[home.png pin 1](${formatComposerContextHref("review-comment", contextId)})`;
    yield* thread.says(1, 1, `${pin} ${cited}`, { context: { version: 1, records: [comment] } });
    yield* thread.says(
      1,
      2,
      "site:gallery\nReview of 2 comments (sent automatically after 45 s of inactivity)\n1. [home/hero] Sam: Too much blue here\n2. [home/nav] Sam: Good",
      { createdBy: "agent", creationSource: "mcp" },
    );
    yield* worker.observe(yield* thread.says(1, 3, "Second message"));
    yield* TestClock.adjust("61 seconds");
    yield* worker.updateNext();
    assert.include(seen[0], "[comment on home.png, pin 1]\nremove the caveat");
    assert.include(seen[0], "> Totals use the labeller\nYes, next release");
    assert.include(seen[0], "page comments, 2026-11-12T10:02");
    const stored = Option.getOrThrow(yield* artifacts.get(threadId));
    assert.deepEqual(
      stored.record?.remarks.map(({ quote }) => quote),
      ["remove the caveat", null, "Too much blue here"],
      "the quoted passage is the agent's",
    );
  }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "starts no record for an import, and reads late answers without quoting the question",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(30)));
      const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
      const thread = yield* threadDriver();
      const seen: Array<string> = [];
      const worker = yield* ThreadRecordWorker.ThreadRecordWorker.pipe(
        Effect.provide(workerWith(echo(seen))),
      );
      const update = Effect.gen(function* () {
        yield* TestClock.adjust("301 seconds");
        yield* worker.updateNext();
      });
      for (const [minute, text] of [
        [1, "Imported ask"],
        [2, "Another imported ask"],
      ] as const) {
        yield* worker.observe(
          yield* thread.says(0, minute, text, { runId: null, creationSource: "server" }),
        );
      }
      assert.isTrue(Option.isNone(yield* artifacts.get(threadId)));

      yield* thread.run(1, 5, "running");
      yield* worker.observe(yield* thread.says(1, 5, "Go on from there"));
      yield* worker.observe(yield* thread.run(1, 5, "completed", { completedAt: at(6) }));
      yield* update;
      assert.include(seen[0], "user, 2026-11-12T10:01\nImported ask");

      // Turn 2 is held in the queue while turn 3 runs and ends.
      yield* thread.run(2, 7, "queued");
      yield* thread.says(2, 7, "Held back");
      yield* thread.run(3, 8, "running");
      yield* thread.says(3, 8, "Ran first");
      yield* worker.observe(yield* thread.run(3, 8, "completed", { completedAt: at(9) }));
      yield* update;
      assert.include(seen[1], "Ran first");
      assert.notInclude(seen[1], "Held back");
      yield* thread.run(2, 7, "completed", { ordinal: 4, completedAt: at(12) });
      yield* worker.observe(
        yield* thread.says(3, 13, "Drop the owner tabs? No, keep them", {
          id: MessageId.make("async-answer:request-1"),
          creationSource: "server",
        }),
      );
      yield* update;
      assert.include(seen[2], "Held back");
      assert.include(seen[2], "user answered, 2026-11-12T10:13\nQ: Drop the owner tabs?");
      assert.lengthOf(seen, 3);
    }).pipe(Effect.provide(testLayer())),
);

it.effect("keeps every version, also those between two writes and after losing the folder", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
    const folder = yield* ArtifactFolder.ArtifactFolder;
    yield* threadDriver();
    const worker = yield* ThreadRecordWorker.ThreadRecordWorker.pipe(
      Effect.provide(workerWith(echo([]))),
    );
    const note = (name: string, text: string) =>
      artifacts.setNote({ threadId, name, text, now: "2026-11-12T10:00:00.000Z" });
    yield* note("design", "Tabs");
    yield* note("design", "Tabs, no sidebar");
    yield* note("design", "Tabs, no sidebar");
    yield* note("design", "");
    const all = { threadId, note: undefined, offset: 0, limit: 50 };
    const readBack = Effect.gen(function* () {
      const changes = yield* folder.history({ ...all, note: "design" });
      assert.deepEqual(
        changes.map(({ summary }) => summary),
        ["note design deleted", "note design changed", "note design added"],
      );
      const texts = yield* Effect.forEach(changes, ({ version }) =>
        folder.readVersion({ threadId, note: "design", version }),
      );
      assert.deepEqual(texts.map(Option.getOrNull), [null, "Tabs, no sidebar", "Tabs"]);
      assert.isTrue(
        Option.isNone(yield* folder.readVersion({ threadId, note: "design", version: "--help" })),
      );
    });
    yield* worker.saveChanged();
    yield* readBack;

    yield* fileSystem.remove(path.dirname(yield* folder.recordPath(threadId)), { recursive: true });
    yield* note("later", "Still here");
    yield* worker.saveChanged();
    yield* readBack;
    assert.equal((yield* folder.history(all))[0]?.summary, "note later added");
  }).pipe(Effect.provide(testLayer())),
);

type RestoreCase = {
  readonly name: string;
  readonly folderGone?: boolean;
  readonly beforeCloudflare?: boolean;
  readonly interrupted?: boolean;
};
const restoreCases: ReadonlyArray<RestoreCase> = [
  { name: "the folder kept" },
  { name: "the folder gone", folderGone: true },
  { name: "a backup from before Cloudflare was connected", beforeCloudflare: true },
  { name: "the server stopping halfway through taking it back", interrupted: true },
];

it.effect.each(restoreCases)(
  "takes a newer record back after a database restore, with $name",
  ({ folderGone, beforeCloudflare, interrupted }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(30)));
      const sql = yield* SqlClient.SqlClient;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const processes = yield* ProcessRunner.ProcessRunner;
      const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
      const folder = yield* ArtifactFolder.ArtifactFolder;
      const thread = yield* threadDriver();
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const remote = path.join(directory, "remote.git");
      const git = (...args: ReadonlyArray<string>) =>
        processes
          .run({ command: "git", args, cwd: directory })
          .pipe(Effect.map(({ stdout }) => stdout.trim()));
      yield* git("init", "--bare", "-b", "main", remote);
      const seen: Array<string> = [];
      const worker = yield* ThreadRecordWorker.ThreadRecordWorker.pipe(
        Effect.provide(workerWith(echo(seen), remote)),
      );
      const turn = Effect.fnUntraced(function* (ordinal: number, minute: number, text: string) {
        yield* thread.run(ordinal, minute, "running");
        yield* worker.observe(yield* thread.says(ordinal, minute, text));
        yield* worker.observe(
          yield* thread.run(ordinal, minute, "completed", { completedAt: at(minute + 1) }),
        );
        yield* TestClock.adjust("61 seconds");
        yield* worker.updateNext();
      });
      const now = "2026-11-12T10:00:00.000Z";
      const long = " and a reason that is long enough to be worth a record".repeat(10);

      yield* turn(1, 1, `Owner tabs${long}`);
      yield* worker.saveChanged();
      yield* sql`CREATE TABLE artifacts_backup AS SELECT * FROM thread_artifacts`;
      if (beforeCloudflare === true) {
        yield* sql`UPDATE artifacts_backup SET saved_revision = 0, saved_commit = NULL`;
      }
      yield* artifacts.setNote({ threadId, name: "design", text: "Tabs, no sidebar", now });
      yield* turn(2, 3, `Next release${long}`);
      yield* worker.saveChanged();
      yield* turn(3, 5, `Keep it blue${long}`);
      yield* worker.saveChanged();
      const history = yield* git("-C", remote, "rev-list", "main");

      // The backup knows the first turn only, and the thread goes on from there.
      yield* sql`DELETE FROM thread_artifacts`;
      yield* sql`DELETE FROM thread_artifact_notes`;
      yield* sql`DELETE FROM thread_artifact_versions`;
      yield* sql`INSERT INTO thread_artifacts SELECT * FROM artifacts_backup`;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id IN ('run-2', 'run-3')`;
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE run_id IN ('run-2', 'run-3')`;
      if (folderGone === true) {
        yield* fileSystem.remove(path.dirname(yield* folder.recordPath(threadId)), {
          recursive: true,
        });
      }
      if (interrupted === true) {
        const row = Option.getOrThrow(yield* artifacts.get(threadId));
        const taken = yield* folder.push(row, { url: remote, token: "push-token" });
        assert.equal(taken._tag, "Newer", "and nothing stored it");
      }
      if (beforeCloudflare === true) yield* worker.saveChanged();
      yield* artifacts.setNote({ threadId, name: "after", text: "Written since", now });
      yield* turn(2, 20, `After the restore${long}`);
      yield* worker.saveChanged();
      yield* worker.updateNext();
      yield* worker.saveChanged();

      const restored = Option.getOrThrow(yield* artifacts.get(threadId));
      assert.deepEqual(
        restored.record?.asks.map(({ summary }) => summary.slice(0, 12)),
        ["Owner tabs a", "Next release", "Keep it blue", "After the re"],
      );
      assert.deepEqual(
        (yield* artifacts.notes(threadId)).map(({ name }) => name),
        ["after", "design"],
      );
      assert.equal(restored.savedRevision, restored.revision);
      const saved = yield* git("-C", remote, "show", "main:RECORD.md");
      for (const text of ["Keep it blue", "After the restore"]) assert.include(saved, text);
      const kept = yield* git("-C", remote, "rev-list", "main");
      for (const commit of history.split("\n")) assert.include(kept, commit);

      yield* worker.remove(threadId);
      assert.isFalse(yield* folder.exists(threadId));
      assert.equal(yield* git("-C", remote, "for-each-ref"), "");
      const read = seen.length;
      yield* turn(5, 40, `Only this is new${long}`);
      yield* worker.saveChanged();
      assert.lengthOf(seen, read + 1);
      assert.notInclude(seen.at(-1), "After the restore");
      assert.notInclude(yield* git("-C", remote, "show", "main:RECORD.md"), "Keep it blue");
    }).pipe(Effect.provide(testLayer())),
);
