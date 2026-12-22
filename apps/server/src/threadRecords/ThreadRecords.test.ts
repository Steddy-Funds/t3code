import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  type ModelSelection,
  RunId,
  TextGenerationError,
  ThreadId,
  type ThreadRecord,
  type ThreadRecordChanges,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
const NO_CHANGES: ThreadRecordChanges = { goal: null, asks: [], decisions: [], questions: [] };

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
    "postgres://admin:hunter2@db.internal/prod",
    "someone@example.com",
    "DB_PASSWORD=correct-horse",
    "Authorization: Bearer abcdefghijklmnop.qrstuv",
    "-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----",
  ]) {
    assert.notInclude(scrubSecrets(`before ${secret} after`), secret, secret);
  }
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
      connected: Effect.succeed(remote !== undefined),
      remote: () =>
        Effect.succeed(
          remote === undefined ? Option.none() : Option.some({ url: remote, token: "push-token" }),
        ),
    }),
  );

it.effect("reads each message once, falls back between writers and misses nothing meanwhile", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(at(30)));
    const sink = yield* EventSink.EventSinkV2;
    const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
    const runId = RunId.make("run-1");
    yield* sink.write({
      events: [
        threadCreatedEvent("created", makeThread(threadId, at(0))),
        runEvent("run", "run.created", makeRun(threadId, runId, at(1), { status: "running" })),
      ],
    });
    const says = Effect.fnUntraced(function* (id: string, minute: number, text: string) {
      const event = messageUpdatedEvent(
        id,
        makeMessage(threadId, MessageId.make(id), at(minute), { role: "user", runId, text }),
      );
      yield* sink.write({ events: [event] });
      return event;
    });
    const asked: Array<string> = [];
    const seen: Array<string> = [];
    let meanwhile: Effect.Effect<void> = Effect.void;
    const worker = yield* ThreadRecordWorker.make.pipe(
      Effect.provide(
        outside((selection, messages) => {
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

    yield* worker.observe(yield* says("one", 1, "I want owner tabs"));
    yield* TestClock.adjust("61 seconds");
    yield* worker.tick();
    assert.deepEqual(asked, [], "one short message is no record yet");

    yield* worker.observe(yield* says("two", 2, "And ship it in the next release"));
    meanwhile = says("three", 3, "Actually keep the old sidebar").pipe(
      Effect.flatMap(worker.observe),
      Effect.orDie,
    );
    yield* TestClock.adjust("61 seconds");
    yield* worker.tick();
    assert.deepEqual(asked, ["claude-opus-5-6", "gemini-4-neon"]);
    assert.include(seen[0], "owner tabs");

    meanwhile = Effect.void;
    yield* TestClock.adjust("61 seconds");
    yield* worker.tick();
    assert.include(seen[1], "keep the old sidebar");
    assert.notInclude(seen[1], "next release");

    // The turn's own report is read once it ends.
    const report = makeMessage(threadId, MessageId.make("report"), at(4), {
      runId,
      text: "Built in PR 1175",
    });
    const ended = runEvent(
      "ended",
      "run.updated",
      makeRun(threadId, runId, at(1), { completedAt: at(5) }),
    );
    yield* sink.write({ events: [messageUpdatedEvent("report", report), ended] });
    yield* worker.observe(ended);
    yield* TestClock.adjust("301 seconds");
    yield* worker.tick();
    assert.include(seen[2], "PR 1175");

    const stored = Option.getOrThrow(yield* artifacts.get(threadId));
    assert.deepEqual(
      stored.record?.asks.map(({ summary }) => summary),
      ["Ask 1", "Ask 2", "Ask 3"],
    );
    assert.isNull(stored.dueAt);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("pushes every revision and takes back a newer record after a database restore", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processes = yield* ProcessRunner.ProcessRunner;
    const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
    const folder = yield* ArtifactFolder.ArtifactFolder;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const remote = path.join(directory, "remote.git");
    const git = (...args: ReadonlyArray<string>) =>
      processes
        .run({ command: "git", args, cwd: directory })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    yield* git("init", "--bare", "-b", "main", remote);
    const now = "2026-11-12T10:00:00.000Z";
    const record = (goal: string, runOrdinal = 0): ThreadRecord => ({
      ...EMPTY_RECORD,
      goal,
      cursor: { ...EMPTY_RECORD.cursor, runOrdinal },
    });
    const worker = yield* ThreadRecordWorker.make.pipe(
      Effect.provide(outside(() => Effect.succeed(NO_CHANGES), remote)),
    );
    const store = Effect.fnUntraced(function* (goal: string, runOrdinal = 0) {
      const changed = {
        threadId,
        activity: 0,
        record: record(goal, runOrdinal),
        changed: true,
        dueAt: null,
      };
      yield* artifacts.finish({ ...changed, now });
      yield* worker.tick();
    });
    yield* artifacts.setNote({ threadId, name: "design", text: "Tabs, no sidebar", now });
    yield* store("First");
    yield* store("Second", 9);
    assert.equal(
      yield* git("-C", remote, "log", "--format=%s"),
      "Record revision 3\nRecord revision 2",
    );

    // As after restoring a backup: older rows, and no folder.
    const backup = { threadId, record: record("Backup"), notes: [], revision: 0 };
    yield* artifacts.adopt({ ...backup, dueAt: Number.MAX_SAFE_INTEGER, now });
    yield* fileSystem.remove(path.dirname(yield* folder.recordPath(threadId)), { recursive: true });
    yield* store("Backup", 4);
    const restored = Option.getOrThrow(yield* artifacts.get(threadId));
    assert.equal(restored.record?.goal, "Second");
    assert.equal(restored.record?.cursor.runOrdinal, 4, "turns after the backup are still read");
    assert.deepEqual(yield* artifacts.notes(threadId), [
      { name: "design", text: "Tabs, no sidebar" },
    ]);

    yield* store("Third");
    assert.include(yield* git("-C", remote, "show", "main:RECORD.md"), "Third");
    assert.equal(yield* git("-C", remote, "rev-list", "--count", "main"), "3");
  }).pipe(Effect.provide(testLayer())),
);
