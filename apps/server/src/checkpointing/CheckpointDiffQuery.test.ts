import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  OrchestrationGetTurnDiffFileContentsError,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2Run,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnDiffFileContentsUnavailableReason,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
} from "../../testkit/CheckpointFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { VcsCheckpointFile, VcsReadCheckpointFileInput } from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointDiffQuery from "./CheckpointDiffQuery.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import {
  CheckpointFileContentsUnavailableError,
  CheckpointRefUnavailableError,
  CheckpointThreadNotFoundError,
  CheckpointTurnRangeUnavailableError,
} from "./Errors.ts";

const NOW = DateTime.makeUnsafe("2026-09-08T12:00:00.000Z");
const threadId = ThreadId.make("thread:checkpoint-diff-v2");
const firstRunId = RunId.make("run:checkpoint-diff-v2:1");
const secondRunId = RunId.make("run:checkpoint-diff-v2:2");
const firstScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:1");
const secondScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:2");
const secondRef = CheckpointRef.make("refs/t3/test/second");

interface SeedCheckpointThreadInput {
  readonly threadId?: ThreadId;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly scopes: ReadonlyArray<OrchestrationV2CheckpointScope>;
  readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
}

const seedCheckpointThread = (input: SeedCheckpointThreadInput) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const tid = input.threadId ?? threadId;
    yield* projections.apply(threadCreatedEvent(`seed:${tid}:thread`, makeThread(tid, NOW)));
    for (const [index, run] of input.runs.entries()) {
      yield* projections.apply(runEvent(`seed:${tid}:run:${index}`, "run.updated", run));
    }
    for (const [index, scope] of input.scopes.entries()) {
      yield* projections.apply(checkpointScopeCreatedEvent(`seed:${tid}:scope:${index}`, scope));
    }
    for (const [index, checkpoint] of input.checkpoints.entries()) {
      yield* projections.apply(
        checkpointCapturedEvent(`seed:${tid}:checkpoint:${index}`, checkpoint),
      );
    }
  });

function layerProjectionRuntime() {
  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-diff-query" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  );
  return Layer.mergeAll(
    databaseLayer,
    runtimeLayer,
    IdAllocator.layer,
    ThreadManagement.layer.pipe(
      Layer.provide(
        Layer.mergeAll(runtimeLayer, CommandReceiptStore.layer, ServerSettings.layerTest({})),
      ),
      Layer.provide(databaseLayer),
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)));
}

function queryLayer(input: {
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly authoredPaths?: ReadonlySet<string>;
  readonly readCheckpointFile?: CheckpointStore.CheckpointStore["Service"]["readCheckpointFile"];
}) {
  const baseLayer = layerProjectionRuntime();
  return Layer.merge(
    baseLayer,
    CheckpointDiffQuery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          baseLayer,
          checkpointStoreTestLayer({
            diffCheckpoints: input.diffCheckpoints ?? (() => Effect.succeed("diff")),
            listAuthoredPaths: () => Effect.succeed(input.authoredPaths ?? null),
            readCheckpointFile:
              input.readCheckpointFile ??
              (() =>
                Effect.die(new Error("Unexpected call to CheckpointStore.readCheckpointFile"))),
          }),
        ),
      ),
    ),
  );
}

function defaultSeed(): SeedCheckpointThreadInput {
  return {
    runs: [
      makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
      makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
    ],
    scopes: [
      makeCheckpointScope(threadId, firstScopeId, NOW, { runId: firstRunId }),
      makeCheckpointScope(threadId, secondScopeId, NOW, { runId: secondRunId }),
    ],
    checkpoints: [
      makeCheckpoint(threadId, secondScopeId, 1, NOW, {
        runId: secondRunId,
        appRunOrdinal: 2,
        ref: secondRef,
      }),
    ],
  };
}

it.effect("excludes ready checkpoints from rolled-back runs", () => {
  const seed = defaultSeed();
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      runs: seed.runs.map((run) =>
        run.id === secondRunId ? { ...run, status: "rolled_back" as const } : run,
      ),
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointTurnRangeUnavailableError);
    assert.deepEqual(
      {
        requestedTurnCount: error.requestedTurnCount,
        availableTurnCount: error.availableTurnCount,
      },
      { requestedTurnCount: 2, availableTurnCount: 1 },
    );
  }).pipe(Effect.provide(queryLayer({})));
});

function makeStoppedRunSeed(stoppedRunCheckpoint: boolean): SeedCheckpointThreadInput {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const checkpoint = (ordinalWithinScope: number, runId: RunId | null) =>
    makeCheckpoint(threadId, firstScopeId, ordinalWithinScope, NOW, {
      runId,
      appRunOrdinal: runId === null ? null : ordinalWithinScope,
      ref: CheckpointRef.make(`refs/t3/test/ordinal/${ordinalWithinScope}`),
    });
  return {
    runs: [
      makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
      makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "interrupted" }),
      makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" }),
    ],
    scopes: [
      makeCheckpointScope(threadId, firstScopeId, NOW, { runId: thirdRunId }),
      makeCheckpointScope(threadId, secondScopeId, NOW, { runId: secondRunId, kind: "tool" }),
    ],
    checkpoints: [
      makeCheckpoint(threadId, secondScopeId, 2, NOW, {
        ref: CheckpointRef.make("refs/t3/test/tool/2"),
      }),
      checkpoint(0, null),
      checkpoint(1, firstRunId),
      checkpoint(2, stoppedRunCheckpoint ? secondRunId : null),
      checkpoint(3, thirdRunId),
    ],
  };
}

it.effect.each([false, true])(
  "diffs a stopped run and the turn after it from their checkpoints (stopped run captured: %s)",
  (stoppedRunCheckpoint) => {
    const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
    const layer = queryLayer({
      diffCheckpoints: (input) =>
        Effect.sync(() => {
          calls.push(input);
          return "diff --git a/file b/file";
        }),
    });

    return Effect.gen(function* () {
      yield* seedCheckpointThread(makeStoppedRunSeed(stoppedRunCheckpoint));
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 2, toTurnCount: 3 });

      assert.strictEqual(result.diff, "diff --git a/file b/file");
      yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
      yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
      assert.deepEqual(
        calls.map((input) => ({
          from: input.fromCheckpointRef,
          to: input.toCheckpointRef,
        })),
        [
          { from: "refs/t3/test/ordinal/2", to: "refs/t3/test/ordinal/3" },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/3" },
          {
            from: yield* checkpointRefForScopeOrdinal({
              scopeId: firstScopeId,
              ordinalWithinScope: 0,
            }),
            to: "refs/t3/test/ordinal/3",
          },
        ],
      );
      const stoppedTurn = query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      if (stoppedRunCheckpoint) {
        // The stopped run's own checkpoint makes it a turn with a diff.
        yield* stoppedTurn;
        const stoppedInput = calls.at(-1)!;
        assert.deepEqual(
          { from: stoppedInput.fromCheckpointRef, to: stoppedInput.toCheckpointRef },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/2" },
        );
        return;
      }
      const stoppedTurnError = yield* stoppedTurn.pipe(Effect.flip);
      assert.instanceOf(stoppedTurnError, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: stoppedTurnError.checkpoint, turnCount: stoppedTurnError.turnCount },
        { checkpoint: "to", turnCount: 2 },
      );
    }).pipe(Effect.provide(layer));
  },
);

function realGitLayer() {
  const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
  const layerStore = Layer.fresh(CheckpointStore.layer).pipe(
    Layer.provide(Layer.fresh(VcsDriverRegistry.layer).pipe(Layer.provide(layerVcsProcess))),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  return Layer.mergeAll(layerProjectionRuntime(), layerStore, layerVcsProcess);
}

it.effect("shares the turn and full-thread diff budget across real Git batches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const store = yield* CheckpointStore.CheckpointStore;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-aggregate-" });
    const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      process.run({
        operation: "CheckpointDiffQuery.test.git",
        command: "git",
        cwd,
        args,
        ...(env === undefined ? {} : { env }),
      });
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* fs.writeFileString(path.join(cwd, "README.md"), "initial\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);

    const aggThreadId = ThreadId.make("thread:aggregate-runtime");
    const runId = RunId.make("run:aggregate-runtime");
    const scopeId = CheckpointScopeId.make("scope:aggregate-runtime");
    const fromCheckpointRef = yield* checkpointRefForScopeOrdinal({
      scopeId,
      ordinalWithinScope: 0,
    });
    const toCheckpointRef = CheckpointRef.make("refs/t3/test/aggregate-after");
    yield* store.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    // The old commit models files imported by a pull after the baseline was captured.
    yield* fs.writeFileString(path.join(cwd, "upstream.ts"), "imported\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "imported"], {
      ...globalThis.process.env,
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    });
    const ownPaths = Array.from({ length: 1_600 }, (_, index) => `src/module-${index}/file.ts`);
    yield* Effect.forEach(
      ownPaths,
      (file) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
          yield* fs.writeFileString(path.join(cwd, file), `${"x".repeat(12_000)}\n`);
        }),
      { concurrency: 16, discard: true },
    );
    yield* store.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });

    yield* seedCheckpointThread({
      threadId: aggThreadId,
      runs: [makeRun(aggThreadId, runId, NOW, { ordinal: 1, status: "completed" })],
      scopes: [makeCheckpointScope(aggThreadId, scopeId, NOW, { runId, cwd })],
      checkpoints: [
        makeCheckpoint(aggThreadId, scopeId, 1, NOW, {
          runId,
          appRunOrdinal: 1,
          ref: toCheckpointRef,
        }),
      ],
    });

    const patchSizes: number[] = [];
    const query = yield* CheckpointDiffQuery.make.pipe(
      Effect.provideService(CheckpointStore.CheckpointStore, {
        ...store,
        diffCheckpoints: (input) =>
          store.diffCheckpoints(input).pipe(
            Effect.tap((patch) =>
              Effect.sync(() => {
                if (input.format !== "numstat") {
                  patchSizes.push(Buffer.byteLength(patch));
                }
              }),
            ),
          ),
      }),
    );
    const turn = yield* query.getTurnDiff({
      threadId: aggThreadId,
      fromTurnCount: 0,
      toTurnCount: 1,
    });
    const turnPatchSizes = patchSizes.splice(0);
    const fullThread = yield* query.getFullThreadDiff({ threadId: aggThreadId, toTurnCount: 1 });
    assert.isTrue(fullThread.diff === turn.diff);
    assert.isAtMost(Buffer.byteLength(turn.diff), 10_000_000);
    assert.isTrue(turn.diff.endsWith("\n\n[truncated]"));
    assert.include(turn.diff, "src/module-0/file.ts");
    assert.notInclude(turn.diff, "upstream.ts");
    assert.lengthOf(turnPatchSizes, 2);
    assert.deepEqual(patchSizes, turnPatchSizes);
    assert.isBelow(turnPatchSizes[0]!, 10_000_000);
    assert.strictEqual(
      turnPatchSizes.reduce((sum, size) => sum + size, 0),
      10_000_001,
    );
  }).pipe(Effect.provide(realGitLayer())),
);

it.effect("truncates a storage-cut UTF-8 character without replacement text", () => {
  const prefix = "x".repeat(9_999_985);
  const layer = queryLayer({
    diffCheckpoints: (input) =>
      Effect.succeed(
        Buffer.from(`${prefix}😀${"x".repeat(9)}😀tail`)
          .subarray(0, input.maxOutputBytes)
          .toString("utf8"),
      ),
  });
  return Effect.gen(function* () {
    yield* seedCheckpointThread(defaultSeed());
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });
    assert.isAtMost(Buffer.byteLength(result.diff), 10_000_000);
    assert.isTrue(result.diff === `${prefix}\n\n[truncated]`);
    // A thread without tracked repositories keeps the payload it always had.
    assert.notProperty(result, "repositories");
  }).pipe(Effect.provide(layer));
});

it.effect("preserves an exact-fit filtered patch across batches without a marker", () => {
  const ownPaths = Array.from({ length: 1_000 }, (_, index) => `src/module-${index}/file.ts`);
  const patches = ["é".repeat(3_000_000), "x".repeat(4_000_000)];
  let patchReads = 0;
  const layer = queryLayer({
    authoredPaths: new Set(ownPaths),
    diffCheckpoints: (input) =>
      Effect.sync(() =>
        input.format === "numstat"
          ? [...ownPaths, "upstream.ts"].map((path) => `1\t0\t${path}\0`).join("")
          : patches[patchReads++]!,
      ),
  });
  return Effect.gen(function* () {
    yield* seedCheckpointThread(defaultSeed());
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.isTrue(result.diff === patches.join(""));
    assert.strictEqual(patchReads, 2);
  }).pipe(Effect.provide(layer));
});

const fileContentsRequest = (path: string, previousPath?: string) => ({
  threadId,
  fromTurnCount: 0,
  toTurnCount: 2,
  path,
  ...(previousPath === undefined ? {} : { previousPath }),
});

const text = (contents: string): VcsCheckpointFile => ({ kind: "text", contents });

/** What `git diff --numstat -z` prints: a rename is `counts<TAB>NUL old NUL new NUL`. */
const numstatOf = (...files: ReadonlyArray<{ path: string; previousPath?: string }>) =>
  files
    .map((file) =>
      file.previousPath === undefined
        ? `1\t0\t${file.path}\0`
        : `1\t1\t\0${file.previousPath}\0${file.path}\0`,
    )
    .join("");

function fileContentsFixture(input: {
  readonly numstat: string;
  readonly from?: Readonly<Record<string, VcsCheckpointFile>>;
  readonly to?: Readonly<Record<string, VcsCheckpointFile>>;
  readonly authoredPaths?: ReadonlySet<string>;
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly readCheckpointFile?: CheckpointStore.CheckpointStore["Service"]["readCheckpointFile"];
}) {
  const diffCheckpoints = vi.fn(
    input.diffCheckpoints ??
      ((_input: CheckpointStore.DiffCheckpointsInput) => Effect.succeed(input.numstat)),
  );
  const readCheckpointFile = vi.fn(
    input.readCheckpointFile ??
      ((read: VcsReadCheckpointFileInput) =>
        Effect.succeed<VcsCheckpointFile>(
          (read.checkpointRef === secondRef ? input.to : input.from)?.[read.path] ?? {
            kind: "missing",
          },
        )),
  );
  const layer = queryLayer({
    diffCheckpoints,
    readCheckpointFile,
    ...(input.authoredPaths === undefined ? {} : { authoredPaths: input.authoredPaths }),
  });
  /** `from:path` / `to:path`, sorted: the two sides are read concurrently. */
  const reads = () =>
    readCheckpointFile.mock.calls
      .map(([read]) => `${read.checkpointRef === secondRef ? "to" : "from"}:${read.path}`)
      .toSorted();
  return { layer, diffCheckpoints, readCheckpointFile, reads };
}

function assertRefused(
  error: unknown,
  reason: TurnDiffFileContentsUnavailableReason,
  path = "src/a.ts",
) {
  assert.instanceOf(error, CheckpointFileContentsUnavailableError);
  assert.deepEqual(
    { threadId: error.threadId, path: error.path, reason: error.reason },
    { threadId, path, reason },
  );
}

it.effect.each([
  {
    name: "a changed file",
    files: [{ path: "src/a.ts" }],
    from: { "src/a.ts": text("old\n") },
    to: { "src/a.ts": text("new\n") },
    request: fileContentsRequest("src/a.ts"),
    expected: { oldContents: "old\n", newContents: "new\n" },
    reads: ["from:src/a.ts", "to:src/a.ts"],
  },
  {
    name: "a renamed file",
    files: [{ path: "src/b.ts", previousPath: "src/a.ts" }],
    from: { "src/a.ts": text("old\n"), "src/b.ts": text("not this\n") },
    to: { "src/b.ts": text("new\n"), "src/a.ts": text("nor this\n") },
    request: fileContentsRequest("src/b.ts", "src/a.ts"),
    expected: { oldContents: "old\n", newContents: "new\n" },
    reads: ["from:src/a.ts", "to:src/b.ts"],
  },
  {
    name: "an added file",
    files: [{ path: "src/a.ts" }],
    from: {},
    to: { "src/a.ts": text("new\n") },
    request: fileContentsRequest("src/a.ts"),
    expected: { oldContents: "", newContents: "new\n" },
    reads: ["from:src/a.ts", "to:src/a.ts"],
  },
  {
    name: "a deleted file",
    files: [{ path: "src/a.ts" }],
    from: { "src/a.ts": text("old\n") },
    to: {},
    request: fileContentsRequest("src/a.ts"),
    expected: { oldContents: "old\n", newContents: "" },
    reads: ["from:src/a.ts", "to:src/a.ts"],
  },
])("reads both sides of $name from the range's refs", (row) => {
  const fixture = fileContentsFixture({ numstat: numstatOf(...row.files), ...row });
  return Effect.gen(function* () {
    yield* seedCheckpointThread(defaultSeed());
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiffFileContents(row.request);

    assert.deepEqual(result, row.expected);
    assert.deepEqual(fixture.reads(), row.reads);
    // Whitespace-only changes are files of the diff too, so the listing must not ignore them.
    assert.lengthOf(fixture.diffCheckpoints.mock.calls, 1);
    const [listing] = fixture.diffCheckpoints.mock.calls[0]!;
    assert.deepEqual(
      {
        cwd: listing.cwd,
        to: listing.toCheckpointRef,
        format: listing.format,
        filePaths: listing.filePaths,
        ignoreWhitespace: listing.ignoreWhitespace,
        fallbackFromToHead: listing.fallbackFromToHead,
      },
      {
        cwd: "/repo",
        to: secondRef,
        format: "numstat",
        // The whole range, never a path-limited listing.
        filePaths: undefined,
        ignoreWhitespace: false,
        fallbackFromToHead: false,
      },
    );
    assert.strictEqual(
      listing.fromCheckpointRef,
      yield* checkpointRefForScopeOrdinal({ scopeId: firstScopeId, ordinalWithinScope: 0 }),
    );
    assert.isTrue(
      fixture.readCheckpointFile.mock.calls.every(([read]) => read.maxBytes === 1_048_576),
    );
  }).pipe(Effect.provide(fixture.layer));
});

it.effect("reads the turn after a stopped run from its parent checkpoint", () => {
  const fixture = fileContentsFixture({
    numstat: numstatOf({ path: "src/a.ts" }),
    from: { "src/a.ts": text("old\n") },
    to: { "src/a.ts": text("new\n") },
    // The refs differ from defaultSeed's, so key the sides by the ref read.
    readCheckpointFile: (read) =>
      Effect.succeed<VcsCheckpointFile>(text(`${read.checkpointRef}|${read.cwd}|${read.path}`)),
  });
  return Effect.gen(function* () {
    yield* seedCheckpointThread(makeStoppedRunSeed(false));
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiffFileContents({
      ...fileContentsRequest("src/a.ts"),
      fromTurnCount: 2,
      toTurnCount: 3,
    });
    assert.deepEqual(result, {
      oldContents: "refs/t3/test/ordinal/2|/repo|src/a.ts",
      newContents: "refs/t3/test/ordinal/3|/repo|src/a.ts",
    });
  }).pipe(Effect.provide(fixture.layer));
});

it.effect.each([
  {
    name: "a path the range did not change",
    numstat: "",
    request: fileContentsRequest("src/a.ts"),
  },
  {
    name: "a path whose listing names only another file",
    numstat: numstatOf({ path: "src/other.ts" }),
    request: fileContentsRequest("src/a.ts"),
  },
  {
    name: "a previousPath that is not the file's rename source",
    numstat: numstatOf({ path: "src/b.ts", previousPath: "src/a.ts" }),
    request: fileContentsRequest("src/b.ts", "src/elsewhere.ts"),
    path: "src/b.ts",
  },
  {
    name: "a previousPath for a file that was not renamed",
    numstat: numstatOf({ path: "src/a.ts" }),
    request: fileContentsRequest("src/a.ts", "src/old.ts"),
  },
  {
    name: "a file a git import brought in",
    numstat: numstatOf({ path: "src/a.ts" }),
    authoredPaths: new Set(["src/other.ts"]),
    request: fileContentsRequest("src/a.ts"),
  },
  {
    name: "a renamed file where a git import brought in both paths",
    numstat: numstatOf({ path: "src/b.ts", previousPath: "src/a.ts" }),
    authoredPaths: new Set(["src/other.ts"]),
    request: fileContentsRequest("src/b.ts", "src/a.ts"),
    path: "src/b.ts",
  },
])("refuses $name as not in the diff, though both checkpoints hold it", (row) => {
  const everything = {
    "src/a.ts": text("exists\n"),
    "src/b.ts": text("exists\n"),
    "src/other.ts": text("exists\n"),
  };
  const fixture = fileContentsFixture({ ...row, from: everything, to: everything });
  return Effect.gen(function* () {
    yield* seedCheckpointThread(defaultSeed());
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query.getTurnDiffFileContents(row.request).pipe(Effect.flip);

    assertRefused(error, "not_in_diff", row.path);
    assert.deepEqual(fixture.reads(), []);
  }).pipe(Effect.provide(fixture.layer));
});

it.effect.each([
  {
    name: "the new path was authored",
    authoredPaths: new Set(["src/b.ts"]),
  },
  {
    name: "only the rename source was authored",
    authoredPaths: new Set(["src/a.ts"]),
  },
])("keeps a renamed file when $name", ({ authoredPaths }) => {
  const fixture = fileContentsFixture({
    numstat: numstatOf({ path: "src/b.ts", previousPath: "src/a.ts" }),
    authoredPaths,
    from: { "src/a.ts": text("old\n") },
    to: { "src/b.ts": text("new\n") },
  });
  return Effect.gen(function* () {
    yield* seedCheckpointThread(defaultSeed());
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    assert.deepEqual(
      yield* query.getTurnDiffFileContents(fileContentsRequest("src/b.ts", "src/a.ts")),
      { oldContents: "old\n", newContents: "new\n" },
    );
  }).pipe(Effect.provide(fixture.layer));
});

it.effect("refuses an empty range without reading the thread or the store", () => {
  // No thread is seeded, so loading it would fail with CheckpointThreadNotFoundError instead.
  const fixture = fileContentsFixture({ numstat: numstatOf({ path: "src/a.ts" }) });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    for (const turnCount of [0, 2]) {
      const error = yield* query
        .getTurnDiffFileContents({
          ...fileContentsRequest("src/a.ts"),
          fromTurnCount: turnCount,
          toTurnCount: turnCount,
        })
        .pipe(Effect.flip);
      assertRefused(error, "not_in_diff");
    }
    assert.lengthOf(fixture.diffCheckpoints.mock.calls, 0);
    assert.lengthOf(fixture.readCheckpointFile.mock.calls, 0);
  }).pipe(Effect.provide(fixture.layer));
});

it.effect.each(
  (["too_large", "binary", "not_a_file"] as const).flatMap((kind) =>
    (["from", "to"] as const).map((side) => ({
      kind,
      side,
      reason: kind === "not_a_file" ? ("unavailable" as const) : kind,
    })),
  ),
)("refuses a file whose $side side is $kind as $reason", ({ kind, side, reason }) => {
  const fixture = fileContentsFixture({
    numstat: numstatOf({ path: "src/a.ts" }),
    from: { "src/a.ts": side === "from" ? { kind } : text("fine\n") },
    to: { "src/a.ts": side === "to" ? { kind } : text("fine\n") },
  });
  return Effect.gen(function* () {
    yield* seedCheckpointThread(defaultSeed());
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiffFileContents(fileContentsRequest("src/a.ts"))
      .pipe(Effect.flip);
    assertRefused(error, reason);
  }).pipe(Effect.provide(fixture.layer));
});

it.effect.each([
  {
    name: "an unknown thread",
    seed: null,
    from: 0,
    to: 2,
  },
  { name: "a range past the last completed turn", seed: defaultSeed(), from: 0, to: 3 },
  {
    name: "a turn whose checkpoint was never captured",
    seed: makeStoppedRunSeed(false),
    from: 1,
    to: 2,
  },
  { name: "a missing from checkpoint", seed: defaultSeed(), from: 1, to: 2 },
])("fails $name exactly as the turn diff does", ({ seed, from, to }) => {
  const fixture = fileContentsFixture({ numstat: numstatOf({ path: "src/a.ts" }) });
  return Effect.gen(function* () {
    if (seed !== null) yield* seedCheckpointThread(seed);
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const range = { threadId, fromTurnCount: from, toTurnCount: to };
    const diffError = yield* query.getTurnDiff(range).pipe(Effect.flip);
    const contentsError = yield* query
      .getTurnDiffFileContents({ ...range, path: "src/a.ts" })
      .pipe(Effect.flip);

    assert.notInstanceOf(contentsError, CheckpointFileContentsUnavailableError);
    assert.strictEqual(contentsError._tag, diffError._tag);
    assert.strictEqual(
      contentsError.message.replaceAll("getTurnDiffFileContents", "getTurnDiff"),
      diffError.message,
    );
    if ("operation" in contentsError) {
      assert.strictEqual(contentsError.operation, "CheckpointDiffQuery.getTurnDiffFileContents");
    }
    assert.lengthOf(fixture.diffCheckpoints.mock.calls, 0);
    assert.lengthOf(fixture.readCheckpointFile.mock.calls, 0);
  }).pipe(Effect.provide(fixture.layer));
});

it.effect.each([
  { name: "listing the range", failing: "diffCheckpoints" },
  { name: "reading a side", failing: "readCheckpointFile" },
])("passes a store failure while $name through as that failure", ({ failing }) => {
  const failure = new VcsProcessExitError({
    operation: "test",
    command: "git",
    cwd: "/repo",
    exitCode: 128,
    detail: "boom",
  });
  const fixture = fileContentsFixture({
    numstat: numstatOf({ path: "src/a.ts" }),
    ...(failing === "diffCheckpoints"
      ? { diffCheckpoints: () => Effect.fail(failure) }
      : { readCheckpointFile: () => Effect.fail(failure) }),
  });
  return Effect.gen(function* () {
    yield* seedCheckpointThread(defaultSeed());
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiffFileContents(fileContentsRequest("src/a.ts"))
      .pipe(Effect.flip);
    assert.strictEqual(error, failure);
  }).pipe(Effect.provide(fixture.layer));
});

it.effect.each(TurnDiffFileContentsUnavailableReason.literals)(
  "keeps the reason and message of a %s refusal over the wire",
  (reason) => {
    const refusal = new CheckpointFileContentsUnavailableError({
      threadId,
      path: "src/a.ts",
      reason,
    });
    const mapped = CheckpointDiffQuery.turnDiffFileContentsRpcError(refusal);
    assert.instanceOf(mapped, OrchestrationGetTurnDiffFileContentsError);
    assert.deepEqual(
      { reason: mapped.reason, message: mapped.message, cause: mapped.cause },
      { reason, message: refusal.message, cause: undefined },
    );
    return Effect.void;
  },
);

it.effect.each([
  new CheckpointThreadNotFoundError({
    operation: "CheckpointDiffQuery.getTurnDiffFileContents",
    threadId,
  }),
  new VcsProcessExitError({
    operation: "test",
    command: "git",
    cwd: "/secret/worktree",
    exitCode: 128,
    detail: "fatal: bad object",
  }),
])("reports $_tag as unavailable without its message", (failure) => {
  const mapped = CheckpointDiffQuery.turnDiffFileContentsRpcError(failure);
  assert.instanceOf(mapped, OrchestrationGetTurnDiffFileContentsError);
  assert.deepEqual(
    { reason: mapped.reason, message: mapped.message, cause: mapped.cause },
    { reason: "unavailable", message: "Failed to load turn diff file contents", cause: failure },
  );
  return Effect.void;
});

it.effect("reads whole files of a real turn range from its checkpoints", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const store = yield* CheckpointStore.CheckpointStore;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-contents-" });
    const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      process.run({
        operation: "CheckpointDiffQuery.test.git",
        command: "git",
        cwd,
        args,
        ...(env === undefined ? {} : { env }),
      });
    const write = (file: string, contents: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
        yield* fs.writeFileString(path.join(cwd, file), contents);
      });
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* write("README.md", "initial\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);

    const runId = RunId.make("run:contents-runtime");
    const scopeId = CheckpointScopeId.make("scope:contents-runtime");
    const fromCheckpointRef = yield* checkpointRefForScopeOrdinal({
      scopeId,
      ordinalWithinScope: 0,
    });
    const toCheckpointRef = CheckpointRef.make("refs/t3/test/contents-after");
    const renameBody = Array.from({ length: 8 }, (_, index) => `kept line ${index}\n`).join("");
    yield* write("changed.txt", "one\ntwo\nthree\n");
    yield* write("deleted.txt", "gone\n");
    yield* write("unchanged.txt", "same\n");
    yield* write("whitespace.txt", "a b\n");
    yield* write("old name.txt", `${renameBody}before\n`);
    yield* write("binary.bin", "\0before");
    yield* write("big.txt", "small\n");
    // Two near-twins renamed apart: a path-limited diff would pair them the other way.
    const twinBody = Array.from({ length: 12 }, (_, index) => `twin line ${index}\n`).join("");
    yield* write("twin a.txt", `${twinBody}a\n`);
    yield* write("twin c.txt", `${twinBody}c\n`);
    yield* store.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });

    // The old commit models a file a pull brought in after the baseline was captured.
    yield* write("upstream.ts", "imported\n");
    yield* git(["add", "upstream.ts"]);
    yield* git(["commit", "-m", "imported"], {
      ...globalThis.process.env,
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    });
    yield* write("changed.txt", "one\n2 é\nthree\n");
    yield* fs.remove(path.join(cwd, "deleted.txt"));
    yield* write("whitespace.txt", "a  b\n");
    yield* write("added.txt", "added\n");
    yield* fs.remove(path.join(cwd, "old name.txt"));
    yield* write("moved/new name.txt", `${renameBody}after\n`);
    yield* write("binary.bin", "\0after");
    yield* write("big.txt", "y".repeat(1_048_577));
    yield* fs.rename(path.join(cwd, "twin a.txt"), path.join(cwd, "twin b.txt"));
    yield* fs.rename(path.join(cwd, "twin c.txt"), path.join(cwd, "twin d.txt"));
    yield* store.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });
    // The checkpoint's text must come back, not the file as it is now.
    yield* write("changed.txt", "WORKING TREE\n");
    yield* write("unchanged.txt", "WORKING TREE\n");
    yield* fs.remove(path.join(cwd, "added.txt"));

    yield* seedCheckpointThread({
      runs: [makeRun(threadId, runId, NOW, { ordinal: 1, status: "completed" })],
      scopes: [makeCheckpointScope(threadId, scopeId, NOW, { runId, cwd })],
      checkpoints: [
        makeCheckpoint(threadId, scopeId, 1, NOW, {
          runId,
          appRunOrdinal: 1,
          ref: toCheckpointRef,
        }),
      ],
    });
    const query = yield* CheckpointDiffQuery.make;
    const read = (file: string, previousPath?: string) =>
      query.getTurnDiffFileContents({
        threadId,
        fromTurnCount: 0,
        toTurnCount: 1,
        path: file,
        ...(previousPath === undefined ? {} : { previousPath }),
      });

    assert.deepEqual(yield* read("changed.txt"), {
      oldContents: "one\ntwo\nthree\n",
      newContents: "one\n2 é\nthree\n",
    });
    assert.deepEqual(yield* read("added.txt"), { oldContents: "", newContents: "added\n" });
    assert.deepEqual(yield* read("deleted.txt"), { oldContents: "gone\n", newContents: "" });
    assert.deepEqual(yield* read("whitespace.txt"), {
      oldContents: "a b\n",
      newContents: "a  b\n",
    });
    assert.deepEqual(yield* read("twin d.txt", "twin c.txt"), {
      oldContents: `${twinBody}c\n`,
      newContents: `${twinBody}c\n`,
    });
    assert.deepEqual(yield* read("moved/new name.txt", "old name.txt"), {
      oldContents: `${renameBody}before\n`,
      newContents: `${renameBody}after\n`,
    });

    const refusals = {
      unchanged: yield* read("unchanged.txt").pipe(Effect.flip),
      neverExisted: yield* read("nothing.txt").pipe(Effect.flip),
      imported: yield* read("upstream.ts").pipe(Effect.flip),
      wrongSource: yield* read("moved/new name.txt", "changed.txt").pipe(Effect.flip),
      missingSource: yield* read("moved/new name.txt", "nothing.txt").pipe(Effect.flip),
      notRenamed: yield* read("changed.txt", "old name.txt").pipe(Effect.flip),
      otherTwin: yield* read("twin b.txt", "twin c.txt").pipe(Effect.flip),
      renameSourceAlone: yield* read("twin c.txt").pipe(Effect.flip),
      binary: yield* read("binary.bin").pipe(Effect.flip),
      big: yield* read("big.txt").pipe(Effect.flip),
    };
    assert.deepEqual(
      Object.entries(refusals).map(([name, error]) => {
        assert.instanceOf(error, CheckpointFileContentsUnavailableError);
        return [name, error.reason];
      }),
      [
        ["unchanged", "not_in_diff"],
        ["neverExisted", "not_in_diff"],
        ["imported", "not_in_diff"],
        ["wrongSource", "not_in_diff"],
        ["missingSource", "not_in_diff"],
        ["notRenamed", "not_in_diff"],
        ["otherTwin", "not_in_diff"],
        ["renameSourceAlone", "not_in_diff"],
        ["binary", "binary"],
        ["big", "too_large"],
      ],
    );
  }).pipe(Effect.provide(realGitLayer())),
);

it.effect("adds a patch for each tracked repository that changed in the range", () => {
  const seed = defaultSeed();
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const repository = (
    name: string,
    cwd: string,
    entries: ReadonlyArray<readonly [ordinal: number, runId: RunId | null]>,
  ) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    return {
      scope: makeCheckpointScope(threadId, id, NOW, {
        runId: firstRunId,
        kind: "manual",
        advancesAppRunCount: false,
        cwd,
        label: name,
        repositoryPath: cwd,
      }),
      checkpoints: entries.map(([ordinalWithinScope, runId]) =>
        makeCheckpoint(threadId, id, ordinalWithinScope, NOW, {
          runId,
          ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
        }),
      ),
    };
  };
  const sibling = repository("shared", "/work/shared", [
    [1, null],
    [2, secondRunId],
  ]);
  // Changed in turns 1 and 3; ordinal 2 is turn 3's baseline and must not extend earlier ranges.
  const earlier = repository("earlier", "/work/earlier", [
    [0, null],
    [1, firstRunId],
    [2, null],
    [3, thirdRunId],
  ]);
  // Nothing before the range's end, so there is no patch to make.
  const nested = repository("ui", "/work/app/packages/ui", [[2, secondRunId]]);
  // Became a repository after the range, so the thread's own patch still covers its folder.
  const later = repository("later", "/work/app/packages/later", [
    [2, null],
    [3, thirdRunId],
  ]);
  const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
  const layer = queryLayer({
    diffCheckpoints: (input) =>
      Effect.sync(() => {
        calls.push(input);
        return input.format === "numstat"
          ? "1\t0\tfile.ts\0"
          : `patch of ${input.cwd} (${input.fromCheckpointRef}..${input.toCheckpointRef})`;
      }),
  });

  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      runs: [...seed.runs, makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" })],
      scopes: [
        ...seed.scopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        sibling.scope,
        earlier.scope,
        nested.scope,
        later.scope,
      ],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
        ...sibling.checkpoints,
        ...earlier.checkpoints,
        ...nested.checkpoints,
        ...later.checkpoints,
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });
    assert.deepEqual(result.repositories, [
      {
        name: "earlier",
        repositoryPath: "/work/earlier",
        relativePath: "../earlier",
        diff: "patch of /work/earlier (refs/t3/test/earlier/0..refs/t3/test/earlier/1)",
      },
      {
        name: "shared",
        repositoryPath: "/work/shared",
        relativePath: "../shared",
        diff: "patch of /work/shared (refs/t3/test/shared/1..refs/t3/test/shared/2)",
      },
    ]);
    // The thread's own patch leaves the folder of the repository inside it alone.
    const threadBaseline = yield* checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    assert.strictEqual(result.diff, `patch of /work/app (${threadBaseline}..${secondRef})`);
    assert.deepEqual(calls.find((input) => input.cwd === "/work/app")?.excludePaths, [
      "packages/ui",
    ]);
    const turnTwo = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    assert.deepEqual(
      turnTwo.repositories?.map((entry) => entry.name),
      ["shared"],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("answers a turn in a folder that is not a repository with an empty patch", () => {
  const seed = defaultSeed();
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      checkpoints: seed.checkpoints.map((checkpoint) => ({
        ...checkpoint,
        status: "missing" as const,
      })),
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.strictEqual(result.diff, "");
    assert.isUndefined(result.repositories);
  }).pipe(Effect.provide(queryLayer({})));
});

it.effect("resolves the thread baseline after a second root run replaces scope ownership", () => {
  const ownerThreadId = ThreadId.make("thread:audit-root-scope");
  const run1 = RunId.make("run:audit-root-scope:1");
  const run2 = RunId.make("run:audit-root-scope:2");
  const node1 = NodeId.make("node:audit-root-scope:1");
  const node2 = NodeId.make("node:audit-root-scope:2");
  const providerThreadId = ProviderThreadId.make("provider-thread:audit-root-scope");
  const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];

  return Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const scopeId = yield* ids.allocate.checkpointScope({ threadId: ownerThreadId, name: "root" });
    const refs = [
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 2 }),
    ];
    const cp0 = CheckpointId.make("checkpoint:audit-root-scope:0");
    const cp1 = CheckpointId.make("checkpoint:audit-root-scope:1");
    const cp2 = CheckpointId.make("checkpoint:audit-root-scope:2");

    yield* seedCheckpointThread({
      threadId: ownerThreadId,
      runs: [
        makeRun(ownerThreadId, run1, NOW, {
          ordinal: 1,
          providerThreadId,
          rootNodeId: node1,
          checkpointId: cp1,
        }),
        makeRun(ownerThreadId, run2, NOW, {
          ordinal: 2,
          providerThreadId,
          rootNodeId: node2,
          checkpointId: cp2,
        }),
      ],
      scopes: [
        makeCheckpointScope(ownerThreadId, scopeId, NOW, {
          runId: run1,
          nodeId: node1,
          providerThreadId,
          cwd: "/repo",
        }),
        makeCheckpointScope(ownerThreadId, scopeId, NOW, {
          runId: run2,
          nodeId: node2,
          providerThreadId,
          cwd: "/prepared-repo",
        }),
      ],
      checkpoints: [
        makeCheckpoint(ownerThreadId, scopeId, 0, NOW, { id: cp0, nodeId: node1, ref: refs[0]! }),
        makeCheckpoint(ownerThreadId, scopeId, 1, NOW, {
          id: cp1,
          runId: run1,
          nodeId: node1,
          parentCheckpointId: cp0,
          appRunOrdinal: 1,
          ref: refs[1]!,
        }),
        makeCheckpoint(ownerThreadId, scopeId, 2, NOW, {
          id: cp2,
          runId: run2,
          nodeId: node2,
          parentCheckpointId: cp1,
          appRunOrdinal: 2,
          ref: refs[2]!,
        }),
      ],
    });

    const context = yield* projections.getCheckpointContext(ownerThreadId);
    assert.deepEqual(
      context.checkpoints.map((checkpoint) => checkpoint.appRunOrdinal),
      [null, 1, 2],
    );
    assert.equal(context.checkpointScopes.length, 1);
    assert.equal(context.checkpointScopes[0]?.runId, run2);

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId: ownerThreadId, toTurnCount: 2 });
    assert.equal(result.diff, "two-run diff");
    assert.deepEqual(
      calls.map((input) => ({
        cwd: input.cwd,
        from: input.fromCheckpointRef,
        to: input.toCheckpointRef,
      })),
      [{ cwd: "/prepared-repo", from: refs[0], to: refs[2] }],
    );
  }).pipe(
    Effect.provide(
      queryLayer({
        diffCheckpoints: (input) =>
          Effect.sync(() => {
            calls.push(input);
            return "two-run diff";
          }),
      }),
    ),
  );
});
