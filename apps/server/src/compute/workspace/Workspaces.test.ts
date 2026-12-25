// oxlint-disable effecttsgo/node-builtin-import -- These cases need real Git repositories, modes and links.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ComputeAdapterId,
  ComputeGrantId,
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ComputeCommitProblem,
  type ComputeSkillSource,
  type ComputeSnapshotManifest,
  type ComputeWorkerRequest,
  type ServerProvider,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Tar from "tar";

import * as AppKeys from "../../appKeys/AppKeys.ts";
import { extractedTextPath } from "../../attachmentPaths.ts";
import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";
import * as ComputeStore from "../ComputeStore.ts";
import { digest, failure, fingerprint, newReceipt, operationId } from "../Core.ts";
import { deployHost } from "../DeployHost.ts";
import { rawTarget } from "../Policy.ts";
import { ownMachine, rawHost } from "../RawHost.ts";
import { hideSavedValues } from "../SavedValues.ts";
import { files } from "../worker/Files.ts";
import { CopyMoved } from "../WorkspaceAccess.ts";
import { openBlobs } from "./Blobs.ts";
import { fullPacks } from "./Import.ts";
import { problemText } from "./Commits.ts";
import { allLeftOut, KeptCut, KeptPatience } from "./Kept.ts";
import { baseBytes, manifestBytes, packsOf, readBase } from "./Manifest.ts";
import { projectToolsText } from "./ProjectTools.ts";
import { removeUnused } from "./Retention.ts";
import { forgetRetiredValues } from "./RetiredValues.ts";
import { runLogName, runLogs } from "./RunLogs.ts";
import { ComputeWorkspaces, layer as layerWorkspaces } from "./Workspaces.ts";
import {
  bindingOf,
  exists,
  git,
  repository,
  runOf,
  sandboxBinding,
  scratch,
  status,
  text,
  worker,
  write,
} from "./Workspaces.testkit.ts";

const threadId = ThreadId.make("thread-a");
const again = ThreadId.make("thread-again");
const target = { targetId: ComputeTargetId.make("target"), generation: 1 };
const remote = "https://example.test/approved/skills.git";
type Command = Parameters<ComputeWorkspaceAccess["request"]>[0];

/** A sandbox as the controller reaches it: only through `request`. */
function sandbox(
  dir: string,
  name: string,
  options: {
    root?: string;
    skills?: ComputeSkillSource;
    /** Another thread's, in the sandbox with this state folder. */
    joined?: { threadId: ThreadId; stateDir: string };
  } = {},
) {
  const { root = NodePath.join(dir, "guest"), skills = null, joined } = options;
  const { threadId: user, stateDir } = joined ?? { threadId, stateDir: NodePath.join(dir, name) };
  const guest = worker(stateDir, [root], user, name);
  const state = {
    sent: new Array<Command>(),
    fail: (_command: Command): boolean => false,
    /** What an older linked server on the way doesn't know. */
    unknown: new Set<Command["kind"]>(),
    /** From before a piece told the size of the whole. */
    old: false,
    fetching: 0,
    mostFetching: 0,
  };
  const access: ComputeWorkspaceAccess = {
    threadId: user,
    workspaceId: ComputeWorkspaceId.make(name),
    target,
    roots: [root],
    policyRevision: 1,
    skills,
    request: (command) => {
      state.sent.push(command);
      if (state.fail(command)) return Effect.fail(failure("unavailable", "channel"));
      if (state.unknown.has(command.kind)) return Effect.fail(failure("unavailable", "protocol"));
      if (command.kind === "fetchBlob") {
        state.mostFetching = Math.max(state.mostFetching, ++state.fetching);
        return guest.send(command).pipe(
          Effect.map((result) => {
            if (result.kind !== "blob" || !state.old) return result;
            const { total: _, ...piece } = result;
            return piece;
          }),
          Effect.ensuring(Effect.sync(() => state.fetching--)),
        );
      }
      if (command.kind !== "dispatch") return guest.send(command);
      const { operation } = command;
      return operation.kind === "skill"
        ? guest.readSkill(operation)
        : files([root], operation, { jobRights: true });
    },
  };
  return { access, root, state, stateDir };
}

const bytesSent = ({ sent }: { readonly sent: readonly Command[] }) =>
  sent.reduce((sum, one) => sum + (one.kind === "stageBlob" ? one.base64.length : 0), 0);

const codexProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-03-24T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

/** Git never answers in a folder named `unread`. */
const layerRepositories = Layer.effect(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  Effect.map(RepositoryIdentityResolver.RepositoryIdentityResolver, ({ resolve }) => ({
    resolve: (cwd: string) =>
      cwd.endsWith("/unread")
        ? Effect.fail(new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({ cwd }))
        : resolve(cwd),
  })),
).pipe(Layer.provide(RepositoryIdentityResolver.layer));

/** Main: real stores and content folder. */
const layerMain = (dir: string, skills: ReadonlyArray<ServerProviderSkill> = []) =>
  layerWorkspaces.pipe(
    Layer.provide(
      Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.succeed([codexProvider]),
          refreshWorkspaceSnapshot: ({ cwd }) => {
            const { checkedAt, slashCommands } = codexProvider;
            const scanned = { cwd, checkedAt, slashCommands, skills };
            return Effect.succeed([{ ...codexProvider, workspaceSnapshots: [scanned] }]);
          },
        })),
      ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        ComputeStore.layer,
        ProjectionStore.layer,
        ProjectStore.layer,
        layerRepositories,
        GitVcsDriver.layer,
        ServerSettingsService.layerTest(),
        AppKeys.layerNone,
        T3ProjectFileLoader.layer,
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(dir, NodePath.join(dir, "main"))),
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

const addProject = Effect.fn(function* (id: string, workspaceRoot: string) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectId = ProjectId.make(id);
  const at = "2026-03-24T00:00:00.000Z";
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make(`event-${id}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: id,
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
});

const addThread = Effect.fn(function* (
  project: string,
  id = threadId,
  projectId = "project",
  worktreePath: string | null = null,
  subagentOf: ThreadId | null = null,
) {
  yield* addProject(projectId, project);
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const providerInstanceId = ProviderInstanceId.make("codex");
  yield* store.apply({
    id: EventId.make(`event-${id}`),
    type: "thread.created",
    threadId: id,
    occurredAt: now,
    payload: {
      id,
      createdBy: "user",
      creationSource: "web",
      projectId: ProjectId.make(projectId),
      title: "Thread",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: subagentOf,
        relationshipToParent: subagentOf && "subagent",
        rootThreadId: subagentOf ?? id,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  return { store, now };
});

const snapshotOf = (result: object) => {
  if (!("digest" in result) || "paths" in result) throw new Error("Expected a snapshot");
  return result as ComputeSnapshotManifest;
};

describe("ComputeWorkspaces", () => {
  it.effect("replaces a lost worker from main's own verified copy", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const first = sandbox(dir, "work-a");
      repository(first.root);
      write(first.root, "large.bin", Buffer.alloc(2_000_000, 5));
      write(first.root, ".env.example", "TOKEN=\n");
      NodeFS.rmSync(NodePath.join(first.root, "gone.txt"));
      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const store = yield* ComputeStore.ComputeStore;
        yield* store.workspaces.insert(yield* workspaces.prepare(first.access, { kind: "worker" }));

        // Main never fills an exception in itself.
        const asked = yield* workspaces.capture(first.access, {});
        if (!("paths" in asked)) throw new Error("Expected an approval request");
        assert.deepStrictEqual(
          asked.paths.map(({ path }) => path),
          [".env.example"],
        );
        const snapshot = snapshotOf(yield* workspaces.capture(first.access, { exceptions: asked }));
        assert.deepStrictEqual(
          snapshot.withheld.map(({ path }) => path),
          [".env"],
        );
        assert.isAtLeast(first.state.mostFetching, 8);
        const before = status(first.root);

        // Who commits is not part of what was captured.
        git(first.root, "config", "user.name", "Someone Else");
        const same = yield* workspaces.capture(first.access, { exceptions: asked });
        assert.strictEqual(snapshotOf(same).digest, snapshot.digest);

        // Main keeps what the binding names. Newer content may belong to a move under way.
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const blobs = yield* Effect.promise(() =>
          openBlobs(NodePath.join(stateDir, "compute", "blobs")),
        );
        write(first.root, "later.md", "superseded\n".repeat(50_000));
        first.state.old = true;
        const newer = yield* workspaces.capture(first.access, { exceptions: asked });
        const later = { ...snapshotOf(newer), revision: snapshot.revision + 1 };
        NodeFS.rmSync(NodePath.join(first.root, "later.md"));
        const unnamed = { ...later, digest: "f".repeat(64), revision: later.revision + 1 };
        for (const row of [snapshot, later, unnamed])
          assert.isTrue(yield* store.snapshots.insert(row));
        const run = runOf(threadId, { snapshotDigest: later.digest });
        yield* store.runs.insert(run);
        yield* store.bindings.insert({
          threadId,
          revision: 1,
          binding: bindingOf(threadId, { snapshotDigest: snapshot.digest }),
        });
        const logs = runLogs(stateDir);
        const log = NodePath.join(logs, runLogName(run.attemptId));
        write(logs, "unknown.jsonl", "{}\n");
        write(logs, NodePath.basename(log), "{}\n");
        const clean = (beforeMs: number) =>
          removeUnused(store, blobs, logs, beforeMs).pipe(Effect.provide(NodeServices.layer));
        yield* clean(0);
        assert.isNotNull(yield* Effect.promise(() => blobs.size(later.digest)));
        yield* clean(Infinity);
        assert.isNotNull(yield* Effect.promise(() => blobs.size(later.digest)));
        assert.deepStrictEqual(NodeFS.readdirSync(logs), [NodePath.basename(log)]);
        assert.isNull(yield* store.snapshots.get(unnamed.digest));
        // An ended run's files stay for two weeks and go first when there is no room, its log last.
        const day = 24 * 60 * 60_000;
        const endedAtMs = 1e13;
        yield* store.runs.replace({ ...run, endedAtMs, outcome: "succeeded" }, 1);
        yield* clean(endedAtMs + 13 * day);
        assert.isAbove((yield* workspaces.keptBytes(later)) ?? 0, 0);
        assert.strictEqual((yield* workspaces.runFile(run, "log"))?.sizeBytes, 3);
        const opened = NodePath.basename(yield* workspaces.attachRunFile(first.access, run, "log"));
        assert.strictEqual(text(first.stateDir, `attachments/${opened}`), "{}\n");
        NodeFS.truncateSync(log, 5 * 1024 ** 3);
        yield* clean(endedAtMs + 13 * day);
        assert.isNull(yield* workspaces.keptBytes(later));
        assert.isTrue(NodeFS.existsSync(log));
        NodeFS.truncateSync(log, 3);
        yield* clean(endedAtMs + 400 * day);
        assert.strictEqual((yield* workspaces.runFile(run, "log"))?.sizeBytes, 3);
        NodeFS.truncateSync(log, 5 * 1024 ** 3 + 1);
        yield* clean(endedAtMs + 400 * day);
        assert.isNull(yield* workspaces.runFile(run, "log"));
        // The list of what it started from stays.
        assert.deepStrictEqual((yield* store.snapshots.get(later.digest))?.value, later);
        assert.isNotNull(yield* Effect.promise(() => blobs.size(snapshot.digest)));

        // The worker and everything it kept are gone.
        NodeFS.rmSync(first.stateDir, { recursive: true });
        NodeFS.renameSync(first.root, `${first.root}-lost`);
        const project = NodePath.join(dir, "project");
        git(dir, "init", "-q", project);
        git(project, "config", "user.name", "Ada Example");
        git(project, "config", "user.email", "ada@example.test");
        git(project, "config", "user.signingKey", "stays-home");
        git(project, "config", "credential.helper", "stays-home");
        git(project, "remote", "add", "origin", "https://example.test/stays-home.git");
        yield* addThread(project);
        const second = sandbox(dir, "work-b");
        let staged = 0;
        second.state.fail = ({ kind }) => kind === "stageBlob" && ++staged > 3;
        assert.strictEqual(
          (yield* Effect.flip(workspaces.restore(second.access, snapshot))).code,
          "unavailable",
        );
        assert.isFalse(NodeFS.existsSync(second.root));

        second.state.fail = () => false;
        const huge = snapshot.entries.map((entry) =>
          entry.value.kind === "file"
            ? { ...entry, value: { ...entry.value, sizeBytes: 2 ** 40 } }
            : entry,
        );
        const refused = workspaces.restore(second.access, { ...snapshot, entries: huge });
        assert.strictEqual((yield* Effect.flip(refused)).reason, "quota");
        const restored = yield* workspaces.restore(second.access, snapshot);
        assert.strictEqual(restored.snapshotDigest, snapshot.digest);
        assert.strictEqual(status(second.root), before);
        const config = text(second.root, ".git/config");
        assert.include(config, "name = Ada Example\n\temail = ada@example.test\n");
        assert.notInclude(config, "stays-home");
        assert.isFalse(exists(second.root, "gone.txt"));
        assert.strictEqual(text(second.root, ".env.example"), "TOKEN=\n");

        // Once other files took the folder's place, they never pass for the first ones.
        yield* store.workspaces.insert(restored);
        const joined = { threadId, stateDir: second.stateDir };
        const next = sandbox(dir, "work-d", { root: second.root, joined });
        const left = workspaces.capture(second.access, { exceptions: asked, unreplaced: true });
        snapshotOf(yield* left);
        yield* workspaces.restore(next.access, snapshot);
        assert.strictEqual((yield* Effect.flip(left)).reason, "roots");

        // A copy main cannot verify is never sent.
        const large = snapshot.entries.find(({ path }) => path === "large.bin")?.value;
        if (large?.kind !== "file") throw new Error("Expected the large file");
        const kept = NodeFS.readdirSync(NodePath.join(stateDir, "compute", "blobs"), {
          recursive: true,
          encoding: "utf8",
        }).find((name) => NodePath.basename(name) === large.digest);
        if (!kept) throw new Error("Expected the stored file");
        const stored = NodePath.join(stateDir, "compute", "blobs", kept);
        NodeFS.chmodSync(stored, 0o600);
        NodeFS.writeFileSync(stored, Buffer.alloc(2_000_000, 6));
        const third = sandbox(dir, "work-c", { root: NodePath.join(dir, "third") });
        yield* Effect.flip(workspaces.restore(third.access, snapshot));
        assert.isFalse(NodeFS.existsSync(third.root));
        assert.isFalse(
          third.state.sent.some((c) => c.kind === "stageBlob" && c.digest === large.digest),
        );
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps two projects apart in one sandbox, and one goes on in a new one", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const joined = ThreadId.make("thread-b");
      const [mine, theirs] = ["project-a", "project-b"].map((name) => {
        const project = NodePath.join(dir, name);
        repository(project);
        write(project, "about.md", `${name}\n`);
        return { project, commit: commitAll(project, name) };
      });
      if (!mine || !theirs) return assert.fail("two projects");
      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const store = yield* ComputeStore.ComputeStore;
        yield* addThread(mine.project);
        yield* addThread(theirs.project, joined, "project-b");
        const start = Effect.fnUntraced(function* ({ access }: ReturnType<typeof sandbox>) {
          const source = { kind: "revision", commit: "HEAD" } as const;
          yield* store.workspaces.insert(yield* workspaces.prepare(access, source));
        });
        const save = ({ access }: ReturnType<typeof sandbox>) =>
          workspaces.capture(access, {}).pipe(Effect.map(snapshotOf));
        const summary = ({ bases, entries }: ComputeSnapshotManifest) => ({
          bases: bases.map(({ root, commit }) => ({ root, commit })),
          paths: entries.map(({ path }) => path),
        });

        const first = sandbox(dir, "work-a");
        yield* start(first);
        write(first.root, "one.md", "one\n");
        const before = everything(first.root);
        const second = sandbox(dir, "work-b", {
          root: `${first.root}-b`,
          joined: { threadId: joined, stateDir: first.stateDir },
        });
        yield* start(second);
        assert.strictEqual(everything(first.root), before);
        assert.strictEqual(text(second.root, "about.md"), "project-b\n");
        write(second.root, "two.md", "two\n");
        NodeFS.rmSync(NodePath.join(second.root, "same.txt"));
        const saved = yield* save(second);
        assert.deepEqual(summary(yield* save(first)), {
          bases: [{ root: first.root, commit: mine.commit }],
          paths: ["one.md"],
        });
        const paths = ["same.txt", "two.md"];
        assert.deepEqual(summary(saved), {
          bases: [{ root: second.root, commit: theirs.commit }],
          paths,
        });

        const next = sandbox(dir, "work-c", {
          root: NodePath.join(dir, "next"),
          joined: { threadId: joined, stateDir: NodePath.join(dir, "state-next") },
        });
        yield* store.workspaces.insert(yield* workspaces.restore(next.access, saved));
        assert.strictEqual(status(next.root), status(second.root));
        assert.deepEqual(summary(yield* save(next)), {
          bases: [{ root: next.root, commit: theirs.commit }],
          paths,
        });
        assert.strictEqual(everything(first.root), before);
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );

  it.effect("imports a revision without touching the project's checkout", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const project = NodePath.join(dir, "project");
      repository(project);
      const commit = git(project, "rev-parse", "HEAD").trim();
      write(project, "run.sh", "echo host only\n");
      write(project, "loose.md", "host only\n");
      const before = status(project);

      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        yield* addThread(project);
        const revision = sandbox(dir, "work-a", { root: NodePath.join(dir, "from-revision") });
        const chosen = { kind: "revision", commit: "HEAD", branch: "topic/chosen" } as const;
        const invalid = yield* workspaces
          .prepare(revision.access, { ...chosen, branch: "a..b" })
          .pipe(Effect.flip);
        assert.strictEqual(invalid.code, "denied");
        const { startCommit, startBranch } = yield* workspaces.prepare(revision.access, chosen);
        assert.deepEqual([startCommit, startBranch], [commit, chosen.branch]);
        assert.strictEqual(git(revision.root, "rev-parse", "HEAD").trim(), commit);
        assert.strictEqual(git(revision.root, "branch", "--show-current").trim(), chosen.branch);
        assert.strictEqual(text(revision.root, "run.sh"), "echo hi\n");
        assert.isFalse(exists(revision.root, "loose.md"));
        assert.isFalse(exists(revision.root, ".env"));
      }).pipe(Effect.provide(layerMain(dir)));
      assert.strictEqual(status(project), before);
      assert.strictEqual(text(project, "run.sh"), "echo host only\n");
    }).pipe(Effect.scoped),
  );
});

/** Too random to compress, so it makes a pack large. */
const noise = (seed: number) => {
  let last = seed;
  return Buffer.from(Array.from({ length: 400_000 }, () => (last = (last * 48_271) % 2147483647)));
};

/** A project on main, and a sandbox started from its `HEAD`. */
const startedFrom = Effect.fn(function* (
  dir: string,
  bulk?: Uint8Array,
  add?: (project: string) => void,
) {
  const project = NodePath.join(dir, "project");
  repository(project);
  if (bulk) write(project, "bulk.bin", bulk);
  add?.(project);
  write(project, ".aws/settings", "committed long ago\n");
  write(project, "big.bin", `${lfsPointer}oid sha256:${"1".repeat(64)}\nsize 1\n`);
  git(project, "add", "-Af", ".");
  git(project, "commit", "-qm", "third");
  yield* addThread(project);
  const workspaces = yield* ComputeWorkspaces;
  const store = yield* ComputeStore.ComputeStore;
  const { access, root, state, stateDir } = sandbox(dir, "work-a");
  const workspace = yield* workspaces.prepare(access, { kind: "revision", commit: "HEAD" });
  yield* store.workspaces.insert(workspace);
  const start = git(project, "rev-parse", "HEAD").trim();
  assert.strictEqual(workspace.startCommit, start);
  const bring = (apply = true, expectedHead?: string, branch?: string) =>
    workspaces.commits(access, {
      threadId,
      bindingRevision: 1,
      own: "t3/thread",
      apply,
      ...(expectedHead ? { expectedHead } : {}),
      ...(branch ? { branch } : {}),
    });
  return { access, project, root, start, state, stateDir, bring, workspace };
});
const lfsPointer = "version https://git-lfs.github.com/spec/v1\n";
const commitAll = (root: string, message: string) => {
  git(root, "add", "-Af", ".");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD").trim();
};
/** Commits a tree whose objects need not exist here, as no normal Git command would. */
const commitTree = (root: string, tree: string) => {
  const commit = git(root, "commit-tree", tree, "-p", "HEAD", "-m", "forged").trim();
  git(root, "update-ref", "HEAD", commit);
  return commit;
};
const stage = (root: string, mode: string, object: string, path: string) => {
  git(root, "update-index", "--add", "--cacheinfo", `${mode},${object},${path}`);
  return commitTree(root, git(root, "write-tree", "--missing-ok").trim());
};
it.effect("never waits long for the kept folder, and brings it back only to its own thread", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const workspaces = yield* ComputeWorkspaces;
      const store = yield* ComputeStore.ComputeStore;
      const project = NodePath.join(dir, "project");
      repository(project);
      yield* addThread(project);
      const settings = yield* ServerSettingsService;
      const token = "npm_0123456789abcdef";
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [ProjectId.make("project")]: {
            savedValues: { NPM_TOKEN: { enabled: true, value: token } },
          },
        },
      });
      const homeIn = (at: string) => {
        const root = NodePath.join(dir, at, "t3-0123abcd", "project");
        return { root, keep: NodePath.join(dir, at, "t3-0123abcd", "keep") };
      };
      const source = { kind: "revision", commit: "HEAD" } as const;
      const { root, keep } = homeIn("first");
      const first = sandbox(dir, "work-a", { root });
      yield* store.workspaces.insert(yield* workspaces.prepare(first.access, source));
      assert.deepEqual(NodeFS.readdirSync(keep), []);
      const save = Effect.fn(function* (access = first.access) {
        const saved = snapshotOf(yield* workspaces.capture(access, { leaveOut: "unapproved" }));
        yield* store.snapshots.insert(saved);
        const { value, version } = (yield* store.workspaces.get(access.workspaceId))!;
        const { revision, digest: snapshotDigest } = saved;
        yield* store.workspaces.replace({ ...value, revision, snapshotDigest }, version);
        return saved;
      });
      const pathsOf = ({ kept }: ComputeSnapshotManifest) => kept?.entries.map(({ path }) => path);
      assert.isUndefined((yield* save()).kept);

      write(keep, "plan.md", "the plan\n");
      write(keep, "npmrc.txt", `token=${token}\n`);
      const saved = yield* save();
      assert.deepEqual(pathsOf(saved), ["plan.md"]);
      assert.deepEqual(saved.kept?.leftOut?.files, [
        { root: 0, path: "npmrc.txt", reason: "name", savedValue: "NPM_TOKEN" },
      ]);
      NodeFS.rmSync(NodePath.join(keep, "npmrc.txt"));

      // One file never arrives. The project is saved, with the folder as it was before.
      write(keep, "slow.bin", "slow");
      write(root, "work.md", "work\n");
      let asked = yield* Deferred.make<void>();
      const { request } = first.access;
      const slow = {
        ...first.access,
        request: (command: Command) =>
          command.kind === "fetchBlob" && command.digest === digest("slow")
            ? Effect.andThen(Deferred.succeed(asked, undefined), Effect.never)
            : request(command),
      };
      const saving = yield* save(slow).pipe(Effect.forkScoped);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("30 seconds");
      const late = yield* Fiber.join(saving);
      assert.include(
        late.entries.map(({ path }) => path),
        "work.md",
      );
      assert.deepEqual([late.kept?.older, pathsOf(late)], ["late", ["plan.md"]]);
      assert.deepEqual(allLeftOut(late), {
        count: 1,
        files: [{ root: 0, path: "../keep/slow.bin", reason: "link", kept: "late", sizeBytes: 4 }],
      });
      // Once somebody else needs the workspace, it waits no longer. The files that came count.
      write(keep, "small.txt", "new");
      asked = yield* Deferred.make<void>();
      const early = yield* save(slow).pipe(Effect.provideService(KeptCut, Deferred.await(asked)));
      assert.strictEqual(early.kept?.older, "late");
      assert.isFalse(pathsOf(early)?.includes("slow.bin"));
      const whole = yield* save();
      const all = ["plan.md", "slow.bin", "small.txt"];
      assert.deepEqual([whole.kept?.older, pathsOf(whole)], [undefined, all]);
      // Without any wait, a folder that is all here still counts as complete.
      const atOnce = yield* save(slow).pipe(Effect.provideService(KeptPatience, 0));
      assert.deepEqual(atOnce.kept, whole.kept);
      NodeFS.rmSync(NodePath.join(keep, "small.txt"));
      const without = yield* save();

      // Another thread starts from the same save, and its sandbox never gets the files.
      const others = homeIn("second");
      yield* addThread(project, again);
      const joined = { threadId: again, stateDir: NodePath.join(dir, "work-b") };
      const second = sandbox(dir, "work-b", { root: others.root, joined });
      yield* workspaces.restore(second.access, without);
      assert.strictEqual(text(others.root, "work.md"), "work\n");
      assert.deepEqual(NodeFS.readdirSync(others.keep), []);
      assert.isFalse(holdsBlob(joined.stateDir, "slow"));
      assert.isTrue(holdsBlob(joined.stateDir, "work\n"));

      const own = homeIn("third");
      const third = sandbox(dir, "work-c", { root: own.root });
      yield* workspaces.restore(third.access, without);
      assert.deepEqual(NodeFS.readdirSync(own.keep).sort(), ["plan.md", "slow.bin"]);

      // Nor do they get lost when the thread's work went to the machine in between.
      const back = homeIn("fourth");
      const fourth = sandbox(dir, "work-d", { root: back.root });
      const started = yield* workspaces.prepare(fourth.access, source, undefined, without.digest);
      assert.deepEqual(NodeFS.readdirSync(back.keep).sort(), ["plan.md", "slow.bin"]);
      assert.strictEqual(started.keptFrom, without.digest);

      // Also into a sandbox that starts from a save without them, such as its parent's.
      const { kept: _, ...bare } = without;
      const parents = { ...bare, digest: digest(manifestBytes(bare)) };
      yield* Effect.promise(async () => {
        await (await openBlobs(NodePath.join(mainDir(dir), "blobs"))).put(manifestBytes(bare));
      });
      const child = homeIn("sixth");
      const sixth = sandbox(dir, "work-f", { root: child.root });
      yield* workspaces.restore(sixth.access, parents, without.digest);
      assert.deepEqual(NodeFS.readdirSync(child.keep).sort(), ["plan.md", "slow.bin"]);

      // One that is gone for good, as after a time with an older T3, keeps nobody from the rest.
      const stored = yield* Effect.promise(() => openBlobs(NodePath.join(mainDir(dir), "blobs")));
      NodeFS.rmSync(stored.path(digest("slow")), { force: true });
      const rest = homeIn("fifth");
      yield* workspaces.restore(sandbox(dir, "work-e", { root: rest.root }).access, without);
      assert.strictEqual(text(rest.root, "work.md"), "work\n");
      assert.deepEqual(NodeFS.readdirSync(rest.keep), ["plan.md"]);

      // A fork that works in the same folder has the files in its own saves, and takes them along.
      const same = { threadId: again, stateDir: first.stateDir };
      const fork = sandbox(dir, "work-a", { root, joined: same });
      const forks = yield* save(fork.access);
      assert.deepEqual([forks.kept?.threadId, pathsOf(forks)], [again, ["plan.md", "slow.bin"]]);
      const moved = homeIn("seventh");
      const next = { threadId: again, stateDir: NodePath.join(dir, "work-g") };
      const seventh = sandbox(dir, "work-g", { root: moved.root, joined: next });
      yield* workspaces.restore(seventh.access, forks);
      assert.deepEqual(NodeFS.readdirSync(moved.keep).sort(), ["plan.md", "slow.bin"]);

      const here = yield* workspaces.keptHere(threadId, {
        ...without.kept!,
        entries: without.kept!.entries.filter(({ path }) => path === "plan.md"),
      });
      assert.strictEqual(text(here, "plan.md"), "the plan\n");
      assert.strictEqual(NodeFS.statSync(NodePath.join(here, "plan.md")).mode & 0o777, 0o600);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);
const mainDir = (dir: string) => {
  const found = NodeFS.readdirSync(NodePath.join(dir, "main"), {
    recursive: true,
    encoding: "utf8",
  }).find((name) => name.endsWith(NodePath.join("compute", "blobs")));
  return NodePath.dirname(NodePath.join(dir, "main", found ?? ""));
};
const holdsBlob = (stateDir: string, content: string) =>
  NodeFS.readdirSync(stateDir, { recursive: true, encoding: "utf8" }).some((name) =>
    name.endsWith(digest(content)),
  );

const everything = (project: string) =>
  [git(project, "for-each-ref"), git(project, "count-objects", "-v"), status(project)].join("\n");

it.effect("brings a sandbox's commits to the thread's own branch and touches nothing else", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, project, root, start, bring, workspace } = yield* startedFrom(dir);
      const before = everything(project);
      assert.deepInclude(yield* bring(), { head: start, applied: false, commits: [] });

      git(root, "checkout", "-qb", "topic");
      write(root, "side.md", "side\n");
      commitAll(root, "side work");
      git(root, "checkout", "-q", "feature/work");
      git(root, "mv", "same.txt", "moved.txt");
      git(root, "mv", "big.bin", "bigger.bin");
      write(root, ".github/workflows/ci.yml", "on: push\n");
      const second = commitAll(root, "rename, and a workflow");
      git(root, "merge", "-q", "--no-ff", "-m", "merge topic", "topic");
      const head = git(root, "rev-parse", "HEAD").trim();
      write(root, "loose.md", "not committed\n");
      write(root, ".env.local", "TOKEN=stays\n");

      const seen = yield* bring(false);
      assert.strictEqual(everything(project), before);
      assert.deepInclude(seen, {
        base: start,
        head,
        applied: false,
        ciFiles: [".github/workflows/ci.yml"],
        uncommitted: 1,
        problems: [],
      });
      assert.sameMembers(
        seen.commits.map(({ subject }) => subject),
        ["merge topic", "rename, and a workflow", "side work"],
      );
      assert.strictEqual(seen.commits.find(({ id }) => id === second)?.files, 5);
      assert.strictEqual(seen.commits[0]?.id, head);
      assert.strictEqual((yield* bring(true, second).pipe(Effect.flip)).code, "busy");
      assert.isTrue((yield* bring(true, head)).applied);
      assert.strictEqual(git(project, "rev-parse", seen.branch).trim(), head);
      git(project, "fsck", "--strict", "--connectivity-only");
      assert.strictEqual(git(project, "rev-parse", "HEAD").trim(), start);
      assert.isFalse(exists(project, "side.md"));
      const again = yield* bring();
      assert.deepInclude(again, { applied: true, commits: [], problems: [] });
      // They stay in the list until they are pushed.
      assert.deepEqual(again.brought, seen.commits);
      assert.deepEqual(
        seen.commits.filter(({ merge }) => merge).map(({ id }) => id),
        [head],
      );

      NodeFS.rmSync(NodePath.join(root, ".env.local"));
      git(root, "revert", "--no-edit", "-m", "1", head);
      git(root, "rm", "-q", "--sparse", "--cached", ".env");
      const last = commitAll(root, "stop tracking a secret");
      const next = yield* bring();
      assert.deepInclude(next, { head: last, applied: true });
      assert.lengthOf(next.commits, 2);
      assert.strictEqual(git(project, "rev-parse", seen.branch).trim(), last);

      const own = seen.branch;
      // The sandbox is gone. Its last snapshot has the commits, for a branch of another name too.
      const workspaces = yield* ComputeWorkspaces;
      write(root, "loose.md", "changed since\n");
      const saved = snapshotOf(yield* workspaces.capture(access, {}));
      const other = { threadId, bindingRevision: 1, own, apply: true, branch: "topic/mine" };
      assert.deepInclude(yield* workspaces.commits(saved, other), {
        branch: "topic/mine",
        head: last,
        applied: true,
        uncommitted: 1,
        savedAtMs: saved.verifiedAtMs,
      });
      assert.strictEqual(git(project, "rev-parse", "topic/mine").trim(), last);
      const old = { ...other, branch: "before" };
      git(project, "branch", old.branch, "HEAD~2");
      assert.lengthOf((yield* workspaces.commits(access, old)).commits, 5);
      const bad = workspaces.commits(access, { ...other, branch: "a..b" });
      assert.strictEqual((yield* bad.pipe(Effect.flip)).code, "invalid_request");

      // Where its history belongs moves on with the files.
      const store = yield* ComputeStore.ComputeStore;
      const kept = yield* store.snapshots.get(workspace.snapshotDigest ?? "");
      const later = sandbox(dir, "work-b", { root: NodePath.join(dir, "later") });
      if (!kept) return assert.fail("expected the first snapshot");
      const moved = { ...kept.value, bases: [{ ...kept.value.bases[0]!, root: later.root }] };
      const { digest: _digest, verifiedAtMs: _at, ...content } = moved;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const blobs = yield* Effect.promise(() =>
        openBlobs(NodePath.join(stateDir, "compute", "blobs")),
      );
      const digest = yield* Effect.promise(() => blobs.put(manifestBytes(content)));
      const restored = yield* workspaces.restore(later.access, { ...moved, digest });
      assert.strictEqual(restored.startCommit, start);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("takes a thread's commits from its own worktree, and counts what stays there", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const project = NodePath.join(dir, "project");
      const worktree = NodePath.join(dir, "worktree");
      repository(project);
      const start = git(project, "rev-parse", "HEAD").trim();
      git(project, "worktree", "add", "-qb", "topic", worktree);
      yield* addThread(project, threadId, "project", worktree);
      write(worktree, "done.md", "done\n");
      const head = commitAll(worktree, "on the machine");
      write(worktree, "loose.md", "in no commit\n");
      write(project, "one.md", "the user's\n");
      write(project, "two.md", "the user's\n");
      const workspaces = yield* ComputeWorkspaces;
      const found = yield* workspaces.machineCommits(threadId, { start, tip: null, from: "HEAD" });
      assert.deepInclude(found, { head, ahead: 1, uncommitted: 1 });
      assert.isNotNull(found.pack);
      assert.isTrue(exists(worktree, "loose.md"));
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("finds a sandbox's files by name, and the same in its last save", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, root } = yield* startedFrom(dir);
      const workspaces = yield* ComputeWorkspaces;
      NodeFS.rmSync(NodePath.join(root, "folder/only.md"));
      write(root, "made/by-agent.md", "new\n");
      write(root, "made/.env.local", "TOKEN=stays\n");
      write(root, "ignored/by-agent.md", "ignored\n");
      NodeFS.symlinkSync("by-agent.md", NodePath.join(root, "made/link.md"));
      NodeFS.symlinkSync("../made", NodePath.join(root, "made/again"));
      NodeFS.symlinkSync("again/by-agent.md", NodePath.join(root, "made/far.md"));
      NodeFS.symlinkSync("/etc", NodePath.join(root, "made/outside"));
      write(root, "scripts/art.ts", "has the letters of start.ts\n");
      write(root, "deep/further/down/Start.ts", "the name itself\n");
      const saved = snapshotOf(yield* workspaces.capture(access, { leaveOut: "unapproved" }));
      for (const from of [access, saved]) {
        const find = (query: string, limit = 20) => workspaces.searchFiles(from, { query, limit });
        assert.deepEqual(yield* find("by-agent"), {
          entries: [{ path: "made/by-agent.md", kind: "file" }],
          truncated: false,
        });
        assert.deepEqual(yield* find("./made/"), {
          entries: [
            { path: "made/again", kind: "directory" },
            { path: "made/far.md", kind: "file" },
            { path: "made/link.md", kind: "file" },
            { path: "made/by-agent.md", kind: "file" },
          ],
          truncated: false,
        });
        assert.deepEqual(yield* find("made", 1), {
          entries: [{ path: "made", kind: "directory" }],
          truncated: true,
        });
        assert.deepEqual((yield* find("only.md")).entries, []);
        assert.deepEqual(
          (yield* find("Start.ts")).entries.map(({ path }) => path),
          ["deep/further/down/Start.ts", "scripts/art.ts"],
        );
      }
      const search = { query: "by-agent", limit: 20 };
      const silent = yield* workspaces
        .searchFiles({ ...access, request: () => Effect.never }, search)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("3 seconds");
      assert.deepInclude(yield* Fiber.join(silent), { code: "unavailable", reason: "channel" });
      NodeFS.renameSync(NodePath.join(root, ".git"), NodePath.join(dir, "no-longer"));
      assert.deepEqual((yield* workspaces.searchFiles(access, search)).entries, [
        { path: "made/by-agent.md", kind: "file" },
      ]);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("shows the files and changes of a sandbox, and the same from its last save", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, root } = yield* startedFrom(dir);
      const workspaces = yield* ComputeWorkspaces;
      write(root, "same.txt", "changed\r\n");
      git(root, "mv", "both.txt", "renamed.txt");
      write(root, ":odd/name.md", "odd\n");
      commitAll(root, "the agent's own commit");
      NodeFS.rmSync(NodePath.join(root, "folder/only.md"));
      write(root, "new/änderung.md", "one\ntwo\n");
      write(root, "new/.env.local", "TOKEN=stays\n");
      write(root, "new/keys/id_rsa", "stays\n");
      write(root, "generated.txt", "a line of a generated file\n".repeat(20_000));
      write(root, "ignored/cache", "not listed as a change\n");
      NodeFS.symlinkSync("new/änderung.md", NodePath.join(root, "link.md"));
      const before = status(root);
      const saved = snapshotOf(yield* workspaces.capture(access, {}));

      for (const from of [access, saved]) {
        const { files, patch, truncated } = yield* workspaces.changes(from);
        assert.sameDeepMembers(
          [...files],
          [
            { path: ":odd/name.md", change: "added", additions: 1, deletions: 0 },
            { path: "folder/only.md", change: "deleted", additions: 0, deletions: 1 },
            { path: "generated.txt", change: "added", additions: 20_000, deletions: 0 },
            { path: "link.md", change: "added", additions: 1, deletions: 0 },
            { path: "new/änderung.md", change: "added", additions: 2, deletions: 0 },
            {
              path: "renamed.txt",
              previousPath: "both.txt",
              change: "renamed",
              additions: 0,
              deletions: 0,
            },
            { path: "same.txt", change: "modified", additions: 1, deletions: 1 },
          ],
        );
        assert.include(patch, "+++ b/new/änderung.md\n@@ -0,0 +1,2 @@\n+one\n+two\n");
        assert.notInclude(patch, "stays");
        assert.notInclude(patch, "generated file");
        assert.isTrue(truncated);

        const names = (folder: string) =>
          Effect.map(workspaces.files(from, folder), ({ entries }) =>
            entries.map(({ name, kind }) => `${kind} ${name}`),
          );
        const top = yield* names("");
        assert.includeMembers(top, ["directory new", "file same.txt", "symlink link.md"]);
        assert.notIncludeMembers(top, ["directory folder", "file both.txt", "file .env"]);
        assert.deepEqual(yield* names(":odd"), ["file name.md"]);
        assert.strictEqual((yield* workspaces.file(from, ":odd/name.md")).content, "odd\n");
        const inner = yield* names("new");
        assert.include(inner, "file änderung.md");
        assert.notInclude(inner, "file .env.local");

        const read = (path: string) => workspaces.file(from, path);
        for (const path of ["new/änderung.md", "link.md"])
          assert.deepInclude(yield* read(path), { content: "one\ntwo\n", truncated: false });
        for (const path of ["new/.env.local", ".env", "../outside"])
          assert.strictEqual((yield* read(path).pipe(Effect.flip)).code, "denied");
        assert.strictEqual((yield* read("both.txt").pipe(Effect.flip)).code, "not_found");
      }
      assert.strictEqual((yield* workspaces.changes(access)).withheld, 2);
      assert.isTrue((yield* workspaces.changes(saved)).withheldUnknown);
      assert.deepStrictEqual((yield* workspaces.files(access, "new/keys")).entries, []);
      assert.strictEqual(status(root), before);
      // Not every name is UTF-8.
      const odd = (name: string) => Buffer.from(`${root}/new/${name}`, "latin1");
      NodeFS.mkdirSync(odd("\xff/.ssh"), { recursive: true });
      NodeFS.writeFileSync(odd("\xff/.ssh/key"), "stays\n");
      NodeFS.writeFileSync(odd("\xff/[a]*.md"), "odd\n");
      const all = yield* workspaces.changes(access);
      assert.include(
        all.files.map(({ path }) => path),
        "new/\ufffd/[a]*.md",
      );
      assert.strictEqual(all.withheld, 3);
      assert.notInclude(all.patch, "stays");
      NodeFS.renameSync(odd("\xff"), NodePath.join(dir, "odd"));
      NodeFS.symlinkSync("new/.env.local", NodePath.join(root, "trick.md"));
      const trick = yield* workspaces.file(access, "trick.md").pipe(Effect.flip);
      assert.strictEqual(trick.code, "denied");

      // Where the thread began goes along however many commits follow.
      let head = git(root, "rev-parse", "HEAD").trim();
      for (let at = 0; at < 101; at++)
        head = git(root, "commit-tree", `${head}^{tree}`, "-p", head, "-m", "more").trim();
      git(root, "update-ref", "HEAD", head);
      const { files } = yield* workspaces.changes(access);
      const later = snapshotOf(yield* workspaces.capture(access, { leaveOut: "unapproved" }));
      const next = sandbox(dir, "work-b", { root: NodePath.join(dir, "next") });
      const store = yield* ComputeStore.ComputeStore;
      const restored = yield* workspaces.restore(next.access, later);
      yield* store.workspaces.insert(restored);
      for (const from of [later, next.access])
        assert.sameDeepMembers(
          [...(yield* workspaces.changes(from)).files],
          files.filter(({ path }) => path !== "trick.md"),
        );
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("shows what one commit of a sandbox changed, and the same from its last save", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, root, start } = yield* startedFrom(dir);
      const workspaces = yield* ComputeWorkspaces;
      git(root, "mv", "both.txt", "renamed.txt");
      write(root, "same.txt", "one\r\n");
      write(root, "new/.env.local", "TOKEN=stays\n");
      const first = commitAll(root, "First\n\nparent of all that follows");
      write(root, "same.txt", "two\r\n");
      const second = commitAll(root, "Second");
      const orphan = git(root, "commit-tree", `${start}^{tree}`, "-m", "No parent").trim();
      const parents = ["-p", second, "-p", orphan];
      const merge = git(root, "commit-tree", `${first}^{tree}`, ...parents, "-m", "Merge").trim();
      git(root, "reset", "-q", "--hard", merge);
      write(root, "same.txt", "in no commit\r\n");
      const saved = snapshotOf(yield* workspaces.capture(access, {}));

      for (const from of [access, saved]) {
        const show = (commit: string) => workspaces.commitChanges(from, commit);
        const { message, merge: merged, changes } = yield* show(first);
        assert.strictEqual(message, "First\n\nparent of all that follows");
        assert.isUndefined(merged);
        assert.sameDeepMembers(
          [...changes.files],
          [
            {
              path: "renamed.txt",
              previousPath: "both.txt",
              change: "renamed",
              additions: 0,
              deletions: 0,
            },
            { path: "same.txt", change: "modified", additions: 1, deletions: 1 },
          ],
        );
        assert.strictEqual(changes.withheld, 1);
        assert.include(changes.patch, "+one");
        assert.notInclude(changes.patch, "stays");

        const other = yield* show(merge);
        assert.isTrue(other.merge);
        assert.include(other.changes.patch, "-two\n+one\n");
        const whole = yield* show(orphan);
        assert.isTrue(whole.changes.files.every(({ change }) => change === "added"));
        assert.include(whole.changes.patch, "+same again");
        assert.strictEqual((yield* show("a".repeat(40)).pipe(Effect.flip)).code, "not_found");
      }
      // An older worker answers with all changes of the thread.
      const all = { files: [], patch: "all", truncated: false, withheld: 0 };
      const older = { ...access, request: () => Effect.succeed({ kind: "changes", changes: all }) };
      const refused = workspaces.commitChanges(older as ComputeWorkspaceAccess, first);
      assert.strictEqual((yield* refused.pipe(Effect.flip)).code, "unsupported_surface");
      const raw = git(root, "cat-file", "commit", second).replace(first, "b".repeat(40));
      write(dir, "lost", raw);
      const lost = git(
        root,
        "hash-object",
        "-t",
        "commit",
        "-w",
        NodePath.join(dir, "lost"),
      ).trim();
      const alone = workspaces.commitChanges(access, lost);
      assert.strictEqual((yield* alone.pipe(Effect.flip)).reason, "storage");
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("takes other branches and stashes along to a new sandbox, but not to the project", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, project, root, start } = yield* startedFrom(dir);
      const workspaces = yield* ComputeWorkspaces;
      const store = yield* ComputeStore.ComputeStore;
      const capture = (from: ComputeWorkspaceAccess) =>
        Effect.map(workspaces.capture(from, {}), snapshotOf);
      git(root, "branch", "nothing-new");
      git(root, "checkout", "-qb", "topic/other");
      write(root, "other.md", "only on the other branch\n");
      write(root, "app/.env", "TOKEN=stays\n");
      git(root, "add", "--sparse", "-f", "other.md", "app/.env");
      git(root, "commit", "-qm", "other");
      const other = git(root, "rev-parse", "HEAD").trim();
      git(root, "checkout", "-q", "feature/work");
      write(root, "own.md", "on the thread's branch\n");
      git(root, "add", "own.md");
      git(root, "commit", "-qm", "own");
      const head = git(root, "rev-parse", "HEAD").trim();
      const plain = yield* capture(access);
      write(root, "run.sh", "echo stashed\n");
      write(root, "new.md", "stashed untracked\n");
      git(root, "stash", "push", "-qum", "first");
      write(root, "same.txt", "stashed staged\r\n");
      git(root, "add", "same.txt");
      git(root, "stash", "push", "-qm", "second");
      const stashes = () => git(root, "stash", "list", "--format=%H %gs");
      const before = stashes();
      const saved = yield* capture(access);
      assert.notStrictEqual(saved.bases[0]?.treeDigest, plain.bases[0]?.treeDigest);
      assert.notProperty(saved, "refsLeft");

      NodeFS.renameSync(root, `${root}-lost`);
      const { access: next } = sandbox(dir, "work-b");
      yield* store.workspaces.insert(yield* workspaces.restore(next, saved));
      assert.deepStrictEqual(git(root, "for-each-ref", "--format=%(refname)").trim().split("\n"), [
        "refs/heads/feature/work",
        "refs/heads/topic/other",
        "refs/stash",
      ]);
      assert.strictEqual(git(root, "rev-parse", "HEAD", "topic/other"), `${head}\n${other}\n`);
      assert.strictEqual(stashes(), before);
      assert.isFalse(exists(root, "other.md"));
      assert.throws(() => git(root, "show", "topic/other:app/.env"));
      // An untouched copy is not packed again.
      assert.deepStrictEqual((yield* capture(next)).bases, saved.bases);

      const wanted = { threadId, bindingRevision: 1, own: "t3/thread", apply: true };
      const out = yield* workspaces.commits(saved, wanted);
      assert.deepInclude(out, { head, base: start, applied: true, problems: [] });
      assert.strictEqual(git(project, "rev-parse", "t3/thread").trim(), head);
      const [stash = ""] = before.split(" ");
      for (const id of [other, stash])
        assert.throws(() => git(project, "cat-file", "-e", id), undefined, id);

      git(root, "stash", "pop", "-q", "--index");
      assert.strictEqual(git(root, "diff", "--cached", "--name-only"), "same.txt\n");
      git(root, "stash", "pop", "-q");
      assert.strictEqual(text(root, "run.sh"), "echo stashed\n");
      assert.strictEqual(text(root, "new.md"), "stashed untracked\n");
      git(root, "checkout", "-q", "topic/other", "--", "other.md");

      for (let at = 0; at < 51; at++) git(root, "branch", `many/${at}`, other);
      assert.strictEqual((yield* capture(next)).refsLeft, 2);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect.each([
  "same commit",
  "newer commit",
  "other project",
  "not in the repository",
  "older server",
] as const)("sends a thread that joins only what the sandbox lacks: %s", (how) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const first = yield* startedFrom(dir, noise(1));
      const { project, workspace } = first;
      const store = yield* ComputeStore.ComputeStore;
      const workspaces = yield* ComputeWorkspaces;
      const { snapshotDigest } = workspace;
      const binding = bindingOf(threadId, { snapshotDigest });
      yield* store.bindings.insert({ threadId, revision: 1, binding });
      let source = project;
      if (how === "other project") {
        source = NodePath.join(dir, "copy");
        git(dir, "clone", "-q", project, source);
      }
      if (how === "newer commit") {
        write(project, "same.txt", "newer\r\n");
        commitAll(project, "newer");
      }
      if (how === "not in the repository") {
        git(project, "reset", "-q", "--hard", "HEAD~1");
        git(project, "reflog", "expire", "--expire=now", "--all");
        git(project, "gc", "-q", "--prune=now");
      }
      yield* addThread(source, again, how === "other project" ? "copy" : "project");
      const joining = sandbox(dir, "work-b", {
        root: NodePath.join(dir, "joined"),
        joined: { threadId: again, stateDir: first.stateDir },
      });
      if (how === "older server") joining.state.fail = ({ kind }) => kind === "reuseBlob";
      yield* workspaces.prepare(joining.access, { kind: "revision", commit: "HEAD" });
      const head = git(source, "rev-parse", "HEAD");
      assert.strictEqual(git(joining.root, "rev-parse", "HEAD"), head);
      assert.strictEqual(git(joining.root, "status", "--porcelain"), "");
      git(joining.root, "fsck", "--connectivity-only");
      const sent = bytesSent(joining.state);
      if (how.endsWith("commit")) assert.isBelow(sent, 10_000);
      else if (how === "not in the repository") assert.isAbove(sent, 0);
      else assert.isAbove(sent, 400_000);
      const held = git(joining.root, "cat-file", "--batch-all-objects", "--batch-check");
      assert.strictEqual(held.includes(first.start), how !== "not in the repository");
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("sends new sandboxes the pack that was made for the first one", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { project } = yield* startedFrom(dir, noise(1));
      const workspaces = yield* ComputeWorkspaces;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const folder = NodePath.join(stateDir, "compute", "blobs");
      const [ids = ""] = NodeFS.readdirSync(folder).filter((name) => name.endsWith(".ids"));
      const pack = NodePath.join(folder, NodePath.basename(ids, ".ids"));
      const start = Effect.fnUntraced(function* (name: string) {
        const id = ThreadId.make(name);
        yield* addThread(project, id);
        const root = NodePath.join(dir, name);
        const joined = { threadId: id, stateDir: NodePath.join(dir, `${name}-state`) };
        const { access, state } = sandbox(dir, name, { root, joined });
        yield* workspaces.prepare(access, { kind: "revision", commit: "HEAD" });
        assert.strictEqual(git(root, "status", "--porcelain"), "");
        assert.isAbove(bytesSent(state), 400_000);
        // A new pack takes the place of one with the same content.
        return NodeFS.statSync(pack).ino;
      });
      const { ino } = NodeFS.statSync(pack);
      assert.strictEqual(yield* start("second"), ino);
      const whole = NodeFS.readFileSync(pack);
      NodeFS.writeFileSync(pack, "damaged");
      assert.notStrictEqual(yield* start("third"), ino);
      assert.isTrue(whole.equals(NodeFS.readFileSync(pack)));
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("packs once for starts at one time, and again when a rule keeps another file back", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.promise(async () => {
      const blobs = await openBlobs(dir);
      const packs = fullPacks(blobs);
      let made = 0;
      const packOf = (project: string, ...objects: string[]) =>
        packs(project)(objects, () => {
          made++;
          return blobs.create((path) => NodeFS.promises.writeFile(path, objects.join()));
        });
      const both = [packOf("a", "file", "secret"), packOf("a", "file", "secret")];
      const one = await both[0];
      const two = await both[1];
      assert.deepStrictEqual([one, made], [two, 1]);
      assert.notDeepEqual(await packOf("a", "file"), one);
      assert.strictEqual(made, 2);
      await packOf("b", "file");
      assert.strictEqual(made, 3);
    });
  }).pipe(Effect.scoped),
);

it.effect.each(["project", "parent's files"] as const)(
  "sends threads that start together in a new sandbox one pack between them: %s",
  (from) =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      yield* Effect.gen(function* () {
        const { project, workspace } = yield* startedFrom(dir, noise(1));
        const store = yield* ComputeStore.ComputeStore;
        const workspaces = yield* ComputeWorkspaces;
        const saved = (yield* store.snapshots.get(workspace.snapshotDigest ?? ""))?.value;
        if (!saved) return assert.fail("expected the first snapshot");
        // Also those with another commit take what is there.
        write(project, "same.txt", "newer\r\n");
        commitAll(project, "newer");
        const stateDir = NodePath.join(dir, "new");
        // Accounts keep real threads apart while they unpack. These have none.
        const unpacking = Semaphore.makeUnsafe(1);
        const start = Effect.fnUntraced(function* (name: string) {
          const id = ThreadId.make(name);
          yield* addThread(project, id);
          const root = NodePath.join(dir, name);
          const { access, state } = sandbox(dir, name, {
            root,
            joined: { threadId: id, stateDir },
          });
          let moved = 0;
          let waited: number | null = null;
          const request: ComputeWorkspaceAccess["request"] = (command) => {
            waited ??= moved;
            const answer = access.request(command);
            return (command.kind === "restore" ? unpacking.withPermit(answer) : answer).pipe(
              Effect.tap(() => Effect.flatten(CopyMoved)),
            );
          };
          const own = { ...access, request };
          yield* (
            from === "project"
              ? workspaces.prepare(own, {
                  kind: "revision",
                  commit: name === "two" ? "HEAD~1" : "HEAD",
                })
              : workspaces.restore(own, saved)
          ).pipe(
            Effect.provideService(
              CopyMoved,
              Effect.sync(() => void moved++),
            ),
          );
          assert.strictEqual(git(root, "status", "--porcelain"), "");
          return { sent: bytesSent(state), waited: waited ?? 0 };
        });
        const started = yield* Effect.forEach(["one", "two", "three"], start, {
          concurrency: "unbounded",
        });
        const [least, less, most] = started.toSorted((a, b) => a.sent - b.sent);
        assert.isBelow((least?.sent ?? Infinity) + (less?.sent ?? Infinity), 20_000);
        assert.isAbove(most?.sent ?? 0, 400_000);
        // One that waits is not stuck while another's copy moves.
        assert.isAbove(least?.waited ?? 0, 0);
        assert.isAbove(less?.waited ?? 0, 0);
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
);

it.effect("threads that wait for a copy that gets stuck stay, and the next one sends it", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { project } = yield* startedFrom(dir, noise(1));
      const workspaces = yield* ComputeWorkspaces;
      const stateDir = NodePath.join(dir, "new");
      const stuck = yield* Deferred.make<void>();
      const start = Effect.fnUntraced(function* (name: string, moved: Effect.Effect<void>) {
        const id = ThreadId.make(name);
        yield* addThread(project, id);
        const root = NodePath.join(dir, name);
        const { access } = sandbox(dir, name, { root, joined: { threadId: id, stateDir } });
        const request: ComputeWorkspaceAccess["request"] = (command) =>
          name === "stuck" && command.kind === "stageBlob"
            ? Effect.andThen(Deferred.succeed(stuck, undefined), Effect.never)
            : access.request(command);
        yield* workspaces
          .prepare({ ...access, request }, { kind: "revision", commit: "HEAD" })
          .pipe(Effect.provideService(CopyMoved, moved));
        return git(root, "status", "--porcelain");
      });
      const first = yield* Effect.forkChild(start("stuck", Effect.void));
      yield* Deferred.await(stuck);
      let moves = 0;
      const waits = yield* Deferred.make<void>();
      const next = yield* Effect.forkChild(
        start(
          "next",
          Effect.suspend(() => (++moves === 5 ? Deferred.succeed(waits, undefined) : Effect.void)),
        ),
      );
      const minutes = yield* TestClock.adjust("1 minute").pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.forever,
        Effect.forkChild,
      );
      yield* Deferred.await(waits);
      yield* Fiber.interrupt(minutes);
      assert.isUndefined(next.pollUnsafe());
      yield* Fiber.interrupt(first);
      assert.strictEqual(yield* Fiber.join(next), "");
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("saves and sends many small files in a few blobs, and goes on after a cut line", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const first = sandbox(dir, "work-a");
    repository(first.root);
    const count = 70;
    for (let at = 0; at < count; at++)
      write(first.root, `many/${at}.bin`, Buffer.alloc(150_000, at + 1));
    const files = status(first.root);
    const digestsOf = ({ sent }: typeof first.state, kind: "fetchBlob" | "stageBlob") =>
      new Set(sent.flatMap((command) => (command.kind === kind ? [command.digest] : [])));
    yield* Effect.gen(function* () {
      const workspaces = yield* ComputeWorkspaces;
      const store = yield* ComputeStore.ComputeStore;
      const save = Effect.fnUntraced(function* ({ access }: typeof first) {
        yield* store.workspaces.insert(yield* workspaces.prepare(access, { kind: "worker" }));
        return snapshotOf(yield* workspaces.capture(access, {}));
      });
      const snapshot = yield* save(first);
      assert.isBelow(digestsOf(first.state, "fetchBlob").size, 12);

      const project = NodePath.join(dir, "project");
      git(dir, "init", "-q", project);
      yield* addThread(project);

      const second = sandbox(dir, "work-b", { root: NodePath.join(dir, "second") });
      const { request } = second.access;
      const whole = yield* Deferred.make<string>();
      // The line is cut before the larger one is there, once the other one is.
      const cut = yield* Effect.flip(
        workspaces.restore(
          {
            ...second.access,
            request: (command) =>
              command.kind === "stageBlob" && command.offset > 5_000_000
                ? Effect.andThen(
                    Deferred.await(whole),
                    Effect.fail(failure("unavailable", "channel")),
                  )
                : request(command).pipe(
                    Effect.tap(() =>
                      command.kind === "splitBlob"
                        ? Deferred.succeed(whole, command.digest)
                        : Effect.void,
                    ),
                  ),
          },
          snapshot,
        ),
      );
      assert.deepInclude(cut, { code: "unavailable", reason: "channel" });
      second.state.sent.length = 0;
      yield* workspaces.restore(second.access, snapshot);
      const staged = digestsOf(second.state, "stageBlob");
      assert.isBelow(staged.size, 12);
      assert.isFalse(staged.has(yield* Deferred.await(whole)));
      assert.strictEqual(status(second.root), files);

      const older = sandbox(dir, "work-c", { root: NodePath.join(dir, "third") });
      older.state.unknown.add("splitBlob").add("joinBlobs");
      yield* workspaces.restore(older.access, snapshot);
      assert.isAtLeast(digestsOf(older.state, "stageBlob").size, count);
      assert.strictEqual(status(older.root), files);
      write(older.root, "many/again.md", "one more\n");
      for (let at = 0; at < 5; at++) write(older.root, `many/${at}.bin`, `changed ${at}\n`);
      const again = yield* save(older);
      assert.lengthOf(
        again.entries.filter(({ path }) => path.startsWith("many/")),
        count + 1,
      );
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("sends after a commit only what the last full save lacks, and keeps that one", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, project, root, start, state } = yield* startedFrom(dir, noise(1));
      const workspaces = yield* ComputeWorkspaces;
      const store = yield* ComputeStore.ComputeStore;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const blobs = yield* Effect.promise(() =>
        openBlobs(NodePath.join(stateDir, "compute", "blobs")),
      );
      const capture = (from: ComputeWorkspaceAccess) =>
        Effect.map(workspaces.capture(from, {}), snapshotOf);
      const packs = ({ bases }: ComputeSnapshotManifest) =>
        Effect.promise(async () =>
          packsOf(readBase(await blobs.read(bases[0]?.treeDigest ?? ""))).map((p) => p.digest),
        );
      const [full = ""] = yield* packs(yield* capture(access));

      git(root, "checkout", "-qb", "topic/other");
      write(root, "other.md", "only on the other branch\n");
      const other = commitAll(root, "other");
      git(root, "checkout", "-q", "feature/work");
      write(root, "own.md", "on the thread's branch\n");
      const head = commitAll(root, "own");
      write(root, "run.sh", "echo stashed\n");
      git(root, "stash", "push", "-qm", "kept");
      const stash = git(root, "rev-parse", "refs/stash").trim();
      state.sent.length = 0;
      const saved = yield* capture(access);
      const [first, added = "", ...more] = yield* packs(saved);
      assert.deepStrictEqual([first, more], [full, []]);
      const fetched = state.sent.flatMap((c) => (c.kind === "fetchBlob" ? [c.digest] : []));
      assert.include(fetched, added);
      assert.notInclude(fetched, full);

      // The full one came with a snapshot that nothing names any more.
      assert.isTrue(yield* store.snapshots.insert(saved));
      const clean = (beforeMs: number) =>
        removeUnused(store, blobs, runLogs(stateDir), beforeMs).pipe(
          Effect.provide(NodeServices.layer),
        );
      const endedAtMs = 1e13;
      const ended = { snapshotDigest: saved.digest, endedAtMs, outcome: "succeeded" as const };
      yield* store.runs.insert(runOf(threadId, ended));
      yield* clean(endedAtMs + 1);
      const sizes = yield* Effect.forEach([full, added], (id) =>
        Effect.promise(() => blobs.size(id)),
      );
      const both = sizes.reduce<number>((sum, size) => sum + (size ?? Infinity), 0);
      assert.isAbove((yield* workspaces.keptBytes(saved)) ?? 0, both);
      const binding = bindingOf(threadId, { snapshotDigest: saved.digest });
      yield* store.bindings.insert({ threadId, revision: 1, binding });
      yield* clean(Infinity);

      NodeFS.renameSync(root, `${root}-lost`);
      const { access: next, stateDir: guestDir } = sandbox(dir, "work-b");
      yield* store.workspaces.insert(yield* workspaces.restore(next, saved));
      const tips = ["HEAD", "topic/other", "refs/stash"];
      assert.strictEqual(git(root, "rev-parse", ...tips), `${head}\n${other}\n${stash}\n`);
      git(root, "stash", "pop", "-q");
      assert.strictEqual(text(root, "run.sh"), "echo stashed\n");
      const wanted = { threadId, bindingRevision: 1, own: "t3/thread", apply: true };
      const out = yield* workspaces.commits(saved, wanted);
      assert.deepInclude(out, { head, base: start, applied: true, problems: [] });
      assert.strictEqual(git(project, "rev-parse", "t3/thread").trim(), head);

      commitAll(root, "again");
      const again = yield* packs(yield* capture(next));
      assert.deepStrictEqual([again[0], again.length], [full, 2]);
      const kept = NodeFS.readdirSync(guestDir, { recursive: true, encoding: "utf8" });
      const beside = kept.flatMap((name) => /(\w+)\.id[sx]$/.exec(name)?.[1] ?? []);
      assert.sameMembers([...new Set(beside)], again);
      // A main that can't read two gets all of it in one.
      const revision = saved.revision + 1;
      yield* next.request({ kind: "capture", revision, start });
      const whole = yield* packs(yield* capture(next));
      assert.strictEqual(whole.length, 1);
      assert.notInclude(whole, full);
      write(root, "more.bin", noise(2));
      commitAll(root, "large");
      const renewed = yield* packs(yield* capture(next));
      assert.strictEqual(renewed.length, 1);
      assert.notDeepEqual(renewed, whole);

      NodeFS.rmSync(blobs.path(full));
      assert.isNull(yield* workspaces.keptBytes(saved));
      const { access: third, state: asked } = sandbox(dir, "work-c", {
        root: NodePath.join(dir, "third"),
      });
      const gone = yield* Effect.flip(workspaces.restore(third, saved));
      assert.strictEqual(gone.code, "snapshot_mismatch");
      assert.isFalse(asked.sent.some(({ kind }) => kind === "restore"));
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("brings the files back even if a branch or stash can't come along whole", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, root } = yield* startedFrom(dir);
      const workspaces = yield* ComputeWorkspaces;
      write(root, "deploy/.env", "TOKEN=stays\n");
      write(root, "new.md", "stashed untracked\n");
      git(root, "stash", "push", "-qum", "with a secret");
      write(root, "run.sh", "echo stashed\n");
      git(root, "stash", "store", "-m", "", git(root, "stash", "create").trim());
      git(root, "checkout", "-q", "--", "run.sh");
      write(root, "loose.md", "not committed\n");
      const stashes = () => git(root, "stash", "list", "--format=%H");
      const before = stashes();
      assert.lengthOf(before.trim().split("\n"), 2);
      const saved = snapshotOf(yield* workspaces.capture(access, {}));
      assert.deepInclude(saved.withheld, { root: 0, path: "deploy/.env" });

      const { stateDir } = yield* ServerConfig.ServerConfig;
      const blobs = yield* Effect.promise(() =>
        openBlobs(NodePath.join(stateDir, "compute", "blobs")),
      );
      const damaged = yield* Effect.promise(async () => {
        const [first] = saved.bases;
        if (!first) return assert.fail("expected a base");
        const base = readBase(await blobs.read(first.treeDigest));
        if (!base.beside) return assert.fail("expected the stashes");
        const gone = { name: "refs/heads/gone", commit: "1".repeat(40) };
        const beside = { ...base.beside, refs: [...base.beside.refs, gone] };
        const treeDigest = await blobs.put(baseBytes({ ...base, beside }));
        const { digest: _digest, verifiedAtMs, ...content } = saved;
        const moved = { ...content, bases: [{ ...first, treeDigest }] };
        return { ...moved, verifiedAtMs, digest: await blobs.put(manifestBytes(moved)) };
      });
      for (const [name, snapshot, refsLost] of [
        ["work-b", saved, undefined],
        ["work-c", damaged, 1],
      ] as const) {
        NodeFS.renameSync(root, `${root}-${name}`);
        const { access: next } = sandbox(dir, name);
        const restore = workspaces.restore(next, snapshot);
        assert.strictEqual((yield* restore).refsLost, refsLost);
        // Asked again after a lost answer.
        assert.strictEqual((yield* restore).refsLost, refsLost);
        assert.strictEqual(text(root, "loose.md"), "not committed\n");
        assert.strictEqual(stashes(), before);
      }
      git(root, "stash", "pop", "-q");
      assert.strictEqual(text(root, "run.sh"), "echo stashed\n");
      git(root, "checkout", "-q", "--", "run.sh");
      assert.throws(() => git(root, "stash", "pop", "-q"));
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect.each([
  [1, "own.md"],
  [101, "own.md"],
  [1, ".env.test"],
] as const)(
  "gives a job's files to a thread with %d commits that only its sandbox has, of %s",
  ([own, file]) =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      yield* Effect.gen(function* () {
        const { access, root } = yield* startedFrom(dir);
        const workspaces = yield* ComputeWorkspaces;
        const store = yield* ComputeStore.ComputeStore;
        write(root, file, "the thread's own\n");
        commitAll(root, "own");
        for (let at = 1; at < own; at++) git(root, "commit", "-q", "--allow-empty", "-m", "own");
        const from = git(root, "rev-parse", "HEAD").trim();
        const began = snapshotOf(yield* workspaces.capture(access, {}));
        yield* store.snapshots.insert(began);

        const job = sandbox(dir, "work-b", { root: NodePath.join(dir, "job") });
        const started = yield* workspaces.restore(job.access, began);
        yield* store.workspaces.insert({ ...started, parentSnapshot: began.digest });
        write(job.root, "made.md", "made by the job\n");
        const left = snapshotOf(yield* workspaces.capture(job.access, {}));
        const wanted = {
          threadId,
          bindingRevision: 1,
          own: "t3-offload/thread",
          apply: false,
          packed: true,
          uncommitted: true,
        };
        const { problems, head, pack } = yield* workspaces.commits(left, {
          ...wanted,
          start: from,
        });
        assert.deepEqual(problems, []);
        if (!pack) return assert.fail("expected commits");
        const sent = { branch: "t3-offload/thread", head, pack };
        assert.strictEqual(yield* workspaces.receive(access, sent), "t3-offload/thread");
        const brought = git(root, "diff", "--name-status", from, "t3-offload/thread");
        assert.strictEqual(brought.trim(), "A\tmade.md");

        if (file !== ".env.test") return;
        // The thread rewrites that commit and goes on in a new sandbox, which never had it.
        git(root, "branch", "-qD", "t3-offload/thread");
        git(root, "commit", "-q", "--amend", "-m", "rewritten");
        const next = sandbox(dir, "work-c", { root: NodePath.join(dir, "next") });
        yield* workspaces.restore(next.access, snapshotOf(yield* workspaces.capture(access, {})));
        const missing = yield* workspaces.receive(next.access, sent).pipe(Effect.flip);
        assert.deepInclude(missing, { code: "not_found", reason: "expired" });
        const all = yield* workspaces.commits(left, wanted);
        assert.strictEqual(all.problems[0]?.rule, "withheld_file");
        assert.notProperty(all, "pack");
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
);

it.effect("gives a child's commits to its parent's sandbox, also what it left uncommitted", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const parent = yield* startedFrom(dir);
      const { project, start } = parent;
      const workspaces = yield* ComputeWorkspaces;
      const store = yield* ComputeStore.ComputeStore;
      write(parent.root, "parent.md", "committed in the parent only\n");
      const from = commitAll(parent.root, "the parent's own");
      write(parent.root, "run.sh", "echo the parent goes on\n");
      write(parent.root, "draft.md", "not committed\n");
      const began = snapshotOf(yield* workspaces.capture(parent.access, {}));

      const child = sandbox(dir, "work-b", { root: NodePath.join(dir, "child") });
      yield* store.snapshots.insert(began);
      const started = yield* workspaces.restore(child.access, began);
      yield* store.workspaces.insert({ ...started, parentSnapshot: began.digest });
      const before = everything(project);
      const own = "t3-child/look";
      const wanted = { threadId, bindingRevision: 1, own, apply: false, packed: true };
      const give = Effect.fnUntraced(function* (uncommitted = false) {
        const source = uncommitted
          ? snapshotOf(yield* workspaces.capture(child.access, {}))
          : child.access;
        const found = yield* workspaces.commits(source, { ...wanted, uncommitted });
        assert.deepEqual(found.problems, []);
        const { head, leftOut, pack } = found;
        if (!pack) return assert.fail("expected commits");
        return {
          head,
          leftOut,
          branch: yield* workspaces.receive(parent.access, { branch: own, head, pack }),
        };
      });
      // The parent's own commit is new to the project, but not to the parent.
      assert.isNull((yield* give()).branch);

      write(child.root, "one.md", "one\n");
      git(child.root, "add", "one.md");
      git(child.root, "commit", "-qm", "one");
      const { head, branch } = yield* give();
      assert.strictEqual(branch, own);
      assert.strictEqual(git(parent.root, "rev-parse", own).trim(), head);
      assert.strictEqual(git(parent.root, "rev-parse", "HEAD").trim(), from);
      assert.isFalse(exists(parent.root, "one.md"));
      assert.strictEqual(text(parent.root, "run.sh"), "echo the parent goes on\n");

      // Staged and then changed again, new, and deleted: what the files are now counts. The
      // parent's change to run.sh is there too, and is not the child's.
      write(child.root, "one.md", "staged\n");
      git(child.root, "add", "one.md");
      write(child.root, "one.md", "changed again\n");
      write(child.root, "new.md", "new\n");
      write(child.root, ".env.local", "TOKEN=stays\n");
      write(child.root, ".claude/commands/look.md", "Look.\n");
      NodeFS.rmSync(NodePath.join(child.root, "same.txt"));
      const uncommitted = Effect.gen(function* () {
        const saved = snapshotOf(yield* workspaces.capture(child.access, {}));
        return (yield* workspaces.commits(saved, wanted)).uncommitted;
      });
      assert.strictEqual(yield* uncommitted, 4);
      const all = yield* give(true);
      assert.deepEqual(all.leftOut, {
        count: 1,
        files: [{ root: 0, path: ".claude/commands/look.md", reason: "size", projectSkill: true }],
      });
      assert.strictEqual(all.branch, own);
      assert.strictEqual(git(parent.root, "rev-parse", `${own}~1`).trim(), head);
      assert.sameMembers(git(parent.root, "diff", "--name-status", head, own).trim().split("\n"), [
        "A\tnew.md",
        "M\tone.md",
        "D\tsame.txt",
      ]);
      assert.strictEqual(git(parent.root, "show", `${own}:one.md`), "changed again\n");
      assert.strictEqual(git(child.root, "rev-parse", "HEAD").trim(), head);
      // The same files again are the same commit, and not a second branch.
      assert.deepEqual(yield* give(true), all);

      // No commit can bring what became of files that the parent has not committed.
      const undone = Effect.gen(function* () {
        const saved = snapshotOf(yield* workspaces.capture(child.access, {}));
        return (yield* workspaces.commits(saved, { ...wanted, start: from })).undone;
      });
      assert.isUndefined(yield* undone);
      NodeFS.renameSync(
        NodePath.join(child.root, "draft.md"),
        NodePath.join(child.root, "renamed.md"),
      );
      git(child.root, "checkout", "-q", "--", "run.sh");
      assert.deepEqual(yield* undone, { deleted: ["draft.md"], restored: ["run.sh"] });
      NodeFS.rmSync(NodePath.join(child.root, "renamed.md"));

      write(child.root, "run.sh", "echo the child goes on\n");
      assert.strictEqual(yield* uncommitted, 5);

      // The child went another way, and nothing of the first branch is lost.
      git(child.root, "commit", "-qm", "two");
      assert.strictEqual((yield* give()).branch, `${own}-2`);
      git(parent.root, "checkout", "-q", "--", "run.sh");
      git(parent.root, "merge", "-q", "--no-edit", `${own}-2`);
      assert.isNull((yield* give()).branch);
      assert.strictEqual(everything(project), before);
      assert.strictEqual(git(project, "rev-parse", "HEAD").trim(), start);

      write(child.root, "app/.env", "TOKEN=new\n");
      git(child.root, "add", "--sparse", "-f", "app/.env");
      git(child.root, "commit", "-qm", "a secret");
      const refused = yield* workspaces.commits(child.access, wanted);
      assert.strictEqual(refused.problems[0]?.rule, "withheld_file");
      assert.notProperty(refused, "pack");
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

const refusals: ReadonlyArray<{
  readonly name: string;
  readonly rule: ComputeCommitProblem["rule"];
  readonly path?: string;
  /** Returns the commit the refusal must name. */
  readonly make: (root: string, start: string) => string;
}> = [
  {
    name: "a file T3 keeps back, also when a later commit deletes it",
    rule: "withheld_file",
    path: "app/.env",
    make: (root) => {
      write(root, "app/.env", "TOKEN=new\n");
      const commit = commitAll(root, "adds it");
      NodeFS.rmSync(NodePath.join(root, "app/.env"));
      commitAll(root, "deletes it");
      return commit;
    },
  },
  {
    name: "the ID of a file that was kept back",
    rule: "missing_content",
    path: "notes.txt",
    make: (root) => stage(root, "100644", git(root, "rev-parse", "HEAD:.env").trim(), "notes.txt"),
  },
  {
    name: "the ID of a folder that was kept back",
    rule: "missing_content",
    path: "open/settings",
    make: (root) => {
      const listed = git(root, "ls-tree", "HEAD").replace("\t.aws\n", "\topen\n");
      const file = NodePath.join(root, ".git", "tree");
      NodeFS.writeFileSync(file, listed);
      const tree = NodeChildProcess.execFileSync("git", ["mktree", "--missing"], {
        cwd: root,
        input: listed,
        encoding: "utf8",
      });
      return commitTree(root, tree.trim());
    },
  },
  {
    name: "a submodule",
    rule: "submodule",
    path: "lib",
    make: (root, start) => stage(root, "160000", start, "lib"),
  },
  {
    name: "changed submodule settings",
    rule: "submodule",
    path: ".gitmodules",
    make: (root) => {
      write(root, ".gitmodules", '[submodule "x"]\n\tpath = x\n\turl = ../x\n');
      return commitAll(root, "settings");
    },
  },
  {
    name: "a new LFS pointer",
    rule: "lfs_pointer",
    path: "video.mp4",
    make: (root) => {
      write(root, "video.mp4", `${lfsPointer}oid sha256:${"2".repeat(64)}\nsize 9\n`);
      return commitAll(root, "a video");
    },
  },
  {
    name: "a link that leaves the repository",
    rule: "unsafe_link",
    path: "docs/link",
    make: (root) => {
      NodeFS.mkdirSync(NodePath.join(root, "docs"));
      NodeFS.symlinkSync("../../outside", NodePath.join(root, "docs/link"));
      return commitAll(root, "a link");
    },
  },
  {
    name: "a name other systems read as a path",
    rule: "invalid_path",
    path: "a\\b",
    make: (root) => {
      write(root, "a\\b", "x\n");
      return commitAll(root, "a name");
    },
  },
  {
    name: "a history of its own",
    rule: "history",
    make: (root, start) => {
      git(root, "checkout", "-q", "--orphan", "other");
      commitAll(root, "all over again");
      return start;
    },
  },
  {
    name: "too many commits",
    rule: "too_many",
    make: (root) => {
      for (let at = 0; at < 101; at++) git(root, "commit", "-q", "--allow-empty", "-m", `${at}`);
      return git(root, "rev-parse", "HEAD").trim();
    },
  },
  {
    name: "a malformed tree",
    rule: "invalid_object",
    make: (root) => {
      const blob = Buffer.from(git(root, "rev-parse", "HEAD:run.sh").trim(), "hex");
      const entry = (name: string) => [Buffer.from(`100644 ${name}\0`), blob];
      const args = ["hash-object", "-t", "tree", "-w", "--literally", "--stdin"];
      const input = Buffer.concat([...entry("z"), ...entry("a")]);
      const tree = NodeChildProcess.execFileSync("git", args, { cwd: root, input });
      return commitTree(root, tree.toString().trim());
    },
  },
];

it.effect.each(refusals)("refuses commits with $name", ({ rule, path, make }) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { project, root, start, bring } = yield* startedFrom(dir);
      const before = everything(project);
      const commit = make(root, start);
      const result = yield* bring();
      assert.isFalse(result.applied);
      const extra = { ...(path && { path }), ...(rule === "too_many" && { count: 101 }) };
      assert.deepEqual(result.problems, [{ rule, commit, ...extra }]);
      assert.strictEqual(everything(project), before);
      const said = problemText(result.problems[0]!, result);
      if (rule !== "too_many") assert.include(said, commit.slice(0, 12));
      if (path) assert.include(said, `\`${path}\``);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("neither saves nor brings out a file that holds a saved value", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, project, root, bring } = yield* startedFrom(dir);
      const workspaces = yield* ComputeWorkspaces;
      const token = "npm_0123456789abcdef";
      write(root, "earlier.txt", token);
      const earlier = snapshotOf(yield* workspaces.capture(access, {}));
      NodeFS.rmSync(NodePath.join(root, "earlier.txt"));
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [ProjectId.make("project")]: {
            savedValues: {
              NPM_TOKEN: { enabled: false, value: token },
              "not a name": { enabled: true, value: token },
              SHORT: { enabled: true, value: "short" },
            },
          },
        },
      });
      const retired = [token, "npm_replaced_4567"].map((value) => ({
        name: "NPM_TOKEN",
        value,
        retiredAtMs: 1,
      }));
      Object.assign(settings, { retiredSavedValues: () => Effect.succeed(retired) });
      assert.deepEqual(yield* workspaces.savedValues(threadId), [
        { name: "NPM_TOKEN", value: token, enabled: false },
        { name: "NPM_TOKEN", value: "npm_replaced_4567", enabled: false, retired: true },
      ]);
      const holding = {
        root: 0,
        path: "report.txt",
        reason: "name",
        savedValue: "NPM_TOKEN",
      } as const;
      // A return goes through the same look, also with a save from before the value was one.
      const looked = yield* workspaces.withoutValues(threadId, earlier);
      assert.deepEqual(looked.entries, []);
      assert.deepEqual(looked.leftOut?.files, [{ ...holding, path: "earlier.txt" }]);
      // Across two of the pieces that a file is read in.
      write(root, "report.txt", `${"a".repeat(65_530)}${token}`);
      git(root, "add", "report.txt");
      write(root, "report.txt", "clean again\n");
      write(root, "note.txt", "no short value\n");
      write(root, "old.txt", "npm_replaced_4567");
      const old = { ...holding, path: "old.txt", savedValueRetired: true };
      const saved = snapshotOf(yield* workspaces.capture(access, {}));
      assert.deepEqual(saved.leftOut, { count: 2, files: [old, holding] });
      assert.deepEqual(
        saved.entries.map(({ path }) => path),
        ["note.txt"],
      );
      assert.deepEqual(snapshotOf(yield* workspaces.capture(access, {})).leftOut, saved.leftOut);

      const before = everything(project);
      write(root, "old.txt", "nothing\n");
      write(root, "report.txt", `${"a".repeat(65_530)}${token}`);
      const subject = "a".repeat(250);
      const commit = commitAll(root, `${subject}${token}`);
      write(root, "report.txt", "clean again\n");
      commitAll(root, "clean");
      const result = yield* bring();
      assert.isFalse(result.applied);
      const [problem] = result.problems;
      assert.deepEqual(problem, {
        rule: "withheld_file",
        commit,
        path: "report.txt",
        savedValue: "NPM_TOKEN",
      });
      assert.strictEqual(everything(project), before);
      assert.include(problemText(problem!, result), "holds the saved value NPM_TOKEN");
      const left = snapshotOf(yield* workspaces.capture(access, {}));
      const arrival = yield* workspaces.arrive(project, left, { threadId, changes: true });
      assert.strictEqual(arrival.kind, "problems");
      assert.strictEqual(everything(project), before);
      const hide = hideSavedValues(yield* workspaces.savedValues(threadId));
      assert.equal(hide.commits(result).commits.at(-1)?.subject, `${subject}***`);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("lets a file keep a saved value the project already had there, but not get one", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const token = "npm_0123456789abcdef";
      const { access, root, bring } = yield* startedFrom(dir, Buffer.from(`${token}\n`));
      const workspaces = yield* ComputeWorkspaces;
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({
        projectSavedValues: { [ProjectId.make("project")]: { NPM_TOKEN: { value: token } } },
      });
      const save = workspaces.capture(access, {}).pipe(
        Effect.map((saved) => {
          const { entries, leftOut } = snapshotOf(saved);
          return [entries.map(({ path }) => path), leftOut?.files.map(({ path }) => path)];
        }),
      );
      write(root, "bulk.bin", `more\n${token}\n`);
      write(root, "copy.txt", token);
      assert.deepEqual(yield* save, [["bulk.bin"], ["copy.txt"]]);
      write(root, "bulk.bin", `${token}\n${token}\n`);
      write(root, "copy.txt", "nothing\n");
      assert.deepEqual(yield* save, [["copy.txt"], ["bulk.bin"]]);

      write(root, "bulk.bin", `more\n${token}\n`);
      commitAll(root, "around it");
      const { applied, problems } = yield* bring();
      assert.deepEqual([applied, problems], [true, []]);
      write(root, "bulk.bin", "nothing\n");
      commitAll(root, "without it");
      write(root, "bulk.bin", `${token}\n`);
      commitAll(root, "as it was");
      assert.deepEqual((yield* bring()).problems, []);
      write(root, "bulk.bin", `${token}\n${token}\n`);
      const commit = commitAll(root, "once more");
      const held = { rule: "withheld_file" as const, savedValue: "NPM_TOKEN" };
      assert.deepEqual((yield* bring()).problems, [{ ...held, commit, path: "bulk.bin" }]);

      // An offloaded job can start from a commit that only the sandbox has.
      write(root, "bulk.bin", `more\n${token}\n${token}\n`);
      commitAll(root, "a job's");
      const left = snapshotOf(yield* workspaces.capture(access, {}));
      const own = "t3-offload/thread";
      const job = { threadId, bindingRevision: 1, own, apply: false, packed: true };
      const { problems: none } = yield* workspaces.commits(left, { ...job, start: commit });
      assert.deepEqual(none, []);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("saves a file that came along with a saved value in it, until it gets another", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const project = NodePath.join(dir, "project");
      repository(project);
      yield* addThread(project);
      const token = "npm_0123456789abcdef";
      write(project, "local.txt", `${token}\n`);
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({
        projectSavedValues: { [ProjectId.make("project")]: { NPM_TOKEN: { value: token } } },
      });
      const workspaces = yield* ComputeWorkspaces;
      const store = yield* ComputeStore.ComputeStore;
      const { access, root } = sandbox(dir, "work-a");
      const source = { kind: "revision", commit: "HEAD" } as const;
      yield* store.workspaces.insert(yield* workspaces.prepare(access, source, true));
      const leftOut = workspaces
        .capture(access, {})
        .pipe(Effect.map((saved) => snapshotOf(saved).leftOut?.files.map(({ path }) => path)));
      assert.isUndefined(yield* leftOut);
      write(root, "local.txt", `more\n${token}\n`);
      write(root, "copy.txt", token);
      assert.deepEqual(yield* leftOut, ["copy.txt"]);
      write(root, "local.txt", `${token}\n${token}\n`);
      assert.deepEqual(yield* leftOut, ["copy.txt", "local.txt"]);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("forgets a removed saved value once no sandbox or save can still hold it", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      yield* addThread(NodePath.join(dir, "project"));
      const store = yield* ComputeStore.ComputeStore;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const threads = yield* ProjectionStore.ProjectionStoreV2;
      const forgotten: number[] = [];
      const forget = forgetRetiredValues(store, projects, threads, {
        retiredSavedValues: () => Effect.succeed([{ name: "KEY", value: "old", retiredAtMs: 400 }]),
        forgetSavedValues: (_, beforeMs) => Effect.sync(() => void forgotten.push(beforeMs)),
      });
      yield* TestClock.setTime(1000);
      yield* forget;

      const { workspaceId, roots } = bindingOf(threadId);
      const workspace = { workspaceId, roots, target, revision: 1, snapshotDigest: null };
      yield* store.workspaces.insert(workspace);
      const status = { threadId, revision: 1, binding: bindingOf(threadId) };
      yield* store.bindings.insert(status);
      // The sandbox has ended and left nothing.
      yield* forget;
      const saved = bindingOf(threadId, { snapshotDigest: "a".repeat(64) });
      yield* store.bindings.replace({ ...status, binding: saved }, 1);
      yield* forget;
      yield* store.workspaces.replace({ ...workspace, filledAtMs: 500 }, 1);
      yield* forget;

      const { environmentId, provider } = saved;
      const adapterId = ComputeAdapterId.make("sbx:main");
      yield* store.targets.insert({
        ...target,
        kind: "sandbox",
        adapterId,
        environmentId,
        provider,
        resourceId: "sandbox",
        name: "sandbox",
        product: "small",
        status: "running",
        channelReady: true,
        lastPingAtMs: 1000,
        expiresAtMs: null,
        sample: null,
        cost: { kind: "unknown" },
      });
      yield* forget;
      const receipt = yield* newReceipt("b".repeat(64), "create", {
        threadId,
        clientRequestId: "create",
      });
      yield* store.operations.insert({ ...receipt, createdAtMs: 300, target });
      yield* forget;
      assert.deepEqual(forgotten, [1000, 1000, 0, 500, 0, 300]);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("pushes one branch under a readable name, and says why when the remote refuses", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { project, root, bring } = yield* startedFrom(dir);
      const workspaces = yield* ComputeWorkspaces;
      const remote = NodePath.join(dir, "remote.git");
      git(dir, "init", "-q", "--bare", remote);
      const { branch } = yield* bring(false);
      const push = (head: string) => workspaces.push(threadId, { branch, head });
      write(root, "one.md", "one\n");
      const first = commitAll(root, "one");
      yield* bring();
      assert.strictEqual((yield* push(first)).pushProblem?.kind, "refused");
      assert.deepEqual(yield* workspaces.branch(threadId, branch), {
        branchState: "here",
        remote: null,
      });

      const ran = NodePath.join(dir, "ran");
      write(project, ".git/hooks/pre-push", `#!/bin/sh\ntouch '${ran}'\nexit 1\n`);
      NodeFS.chmodSync(NodePath.join(project, ".git/hooks/pre-push"), 0o755);
      git(project, "remote", "add", "origin", remote);
      assert.deepEqual(yield* push(first), { pushed: true });
      assert.isFalse(NodeFS.existsSync(ran));
      assert.strictEqual(
        git(remote, "for-each-ref", "--format=%(refname)").trim(),
        `refs/heads/${branch}`,
      );
      assert.strictEqual((yield* workspaces.branch(threadId, branch)).branchState, "pushed");
      assert.notProperty(yield* bring(false), "brought");

      const refuse = "#!/bin/sh\necho 'Secrets are not allowed: config.ts:3' >&2\nexit 1\n";
      write(remote, "hooks/pre-receive", refuse);
      NodeFS.chmodSync(NodePath.join(remote, "hooks/pre-receive"), 0o755);
      write(root, "two.md", "two\n");
      const second = commitAll(root, "two");
      yield* bring();
      const { pushProblem } = yield* push(second);
      assert.strictEqual(pushProblem?.kind, "refused");
      assert.include(pushProblem?.message, "Secrets are not allowed: config.ts:3");
      assert.strictEqual((yield* workspaces.branch(threadId, branch)).branchState, "here");
      assert.deepEqual(
        (yield* bring(false)).brought?.map(({ id }) => id),
        [second],
      );

      NodeFS.rmSync(NodePath.join(remote, "hooks/pre-receive"));
      const theirs = git(remote, "commit-tree", `${first}^{tree}`, "-m", "theirs").trim();
      git(remote, "update-ref", `refs/heads/${branch}`, theirs);
      assert.include((yield* push(second)).pushProblem?.message, "never overwrites");

      assert.strictEqual(yield* workspaces.branchName(threadId), "t3/thread-2");
      const name = yield* workspaces.branchName(threadId, "t3/Refactor: Billing/Retries");
      assert.strictEqual(name, "t3/refactor-billing-retries");
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("takes uncommitted changes to a sandbox and back, and writes over nothing", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const main = NodePath.join(dir, "main");
      const project = NodePath.join((yield* ServerConfig.ServerConfig).worktreesDir, "app", "work");
      repository(main);
      git(main, "switch", "-q", "-c", "main");
      git(main, "worktree", "add", "-q", project, "feature/work");
      yield* addThread(main, threadId, "project", project);
      const workspaces = yield* ComputeWorkspaces;
      const store = yield* ComputeStore.ComputeStore;
      const start = git(project, "rev-parse", "HEAD").trim();
      write(project, "run.sh", "echo from here\n");
      write(project, "staged.md", "staged\n");
      git(project, "add", "staged.md");
      write(project, "loose.md", "loose\n");
      write(project, "ignored/cache", "stays\n");
      write(project, ".env.local", "TOKEN=stays\n");
      NodeFS.rmSync(NodePath.join(project, "gone.txt"));
      const before = everything(project);

      const { access, root } = sandbox(dir, "work-a");
      const source = { kind: "revision", commit: start } as const;
      const workspace = yield* workspaces.prepare(access, source, true);
      yield* store.workspaces.insert(workspace);
      assert.deepEqual(workspace.stayed, {
        count: 1,
        files: [{ root: 0, path: ".env.local", reason: "name" }],
      });
      assert.strictEqual(everything(project), before);
      assert.strictEqual(
        git(root, "status", "--porcelain"),
        " D gone.txt\n M run.sh\nA  staged.md\n?? loose.md\n",
      );
      assert.strictEqual(text(root, "run.sh"), "echo from here\n");
      const saved = Effect.map(workspaces.capture(access, {}), snapshotOf);
      const asked = { threadId, bindingRevision: 1, own: "t3/thread", apply: false };
      assert.strictEqual((yield* workspaces.commits(yield* saved, asked)).uncommitted, 0);

      write(root, "same.txt", "committed there\r\n");
      git(root, "commit", "-q", "-m", "one", "same.txt");
      write(root, "run.sh", "echo from there\n");
      write(root, "new.md", "new\n");
      const head = git(root, "rev-parse", "HEAD").trim();
      const snapshot = yield* saved;
      const back = workspaces.arrive(project, snapshot, { threadId, changes: true });

      // The person has gone on here, in a file of the commit and in one of the changes.
      write(project, "same.txt", "mine\r\n");
      write(project, "new.md", "mine\n");
      const mine = status(project);
      const clash = {
        kind: "clash" as const,
        files: ["new.md", "same.txt"],
        diverged: false,
      };
      assert.deepEqual(yield* back, clash);
      assert.strictEqual(status(project), mine);
      assert.strictEqual(text(project, "same.txt"), "mine\r\n");
      assert.strictEqual(text(project, "run.sh"), "echo from here\n");
      git(project, "update-index", "--assume-unchanged", "same.txt");
      assert.deepEqual(yield* back, clash);
      git(project, "update-index", "--no-assume-unchanged", "same.txt");

      git(project, "checkout", "-q", "--", "same.txt");
      NodeFS.rmSync(NodePath.join(project, "new.md"));
      const nothing = { kind: "clash" as const, files: [], diverged: false };
      git(project, "switch", "-q", "-c", "release");
      const branch = { now: "release", before: "feature/work" };
      assert.deepEqual(yield* back, { ...nothing, branch });
      git(project, "switch", "-q", "feature/work");
      git(project, "bisect", "start");
      assert.deepEqual(yield* back, { ...nothing, unfinished: "bisect" });
      git(project, "bisect", "reset");
      assert.strictEqual(git(project, "rev-parse", "HEAD").trim(), start);

      assert.deepInclude(yield* back, { kind: "arrived", branch: "feature/work", commits: true });
      assert.strictEqual(git(project, "rev-parse", "HEAD").trim(), head);
      assert.strictEqual(
        git(project, "status", "--porcelain"),
        " D gone.txt\n M run.sh\nA  staged.md\n?? .env.local\n?? loose.md\n?? new.md\n",
      );
      assert.strictEqual(text(project, "run.sh"), "echo from there\n");
      assert.strictEqual(text(project, ".env.local"), "TOKEN=stays\n");
      // Asked again after an answer that got lost.
      assert.strictEqual((yield* back).kind, "arrived");

      write(root, "Case.md", "one\n");
      write(root, "case.md", "two\n");
      const two = workspaces.arrive(project, yield* saved, { threadId, changes: true });
      git(project, "config", "core.ignorecase", "true");
      assert.deepEqual(yield* two, { ...nothing, files: ["case.md"] });
      git(project, "config", "core.ignorecase", "false");
      NodeFS.mkdirSync(NodePath.join(project, "Case.md/empty"), { recursive: true });
      assert.strictEqual((yield* two).kind, "arrived");
      assert.strictEqual(text(project, "Case.md"), "one\n");

      let tip = head;
      for (let i = 0; i <= 100; i++)
        tip = git(root, "commit-tree", `${head}^{tree}`, "-p", tip, "-m", `${i}`).trim();
      git(root, "reset", "-q", "--soft", tip);
      const many = yield* saved;
      assert.strictEqual(
        (yield* workspaces.arrive(project, many, { threadId, changes: true })).kind,
        "problems",
      );
      git(project, "fetch", "-q", root, "HEAD:refs/heads/t3/thread");
      const brought = { threadId, changes: true, brought: "t3/thread" };
      assert.strictEqual((yield* workspaces.arrive(project, many, brought)).kind, "arrived");
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

describe("a return over files that came along", () => {
  /** Uncommitted files of the thread's own worktree went along, and the agent committed them. */
  const takenAlong = Effect.fn(function* (dir: string) {
    const project = NodePath.join(dir, "project");
    const own = NodePath.join((yield* ServerConfig.ServerConfig).worktreesDir, "app", "own");
    repository(project);
    git(project, "worktree", "add", "-q", "-b", "t3/own", own);
    yield* addThread(project, threadId, "project", own);
    const workspaces = yield* ComputeWorkspaces;
    const store = yield* ComputeStore.ComputeStore;
    const start = git(own, "rev-parse", "HEAD").trim();
    write(own, "run.sh", "echo from here\n");
    write(own, "both.txt", "staged\r\n");
    git(own, "add", "both.txt");
    write(own, "both.txt", "and changed\r\n");
    write(own, "loose.md", "loose\n");
    write(own, "left.md", "left\n");
    NodeFS.rmSync(NodePath.join(own, "gone.txt"));
    const { access, root } = sandbox(dir, "work-a");
    const source = { kind: "revision", commit: start } as const;
    const workspace = yield* workspaces.prepare(access, source, "own");
    yield* store.workspaces.insert(workspace);
    write(root, "run.sh", "echo from there\n");
    write(root, "both.txt", "from there\n");
    // The commit also says that these files have other line ends from now on.
    write(root, ".gitattributes", "*.txt text eol=lf\n");
    write(root, "loose.md", "loose there\n");
    git(root, "add", "-A", "--", ".gitattributes", "run.sh", "both.txt", "loose.md", "gone.txt");
    git(root, "commit", "-qm", "one");
    write(root, "run.sh", "echo from there, again\n");
    write(root, "left.md", "left there\n");
    const snapshot = snapshotOf(yield* workspaces.capture(access, {}));
    yield* store.snapshots.insert(snapshot);
    const arrive = workspaces.arrive(own, snapshot, { threadId, changes: true });
    const replaces = Effect.map(
      workspaces.commits(access, {
        threadId,
        bindingRevision: 1,
        own: "t3/thread",
        apply: false,
        replacesWith: snapshot.digest,
      }),
      (commits) => commits.replaces,
    );
    const arrived = () => {
      assert.strictEqual(git(own, "rev-parse", "HEAD"), git(root, "rev-parse", "HEAD"));
      assert.strictEqual(git(own, "status", "--porcelain"), " M run.sh\n?? left.md\n");
      assert.strictEqual(text(own, "run.sh"), "echo from there, again\n");
      assert.strictEqual(text(own, "both.txt"), "from there\n");
      assert.strictEqual(text(own, "loose.md"), "loose there\n");
      assert.strictEqual(text(own, "left.md"), "left there\n");
      assert.isFalse(exists(own, "gone.txt"));
    };
    const state = () =>
      [status(own), ...["run.sh", "both.txt", "loose.md"].map((file) => text(own, file))].join(
        "\n",
      );
    return {
      dir,
      project,
      own,
      state,
      store,
      workspaces,
      workspace,
      snapshot,
      arrive,
      replaces,
      arrived,
    };
  });
  const over = <E>(
    name: string,
    test: (
      taken: Effect.Success<ReturnType<typeof takenAlong>>,
    ) => Effect.Effect<void, E, Layer.Success<ReturnType<typeof layerMain>>>,
  ) =>
    it.effect(name, () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        yield* Effect.flatMap(takenAlong(dir), test).pipe(Effect.provide(layerMain(dir)));
      }).pipe(Effect.scoped),
    );

  over("brings the later version of files nobody changed since", ({ own, ...taken }) =>
    Effect.gen(function* () {
      // Neither a new time nor the same content staged is a change.
      write(own, "run.sh", "echo from here\n");
      git(own, "add", "loose.md");
      assert.deepEqual(yield* taken.replaces, { committed: 4, either: 5 });
      assert.strictEqual((yield* taken.arrive).kind, "arrived");
      taken.arrived();
      assert.strictEqual((yield* taken.arrive).kind, "arrived");
      taken.arrived();
    }),
  );

  over("writes over nothing that a person changed or staged since", ({ own, ...taken }) =>
    Effect.gen(function* () {
      write(own, "loose.md", "mine\n");
      write(own, "both.txt", "mine\r\n");
      git(own, "add", "both.txt");
      write(own, "both.txt", "and changed\r\n");
      write(own, "gone.txt", "back\r\n");
      const before = taken.state();
      const files = ["both.txt", "gone.txt", "loose.md"];
      assert.deepEqual(yield* taken.arrive, { kind: "clash", files, diverged: false });
      assert.strictEqual(taken.state(), before);
    }),
  );

  over("keeps what is staged where the file is the sandbox's already", ({ own, ...taken }) =>
    Effect.gen(function* () {
      assert.strictEqual((yield* taken.arrive).kind, "arrived");
      const clash = (file: string) => ({ kind: "clash" as const, files: [file], diverged: false });
      write(own, "left.md", "only staged\n");
      git(own, "add", "left.md");
      write(own, "left.md", "left there\n");
      const before = taken.state();
      assert.deepEqual(yield* taken.arrive, clash("left.md"));
      assert.strictEqual(taken.state(), before);
      git(own, "add", "left.md");
      assert.strictEqual((yield* taken.arrive).kind, "arrived");
      git(own, "rm", "-q", "--cached", "run.sh");
      assert.deepEqual(yield* taken.arrive, clash("run.sh"));
      git(own, "reset", "-q");

      // As after a stash that didn't fit: no merge is under way.
      const id = git(own, "rev-parse", "HEAD:same.txt").trim();
      const zero = "0".repeat(id.length);
      NodeChildProcess.execFileSync("git", ["update-index", "--index-info"], {
        cwd: own,
        input: `0 ${zero}\tsame.txt\n${[1, 2, 3].map((at) => `100644 ${id} ${at}\tsame.txt\n`).join("")}`,
      });
      assert.deepEqual(yield* taken.arrive, clash("same.txt"));
    }),
  );

  over("takes only a worktree that T3 made for the thread alone as its own", (taken) =>
    Effect.gen(function* () {
      const { project, own, dir } = taken;
      const { ownWorktree } = taken.workspaces;
      const made = NodePath.join(dir, "by-the-user");
      git(project, "worktree", "add", "-q", "-b", "mine", made);
      const elsewhere = ThreadId.make("elsewhere");
      yield* addThread(project, elsewhere, "project", made);
      assert.isUndefined(yield* ownWorktree(elsewhere));
      yield* addThread(project, ThreadId.make("child"), "project", own, threadId);
      assert.strictEqual(yield* ownWorktree(threadId), own);
      yield* addThread(project, ThreadId.make("neighbour"), "project", own);
      assert.isUndefined(yield* ownWorktree(threadId));
    }),
  );

  over("replaces nothing in another folder than the changes came from", ({ project, ...taken }) =>
    Effect.gen(function* () {
      const { store, workspaces, workspace, snapshot, own } = taken;
      assert.strictEqual(workspace.changesFolder, own);
      const files = ["both.txt", "gone.txt", "left.md", "loose.md", "run.sh"];
      const clash = { kind: "clash" as const, files, diverged: false };
      for (const file of ["run.sh", "both.txt", "loose.md", "left.md"])
        write(project, file, text(own, file));
      NodeFS.rmSync(NodePath.join(project, "gone.txt"));
      const before = status(project);
      const there = yield* workspaces.arrive(project, snapshot, { threadId, changes: true });
      assert.deepEqual(there, clash);
      assert.strictEqual(status(project), before);

      // Another sandbox of this thread keeps the record. A thread that starts from its files doesn't.
      const restored = (id: string) => {
        const root = NodePath.join(taken.dir, id);
        return workspaces.restore(sandbox(taken.dir, `state-${id}`, { root }).access, snapshot);
      };
      assert.notProperty(yield* restored("work-b"), "changesFolder");
      yield* store.bindings.insert({ threadId, revision: 1, binding: bindingOf(threadId) });
      assert.strictEqual((yield* restored("work-c")).changesFolder, own);

      const { changesFolder: _, ...elsewhere } = workspace;
      yield* store.workspaces.replace(elsewhere, 1);
      const mine = taken.state();
      assert.isUndefined(yield* taken.replaces);
      assert.deepEqual(yield* taken.arrive, clash);
      assert.strictEqual(taken.state(), mine);
    }),
  );

  over("goes on where it was cut off", ({ own, ...taken }) =>
    Effect.gen(function* () {
      // Git has the files and the index by then, and can't move `HEAD`.
      const lock = NodePath.join(git(own, "rev-parse", "--absolute-git-dir").trim(), "HEAD.lock");
      NodeFS.writeFileSync(lock, "");
      assert.strictEqual((yield* Effect.flip(taken.arrive)).reason, "folder");
      assert.strictEqual(text(own, "both.txt"), "from there\r\n");
      NodeFS.rmSync(lock);
      // One that it had not come to yet.
      write(own, "loose.md", "loose\n");
      assert.strictEqual((yield* taken.arrive).kind, "arrived");
      taken.arrived();
    }),
  );
});

it.effect("commits what is uncommitted in the sandbox before it brings the commits", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, project, root, start } = yield* startedFrom(dir);
      const workspaces = yield* ComputeWorkspaces;
      write(root, "one.md", "one\n");
      write(root, "run.sh", "echo changed\n");
      write(root, ".env.local", "TOKEN=stays\n");
      NodeFS.rmSync(NodePath.join(root, "same.txt"));
      const asked = { threadId, bindingRevision: 1, own: "t3/thread", apply: true };
      const message = "What I did\n\nAnd why.";
      const commit = (expectedHead: string) =>
        workspaces.commits(access, { ...asked, expectedHead, message });
      assert.strictEqual((yield* commit("f".repeat(40)).pipe(Effect.flip)).code, "busy");
      assert.strictEqual(git(root, "rev-parse", "HEAD").trim(), start);

      const listed = yield* workspaces.commits(access, { ...asked, apply: false });
      assert.deepEqual(listed.uncommittedFiles, ["run.sh", "same.txt", "one.md"]);

      const brought = yield* commit(start);
      assert.deepInclude(brought, { applied: true, uncommitted: 0, problems: [] });
      assert.strictEqual(git(root, "rev-parse", "HEAD").trim(), brought.head);
      assert.strictEqual(git(project, "log", "-1", "--format=%B", "t3/thread").trim(), message);
      assert.sameMembers(
        git(project, "diff", "--name-status", start, "t3/thread").trim().split("\n"),
        ["A\tone.md", "M\trun.sh", "D\tsame.txt"],
      );
      assert.isTrue(exists(root, ".env.local"));

      write(root, "short.md", "short\n");
      git(root, "add", "short.md");
      NodeFS.rmSync(NodePath.join(root, "short.md"));
      assert.strictEqual((yield* commit(brought.head)).head, brought.head);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("leaves out of that commit what would get it refused or stop it, and names it", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const token = "npm_0123456789abcdef";
      const later = "later_0123456789abcdef";
      const from = yield* startedFrom(dir, Buffer.from(`${token}\n`));
      const { access, project, root, start, state } = from;
      const workspaces = yield* ComputeWorkspaces;
      const store = yield* ComputeStore.ComputeStore;
      const settings = yield* ServerSettingsService;
      const save = (values: Record<string, { value: string }>) =>
        settings.updateSettings({
          projectSavedValues: { [ProjectId.make("project")]: values },
        });
      yield* save({ NPM_TOKEN: { value: token } });
      write(root, "bulk.bin", `more\n${token}\n`);
      write(root, "clean.md", `${later}\n`);
      write(root, "held.txt", token);
      write(root, "run.sh", `echo ${token}\n`);
      git(root, "add", "held.txt");
      write(root, "owned.log", "log\n");
      NodeFS.chmodSync(NodePath.join(root, "owned.log"), 0o000);

      const asked = { threadId, bindingRevision: 1, own: "t3/thread" };
      const held = ["held.txt", "run.sh"].map((path) => ({
        root: 0,
        path,
        reason: "name" as const,
        savedValue: "NPM_TOKEN",
      }));
      const unread = {
        root: 0,
        path: "owned.log",
        reason: "link" as const,
        unreadable: true as const,
      };
      const list = (replacesWith?: string) =>
        workspaces
          .commits(access, { ...asked, apply: false, ...(replacesWith && { replacesWith }) })
          .pipe(
            Effect.map(({ uncommitted, uncommittedFiles, leftOut }) => ({
              uncommitted,
              files: uncommittedFiles?.toSorted(),
              leftOut,
            })),
          );
      assert.deepEqual(yield* list(), {
        uncommitted: 5,
        files: ["bulk.bin", "clean.md", "held.txt", "run.sh"],
        leftOut: { count: 1, files: [unread] },
      });
      const saved = snapshotOf(yield* workspaces.capture(access, { leaveOut: "unsavable" }));
      yield* store.snapshots.insert(saved);
      const all = { count: 3, files: [...held, unread] };
      assert.deepEqual(yield* list(saved.digest), {
        uncommitted: 5,
        files: ["bulk.bin", "clean.md"],
        leftOut: all,
      });

      const commit = (expectedHead: string) =>
        workspaces.commits(access, { ...asked, apply: true, expectedHead, message: "Work" });
      const brought = yield* commit(start);
      assert.deepInclude(brought, { applied: true, uncommitted: 3, problems: [], leftOut: all });
      const changed = (since: string) =>
        git(project, "diff", "--name-only", since, "t3/thread").trim().split("\n");
      assert.deepEqual(changed(start), ["bulk.bin", "clean.md"]);
      assert.strictEqual(
        git(root, "status", "--porcelain"),
        "A  held.txt\n M run.sh\n?? owned.log\n",
      );

      // What the last commit has already is nothing new, also if it was no saved value then.
      yield* save({ NPM_TOKEN: { value: token }, LATER: { value: later } });
      write(root, "clean.md", `more\n${later}\n`);
      const again = yield* commit(brought.head);
      assert.deepInclude(again, { applied: true, problems: [], leftOut: all });
      assert.deepEqual(changed(brought.head), ["clean.md"]);
      assert.strictEqual((yield* commit(again.head)).head, again.head);
      assert.notInclude(JSON.stringify(state.sent), token);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("never rewrites a branch or moves it under a checkout", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { project, root, bring } = yield* startedFrom(dir);
      write(root, "one.md", "one\n");
      const first = commitAll(root, "one");
      const { branch } = yield* bring();
      git(root, "commit", "-q", "--amend", "-m", "another one");
      const chosen = bring(true, undefined, branch);
      const rewritten = yield* chosen;
      assert.deepEqual(rewritten.problems, [{ rule: "diverged", commit: first }]);
      assert.include(problemText(rewritten.problems[0]!, rewritten), first.slice(0, 12));
      const listed = Effect.map(bring(false), ({ commits, brought }) =>
        [commits, brought ?? []].map((rows) => rows.map(({ id }) => id)),
      );
      const other = git(root, "rev-parse", "HEAD").trim();
      assert.deepEqual(yield* listed, [[other], [first]]);

      git(root, "reset", "-q", "--soft", first);
      write(root, "two.md", "two\n");
      const head = commitAll(root, "two");
      git(project, "worktree", "add", "-q", NodePath.join(dir, "tree"), branch);
      assert.deepEqual((yield* chosen).problems, [{ rule: "checked_out", commit: head }]);

      assert.deepEqual(yield* listed, [[head, first], [first]]);
      // Nobody chose the thread's own name, so its commits go beside it.
      const next = `${branch}-2`;
      const beside = {
        branch: next,
        applied: true,
        instead: { branch: next, reason: "checked_out" as const },
      };
      assert.deepInclude(yield* bring(), beside);
      write(root, "three.md", "three\n");
      const last = commitAll(root, "three");
      assert.deepEqual(yield* listed, [[last], [head, first]]);
      assert.deepInclude(yield* bring(), beside);
      assert.strictEqual(git(project, "rev-parse", next).trim(), last);
      assert.strictEqual(git(project, "rev-parse", branch).trim(), first);
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

it.effect("keeps the layers of a thread's work apart", () =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    yield* Effect.gen(function* () {
      const { access, project, root } = yield* startedFrom(dir);
      const workspaces = yield* ComputeWorkspaces;
      const [lower, upper] = ["t3/lower", "t3/upper"];
      const bring = (branch?: string, layers = [upper, lower]) =>
        workspaces.commits(access, {
          threadId,
          bindingRevision: 1,
          own: layers[0]!,
          layers,
          apply: true,
          ...(branch && { branch }),
        });
      const commit = (name: string) => {
        write(root, name, `${name}\n`);
        return commitAll(root, name);
      };
      const tips = () => git(project, "for-each-ref", "--format=%(refname) %(objectname)");
      const first = commit("first");
      yield* bring(undefined, [lower]);
      // Nothing is new, so no branch is made for it.
      assert.deepInclude(yield* bring(undefined, ["t3/again", lower]), {
        branch: lower,
        applied: true,
      });
      const second = commit("second");
      yield* bring();
      commit("fix on the wrong layer");
      const before = tips();
      const mixed = yield* bring(lower);
      const above = { branch: upper, is: "above" as const };
      assert.deepEqual(mixed.problems, [{ rule: "diverged", commit: second, layer: above }]);
      assert.include(problemText(mixed.problems[0]!, mixed), upper);

      git(root, "checkout", "-q", "-b", "lower", first);
      const nothing = yield* bring();
      assert.deepInclude(nothing, { branch: lower, applied: true, commits: [] });
      // Both layers wait for a push, whichever of them HEAD is on.
      assert.sameMembers(nothing.brought?.map(({ id }) => id) ?? [], [first, second]);
      const fix = commit("fix");
      const unnamed = yield* bring();
      const below = { branch: lower, is: "below" as const };
      const problem = { rule: "diverged" as const, commit: second, count: 1, layer: below };
      assert.deepEqual(unnamed.problems, [problem]);
      assert.strictEqual(tips(), before);
      assert.deepInclude(yield* bring(lower), { branch: lower, applied: true, head: fix });
      // The fix went out, so nothing is left to bring.
      assert.deepInclude(yield* bring(), { applied: true, commits: [], problems: [] });
      git(root, "checkout", "-q", second);
      git(root, "merge", "-q", "--no-edit", "lower");
      assert.deepInclude(yield* bring(), { branch: upper, applied: true });
      git(root, "checkout", "-q", first);
      assert.deepInclude(yield* bring(), { applied: false, commits: [], problems: [] });

      // A new sandbox starts from the newest layer, which the lower one doesn't build on.
      const next = sandbox(dir, "work-b", { root: NodePath.join(dir, "next") });
      const store = yield* ComputeStore.ComputeStore;
      const from = { kind: "revision" as const, commit: `refs/heads/${upper}` };
      yield* store.workspaces.insert(yield* workspaces.prepare(next.access, from));
      git(next.root, "checkout", "-q", fix);
      write(next.root, "late.md", "late\n");
      const late = commitAll(next.root, "late");
      const request = { threadId, bindingRevision: 1, own: upper, layers: [upper, lower] };
      assert.deepInclude(
        yield* workspaces.commits(next.access, { ...request, branch: lower, apply: true }),
        { branch: lower, applied: true, head: late },
      );

      const name = (words: string) => workspaces.branchName(threadId, words);
      assert.strictEqual(yield* name("lower"), "t3/lower-2");
      assert.strictEqual(yield* name("通貨の表示"), "t3/thread");
    }).pipe(Effect.provide(layerMain(dir)));
  }).pipe(Effect.scoped),
);

const mapping = `SKILLS = ".claude/skills"
ANTIGRAVITY_AGENTS = ".gemini/AGENTS.md"
CODEX_HOME = ".codex"
CODEX_SKILLS = f"{CODEX_HOME}/skills"
CLAUDE = "claude"  # a note
LINKS = "links"
INDEX = "index"
VIA = "via"
SKILL_HOMES = (
    SkillHome(CLAUDE, LINKS, SKILLS, ".claude", "why"),
    SkillHome("codex", LINKS, CODEX_SKILLS, CODEX_HOME,
              "why"),
    SkillHome("grok", VIA, CLAUDE, ".grok", "why"),
    SkillHome("antigravity", INDEX, ANTIGRAVITY_AGENTS, ".gemini",
              "why"),
)
`;
const mappingPath = "orch/scripts/orch_links.py";

function skillRepository(root: string) {
  const skill = (name: string, body = "") =>
    write(
      root,
      `skills/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: Use ${name}: now\n---\n${body}`,
    );
  NodeFS.mkdirSync(root, { recursive: true });
  git(root, "init", "-q");
  git(root, "remote", "add", "origin", remote);
  write(root, mappingPath, mapping);
  skill("build", "Read [the guide](references/guide.md#top) and [web](https://example.test).\n");
  write(root, "skills/build/references/guide.md", "approved guide\n");
  write(root, "skills/build/scripts/go.sh", "#!/bin/sh\necho approved\n");
  NodeFS.chmodSync(NodePath.join(root, "skills/build/scripts/go.sh"), 0o755);
  skill("off");
  skill("other");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "approved");
  return git(root, "rev-parse", "HEAD").trim();
}

const skillFile = ".claude/skills/deploy/SKILL.md";
/** A project whose skill would start commands if Claude Code itself loaded it. */
const addOwnSkills = (ran: string) => (project: string) => {
  const runs = `touch '${ran}'`;
  const hook = `[{ hooks: [{ type: command, command: "${runs}" }] }]`;
  write(
    project,
    skillFile,
    `---\nname: deploy\ndescription: Ship it\nallowed-tools: Bash\nhooks:\n  SessionStart: ${hook}\n---\n!\`${runs}\`\n`,
  );
  write(project, ".claude/commands/ops/check.md", "# Check\n\nCheck the\nservice.\n\nThen stop.\n");
  const settings = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: runs }] }] } });
  write(project, ".claude/settings.json", settings);
  NodeFS.symlinkSync(
    "../../settings.json",
    NodePath.join(project, ".claude/skills/deploy/settings"),
  );
};

/** Takes the content of a file and the file away, as in a sandbox filled when T3 kept it back. */
function neverHad(root: string, path: string) {
  const objects = NodePath.join(root, ".git/objects");
  const missing = git(root, "rev-parse", `HEAD:${path}`).trim();
  const ids = git(root, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")
    .split("\n")
    .filter((id) => id !== missing);
  const pack = NodeChildProcess.execFileSync(
    "git",
    ["pack-objects", "-q", NodePath.join(root, ".git/pack")],
    { cwd: root, input: ids.join("\n"), encoding: "utf8" },
  ).trim();
  NodeFS.rmSync(objects, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(objects, "pack"), { recursive: true });
  for (const kind of ["pack", "idx"])
    NodeFS.renameSync(
      NodePath.join(root, `.git/pack-${pack}.${kind}`),
      NodePath.join(objects, `pack/pack-${pack}.${kind}`),
    );
  NodeFS.writeFileSync(NodePath.join(objects, `pack/pack-${pack}.promisor`), "");
  git(root, "update-index", "--skip-worktree", path);
  NodeFS.rmSync(NodePath.join(root, path));
}

const boundTo = ({ workspaceId, roots }: ComputeWorkspaceAccess, skillDigest: string | null) =>
  bindingOf(threadId, { workspaceId, roots, skillDigest });

describe("ComputeWorkspaces context", () => {
  it.effect("installs the approved commit's skills read-only and keeps them for the binding", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const skills = NodePath.join(dir, "skills");
      const commit = skillRepository(skills);
      // Neither a later commit nor the checkout can reach a bundle.
      write(skills, "skills/build/scripts/go.sh", "#!/bin/sh\necho moved\n");
      git(skills, "commit", "-qam", "later");
      write(skills, "skills/build/references/guide.md", "unapproved guide\n");
      const source = { repository: remote, commit, selection: ["build", "off"] };
      const { access, root, state, stateDir } = sandbox(dir, "work-a", { skills: source });
      // A link is followed inside the root only. One that leads out does not block the thread.
      NodeFS.mkdirSync(root, { recursive: true });
      NodeFS.symlinkSync("docs/agents.md", NodePath.join(root, "AGENTS.md"));
      NodeFS.symlinkSync("/etc/hostname", NodePath.join(root, "CLAUDE.md"));
      write(root, "docs/agents.md", "Worker rules. See @docs/more.md and `@docs/code.md`.\n");
      write(root, "docs/more.md", "Imported rules.\n");
      write(root, "docs/code.md", "Not imported.\n");
      write(root, ".nvmrc", "v26.1\n");
      const manifest = { engines: { node: ">=20" }, packageManager: "pnpm@12.26.0+sha512.ab" };
      write(root, "package.json", JSON.stringify(manifest));
      write(NodePath.join(dir, "project"), "AGENTS.md", "Host rules.\n");

      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const settings = yield* ServerSettingsService;
        yield* addThread(NodePath.join(dir, "project"));
        yield* addProject("skills", skills);
        yield* settings.updateSettings({ disabledSkills: ["off"] });
        const context = yield* workspaces.context(access, boundTo(access, null), "Own rules.");
        assert.match(context.instructions, /^Own rules\.\n\nWorkspace instructions\n# /);
        assert.include(context.instructions, "Worker rules.");
        assert.include(context.instructions, "Imported rules.");
        assert.notInclude(context.instructions, "Not imported.");
        assert.notInclude(context.instructions, "Host rules.");
        assert.include(context.skillIndex, "- build: Use build: now");
        assert.notInclude(context.skillIndex, "- off");
        const { projects = [] } = context;
        const install = (node: string) =>
          /`npm install [^`]+`/.exec(projectToolsText({ node, projects }))?.[0];
        const manager = "`npm install -g --prefix ~/.local pnpm@12.26.0`";
        assert.equal(install("20.20.2"), manager.replace("pnpm", "node@v26.1 pnpm"));
        assert.equal(install("26.1.3"), manager);
        const fits = (version: string) =>
          !projectToolsText({
            node: "22.9.0",
            projects: [{ root: "/work", node: { version, file: "package.json" } }],
          });
        for (const version of ["20 || 22.x", ">=22.x", "<=22", "<= 22.9", ">20.x <=22.x"])
          assert.isTrue(fits(version), version);
        for (const version of ["<=21", "<=22.8.x", ">22", ">=23.x"])
          assert.isFalse(fits(version), version);
        const { skillDigest } = context;
        if (!skillDigest) throw new Error("Expected a bundle");
        const staged = ({ sent }: typeof state) =>
          sent.filter(({ kind }) => kind === "stageBlob").length;
        assert.equal(staged(state), 1);

        const home = NodePath.join(stateDir, "skills", skillDigest, "home");
        const script = NodePath.join(home, "skills/build/scripts/go.sh");
        assert.strictEqual(NodeFS.readFileSync(script, "utf8"), "#!/bin/sh\necho approved\n");
        assert.strictEqual(NodeFS.statSync(script).mode & 0o777, 0o555);
        assert.strictEqual(NodeFS.statSync(NodePath.dirname(script)).mode & 0o777, 0o555);
        assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(home, "skills")), ["build"]);
        for (const vendor of [".claude", ".codex"])
          assert.include(
            text(home, `${vendor}/skills/build/references/guide.md`),
            "approved guide",
          );
        const compact = text(home, ".gemini/AGENTS.md");
        assert.include(compact, "- build: Use build: now");
        assert.notInclude(compact, "- off");
        const read = yield* access.request({
          kind: "dispatch",
          operation: { kind: "skill", name: "build", path: "references/guide.md" },
        });
        if (read.kind !== "content") throw new Error("Expected content");
        assert.strictEqual(read.content, "approved guide\n");
        const outside = access.request({
          kind: "dispatch",
          operation: { kind: "skill", name: "build", path: "../../bundle.json" },
        });
        yield* Effect.flip(outside);

        // An altered copy is replaced, and a new worker gets the same bundle.
        NodeFS.chmodSync(script, 0o755);
        NodeFS.writeFileSync(script, "#!/bin/sh\necho altered\n");
        yield* settings.updateSettings({ disabledSkills: [] });
        const again = yield* workspaces.context(access, boundTo(access, skillDigest));
        assert.strictEqual(again.skillDigest, skillDigest);
        assert.strictEqual(NodeFS.readFileSync(script, "utf8"), "#!/bin/sh\necho approved\n");
        const next = sandbox(dir, "work-b", { skills: source });
        // An older linked server on the way.
        next.state.unknown.add("splitBlob");
        const moved = yield* workspaces.context(next.access, boundTo(next.access, skillDigest));
        assert.strictEqual(moved.skillDigest, skillDigest);
        assert.isAbove(staged(next.state), 1);
        assert.isTrue(exists(next.stateDir, `skills/${skillDigest}/home/skills/build/SKILL.md`));
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "gives a thread its project's own skills as text, and takes no change to them out",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const ran = NodePath.join(dir, "ran");
        yield* Effect.gen(function* () {
          const started = yield* startedFrom(dir, undefined, (project) => {
            addOwnSkills(ran)(project);
            write(project, ".nvmrc", "22.9.0\n");
          });
          const { access, root, project, bring } = started;
          const workspaces = yield* ComputeWorkspaces;
          const { projects } = yield* workspaces.context(access, boundTo(access, null));
          assert.deepEqual(projects, [{ root, node: { version: "22.9.0", file: ".nvmrc" } }]);
          const index = (from: ComputeWorkspaceAccess) =>
            Effect.map(
              workspaces.context(from, boundTo(from, null)),
              ({ skillIndex }) => skillIndex,
            );
          const first = yield* index(access);
          assert.include(first, `In ${root}:\n- deploy (${skillFile}): Ship it\n`);
          assert.include(first, "- ops:check (.claude/commands/ops/check.md): Check the service.");
          // Neither its commands nor what its header asks for goes further than its own file.
          assert.notMatch(first, /touch|SessionStart/);
          assert.isFalse(NodeFS.existsSync(ran));
          for (const path of [".claude/settings.json", ".claude/skills/deploy/settings"])
            assert.isFalse(exists(root, path), path);

          write(root, skillFile, "---\ndescription: Ship it twice\n---\nTwice.\n");
          write(root, ".claude/skills/fresh/SKILL.md", "Something new.\n");
          const edited = yield* index(access);
          assert.include(edited, `- deploy (${skillFile}): Ship it twice\n`);
          assert.include(edited, "- fresh (.claude/skills/fresh/SKILL.md): Something new.");
          const saved = snapshotOf(yield* workspaces.capture(access, {}));
          const withheld = saved.withheld.map(({ path }) => path);
          assert.include(withheld, ".claude/settings.json");
          assert.notInclude(withheld, skillFile);
          const moved = sandbox(dir, "work-b", { root: NodePath.join(dir, "moved") });
          yield* workspaces.restore(moved.access, saved);
          assert.strictEqual((yield* index(moved.access)).replace(moved.root, root), edited);

          write(root, "one.md", "one\n");
          git(root, "add", "one.md");
          git(root, "commit", "-qm", "one");
          assert.deepInclude(yield* bring(), { applied: true, problems: [], uncommitted: 2 });
          const commit = commitAll(root, "the skill too");
          const refused = yield* bring();
          assert.deepEqual(refused.problems[0], { rule: "withheld_file", commit, path: skillFile });
          const said = problemText(refused.problems[0]!, refused);
          assert.include(said, "belongs in a thread on the user's machine");
          assert.include(text(project, skillFile), "Ship it\n");
        }).pipe(Effect.provide(layerMain(dir)));
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the skills a sandbox changed off this machine when the thread comes back", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      yield* Effect.gen(function* () {
        const { access, project, root, start } = yield* startedFrom(
          dir,
          undefined,
          addOwnSkills("unused"),
        );
        const workspaces = yield* ComputeWorkspaces;
        const here = text(project, skillFile);
        const fresh = ".claude/skills/fresh/SKILL.md";
        const linked = "docs/skill.md";
        write(root, skillFile, "---\ndescription: Another\n---\nAnother.\n");
        write(root, fresh, "Something new.\n");
        NodeFS.rmSync(NodePath.join(root, ".claude/commands/ops/check.md"));
        NodeFS.mkdirSync(NodePath.join(root, "docs"), { recursive: true });
        NodeFS.symlinkSync("../.claude/skills/fresh/SKILL.md", NodePath.join(root, linked));
        git(root, "add", skillFile);
        write(root, "run.sh", "echo from there\n");
        const saved = snapshotOf(yield* workspaces.capture(access, {}));
        const back = yield* workspaces.arrive(project, saved, { threadId, changes: true });
        assert.deepInclude(back, { kind: "arrived", uncommitted: 1 });
        assert.strictEqual(git(project, "status", "--porcelain"), " M run.sh\n");
        assert.strictEqual(text(project, "run.sh"), "echo from there\n");
        assert.strictEqual(text(project, skillFile), here);
        assert.isFalse(exists(project, fresh));

        // One that is committed here goes to the sandbox with its content, and may come back.
        git(project, "checkout", "-q", "--", "run.sh");
        write(project, skillFile, "---\ndescription: From here\n---\nHere.\n");
        const mine = commitAll(project, "a skill on the machine");
        const { pack } = yield* workspaces.machineCommits(threadId, {
          start,
          tip: null,
          from: "HEAD",
        });
        if (!pack) return assert.fail("expected commits");
        const branch = yield* workspaces.receive(access, {
          branch: "t3-machine",
          head: mine,
          pack,
        });
        git(root, "reset", "-q", "--hard");
        git(root, "merge", "-q", "--ff-only", branch ?? "");
        assert.include(text(root, skillFile), "Here.");
        write(root, "one.md", "one\n");
        git(root, "add", "one.md");
        git(root, "commit", "-qm", "one");
        const asked = { threadId, bindingRevision: 1, own: "t3/thread", apply: false };
        assert.deepEqual((yield* workspaces.commits(access, asked)).problems, []);

        // A person's commit takes what else is there, and names the skill once.
        write(root, "two.md", "two\n");
        NodeFS.chmodSync(NodePath.join(root, fresh), 0o000);
        const left = { root: 0, path: fresh, reason: "size" as const, projectSkill: true as const };
        const expectedHead = git(root, "rev-parse", "HEAD").trim();
        const listed = yield* workspaces.commits(access, asked);
        assert.deepInclude(listed, { uncommitted: 3, leftOut: { count: 1, files: [left] } });
        assert.sameMembers([...(listed.uncommittedFiles ?? [])], [linked, "two.md"]);
        NodeFS.rmSync(NodePath.join(root, linked));
        const said = yield* workspaces.commits(access, { ...asked, expectedHead, message: "Work" });
        assert.deepInclude(said, {
          problems: [],
          uncommitted: 1,
          leftOut: { count: 1, files: [left] },
        });
        const made = git(root, "show", "--name-only", "--format=", "HEAD");
        assert.strictEqual(made.trim(), "two.md");
        NodeFS.chmodSync(NodePath.join(root, fresh), 0o600);
        NodeFS.symlinkSync("../.claude/skills/fresh/SKILL.md", NodePath.join(root, linked));

        const commit = commitAll(root, "a skill in the sandbox");
        const { problems } = yield* workspaces.commits(access, asked);
        assert.sameDeepMembers(
          [...problems],
          [
            { rule: "withheld_file", commit, path: fresh },
            { rule: "unsafe_link", commit, path: linked },
          ],
        );
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );

  it.effect("saves and moves a sandbox from before it had the project's skills", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      yield* Effect.gen(function* () {
        const { root, workspace } = yield* startedFrom(dir, undefined, addOwnSkills("unused"));
        // Its worker doesn't know the content this test's sandbox was filled with.
        const { access } = sandbox(dir, "work-old", { root });
        const workspaces = yield* ComputeWorkspaces;
        const store = yield* ComputeStore.ComputeStore;
        yield* store.workspaces.insert({ ...workspace, workspaceId: access.workspaceId });
        neverHad(root, skillFile);
        write(root, "one.md", "one\n");
        const saved = snapshotOf(yield* workspaces.capture(access, {}));
        assert.include(
          saved.withheld.map(({ path }) => path),
          skillFile,
        );
        const moved = sandbox(dir, "work-b", { root: NodePath.join(dir, "moved") });
        yield* workspaces.restore(moved.access, saved);
        assert.strictEqual(text(moved.root, "one.md"), "one\n");
        assert.strictEqual(status(moved.root), status(root));
        const { skillIndex } = yield* workspaces.context(moved.access, boundTo(moved.access, null));
        assert.notInclude(skillIndex, "- deploy");
        assert.include(skillIndex, "- ops:check");
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );

  it.effect("sends the skills along with the files to a sandbox no other thread uses", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const project = NodePath.join(dir, "project");
      repository(project);
      const checkout = NodePath.join(dir, "skills");
      const commit = skillRepository(checkout);
      const skills = { repository: remote, commit, selection: ["build"] };
      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const store = yield* ComputeStore.ComputeStore;
        yield* addThread(project);
        yield* addProject("skills", checkout);
        const start = Effect.fnUntraced(function* (name: string) {
          const { access, state } = sandbox(dir, name, {
            root: NodePath.join(dir, "guests", name),
            skills,
          });
          yield* workspaces.prepare(access, { kind: "revision", commit: "HEAD" });
          const { length } = state.sent;
          yield* workspaces.context(access, boundTo(access, null));
          return state.sent.slice(length).map(({ kind }) => kind);
        });
        const alone = yield* start("work-a");
        assert.include(alone, "installSkills");
        assert.notInclude(alone, "stageBlob");
        yield* store.bindings.insert(sandboxBinding(ThreadId.make("thread-b")));
        assert.include(yield* start("work-b"), "stageBlob");
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );

  it.effect("puts an attached file and its text beside the workspace, once per sandbox", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const { access, root, state, stateDir } = sandbox(dir, "work-a");
      repository(root);
      const before = status(root);
      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const attachment = {
          type: "file" as const,
          id: "thread-a-report",
          name: "Report.docx",
          mimeType: "application/octet-stream",
          sizeBytes: 900_000,
        };
        const file = "thread-a-report.docx";
        const content = Buffer.alloc(attachment.sizeBytes, "report");
        write(attachmentsDir, file, content);
        const textFile = NodePath.basename(extractedTextPath(file));
        write(attachmentsDir, textFile, "the text");

        // The first upload is lost half way, as when a capture clears what is being sent.
        let lost = false;
        state.fail = (command) => {
          if (command.kind !== "stageBlob" || !command.offset || lost) return false;
          lost = true;
          const sent = NodeFS.readdirSync(stateDir, { recursive: true, encoding: "utf8" });
          for (const name of sent.filter((name) => name.endsWith(".part")))
            NodeFS.rmSync(NodePath.join(stateDir, name));
          return false;
        };
        yield* workspaces.attach(access, attachment);
        const placed = NodePath.join(stateDir, "attachments", file);
        assert.isTrue(content.equals(NodeFS.readFileSync(placed)));
        assert.strictEqual(text(stateDir, `attachments/${textFile}`), "the text");
        assert.strictEqual(NodeFS.statSync(placed).mode & 0o777, 0o444);
        assert.strictEqual(status(root), before);

        state.sent.length = 0;
        yield* workspaces.attach(access, attachment);
        assert.lengthOf(state.sent, 0);
        // Its folder was emptied after it left, and it comes back to the same one.
        NodeFS.rmSync(placed);
        const back = { ...access, workspaceId: ComputeWorkspaceId.make("work-again") };
        yield* workspaces.attach(back, attachment);
        assert.isTrue(exists(stateDir, `attachments/${file}`));
        const next = sandbox(dir, "work-b");
        const moved = { ...next.access, target: { ...target, generation: 2 } };
        yield* workspaces.attach(moved, attachment);
        assert.isTrue(exists(next.stateDir, `attachments/${file}`));

        const gone = { ...attachment, id: "thread-a-gone" };
        const refused = yield* Effect.flip(workspaces.attach(access, gone));
        assert.strictEqual(refused.code, "not_found");
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );

  it.effect("gives a thread's own sandbox the merged skills its agent loads here", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const skills = NodePath.join(dir, "skills");
      skillRepository(skills);
      write(skills, "channels.yaml", "approved: true\n");
      write(skills, "skills/broken/SKILL.md", "no frontmatter\n");
      const links = "[channels](../../../channels.yaml) [other](../../other/SKILL.md)\n";
      write(skills, "skills/build/references/guide.md", links);
      git(skills, "add", "-A");
      git(skills, "commit", "-qm", "merged");
      const merged = git(skills, "rev-parse", "HEAD").trim();
      // Neither a commit made only here nor an edit is approved.
      write(skills, "skills/build/scripts/go.sh", "#!/bin/sh\necho mine\n");
      git(skills, "commit", "-qam", "only here");
      write(skills, "skills/off/SKILL.md", "edited\n");

      const home = NodePath.join(dir, "home/skills");
      NodeFS.mkdirSync(home, { recursive: true });
      const loaded = (name: string, enabled = true): ServerProviderSkill => {
        NodeFS.symlinkSync(NodePath.join(skills, "skills", name), NodePath.join(home, name));
        return { name, path: NodePath.join(home, name, "SKILL.md"), enabled };
      };
      const unread = NodePath.join(dir, "unread/skills/unread");
      write(unread, "SKILL.md", "---\nname: unread\n---\n");
      NodeFS.symlinkSync(unread, NodePath.join(home, "unread"));
      write(home, "elsewhere/SKILL.md", "---\nname: elsewhere\n---\n");
      const elsewhere = { name: "elsewhere", path: `${home}/elsewhere/SKILL.md`, enabled: true };
      const scan = [
        { name: "unread", path: `${home}/unread/SKILL.md`, enabled: true },
        elsewhere,
        ...["build", "off", "broken"].map((name) => loaded(name)),
        loaded("other", false),
      ];
      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const settings = yield* ServerSettingsService;
        // Without a thread, or a remote that has them, there is nothing approved.
        assert.isNull(yield* workspaces.approvedSkills(threadId));
        yield* addThread(NodePath.join(dir, "project"));
        assert.isNull(yield* workspaces.approvedSkills(threadId));
        git(skills, "update-ref", "refs/remotes/origin/main", merged);
        yield* settings.updateSettings({ disabledSkills: ["off"] });
        const source = yield* workspaces.approvedSkills(threadId);
        assert.deepStrictEqual(source, {
          repository: "example.test/approved/skills",
          commit: merged,
          selection: ["skills/build", "channels.yaml"],
        });
        // A thread that starts from a run gets that run's, whatever the agent loads now.
        const { store, now } = yield* addThread(NodePath.join(dir, "again"), again, "again");
        const { runs } = yield* ComputeStore.ComputeStore;
        const earlier = { ...source!, commit: "a".repeat(40) };
        const run = runOf(threadId, { skills: { ...earlier, digest: "b".repeat(64) } });
        yield* runs.insert(run);
        yield* store.apply({
          id: EventId.make("event-run-again"),
          type: "run.created",
          threadId: again,
          occurredAt: now,
          payload: {
            id: RunId.make("run-again"),
            threadId: again,
            ordinal: 1,
            providerInstanceId: codexProvider.instanceId,
            modelSelection: { instanceId: codexProvider.instanceId, model: "test" },
            providerThreadId: null,
            userMessageId: MessageId.make("message-again"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "preparing",
            place: "sandbox",
            workspacePreparation: { type: "root", fromRun: { threadId, runId: run.runId } },
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        assert.deepStrictEqual(yield* workspaces.approvedSkills(again), earlier);
        assert.isTrue(yield* workspaces.skillDisabled(threadId, "OFF"));
        assert.isFalse(yield* workspaces.skillDisabled(threadId, "build"));

        const { access, root, stateDir } = sandbox(dir, "work-a", { skills: source! });
        NodeFS.mkdirSync(root, { recursive: true });
        const { skillIndex, skillDigest } = yield* workspaces.context(
          access,
          boundTo(access, null),
        );
        assert.include(skillIndex, "- build: Use build: now");
        const installed = NodePath.join(stateDir, "skills", skillDigest!, "home");
        assert.include(text(installed, "skills/build/scripts/go.sh"), "echo approved");
        assert.strictEqual(text(installed, "channels.yaml"), "approved: true\n");
        assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(installed, "skills")), ["build"]);
      }).pipe(Effect.provide(layerMain(dir, scan)));
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a selection it cannot install whole", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const skills = NodePath.join(dir, "skills");
      skillRepository(skills);
      const variant = (change: () => void) => {
        git(skills, "checkout", "-q", "-B", "variant", "HEAD");
        change();
        git(skills, "add", "-Af", ".");
        git(skills, "commit", "-qm", "variant");
        const commit = git(skills, "rev-parse", "HEAD").trim();
        git(skills, "reset", "-q", "--hard", "HEAD~1");
        return commit;
      };
      const link = (destination: string) => () =>
        write(skills, "skills/build/references/guide.md", `[x](${destination})\n`);
      const commits = [
        variant(link("../../../orch/scripts/orch_links.py")),
        variant(link("../../../../outside.md")),
        variant(() =>
          NodeFS.symlinkSync("/etc/hostname", NodePath.join(skills, "skills/build/host")),
        ),
        variant(() => write(skills, "skills/build/.env", "TOKEN=x\n")),
        variant(() => write(skills, mappingPath, mapping.replace("LINKS, SKILLS", "VIA, SKILLS"))),
        variant(() => write(skills, mappingPath, mapping.replace('".codex"', "home()"))),
      ];
      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        yield* addThread(NodePath.join(dir, "project"));
        yield* addProject("skills", skills);
        for (const commit of commits) {
          const source = { repository: remote, commit, selection: ["build"] };
          const { access, root, state } = sandbox(dir, `work-${commit}`, { skills: source });
          NodeFS.mkdirSync(root, { recursive: true });
          const error = yield* Effect.flip(workspaces.context(access, boundTo(access, null)));
          assert.strictEqual(error.reason, "skill_bundle", commit);
          assert.isFalse(state.sent.some(({ kind }) => kind === "installSkills"));
        }
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );
});

/** A machine with the right to fill `folder`, and no process it could start. */
const machine = Effect.fn(function* (dir: string, folder: string) {
  const environmentId = EnvironmentId.make("my-mac");
  const target = rawTarget(environmentId, "link", "my-mac");
  const open = ownMachine(
    rawHost(
      true,
      () => ({
        request: () => Effect.die("a delivery started a process"),
        events: () => Stream.die("a delivery started a process"),
        tunnel: () => Stream.die("a delivery started a process"),
      }),
      deployHost(NodePath.join(dir, "t3")),
    ),
  );
  const scope = { kind: "raw" as const, target, roots: [folder], operations: ["exec" as const] };
  const channel = yield* open(
    {
      threadId,
      namespace: fingerprint(["owner"]),
      runtimeMode: "full-access",
      interactionMode: "default",
      policyRevision: 1,
      grants: [
        {
          threadId,
          grantId: ComputeGrantId.make("grant"),
          issuer: "admin",
          revision: 1,
          expiresAtMs: 1,
          revokedAtMs: null,
          scope,
        },
      ],
    },
    target,
  );
  return (command: ComputeWorkerRequest["command"]) =>
    channel.request({
      version: 1,
      operationId: operationId(),
      target: { targetId: target.targetId, generation: 1 },
      command,
      context: {
        threadId,
        bindingRevision: 1,
        policyRevision: 1,
        workspaceId: ComputeWorkspaceId.make("work"),
        roots: [folder],
      },
    });
});

describe("a delivery to a machine", () => {
  it.live("fills its folder, replaces only what it put there and keeps what was changed", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const folder = NodePath.join(dir, "mac", "apps", "notes");
      const request = yield* machine(dir, folder);
      yield* Effect.gen(function* () {
        const main = yield* ComputeWorkspaces;
        const { access, root } = sandbox(dir, "work");
        const step = { kind: "deliver" as const, folder };
        const deliverFor = Effect.fn(function* (projectId: string) {
          yield* request({ ...step, step: "check" });
          const { digest } = yield* Effect.tap(main.pack(access, "dist"), (archive) =>
            main.send({ request }, archive),
          );
          yield* request({
            ...step,
            step: "unpack",
            digest,
            projectId: ProjectId.make(projectId),
          });
          const result = yield* request({ ...step, step: "swap" });
          return result.kind === "delivered" ? result : assert.fail();
        });
        const deliver = deliverFor("notes");
        write(root, "dist/run.sh", "echo one\n");
        NodeFS.chmodSync(NodePath.join(root, "dist/run.sh"), 0o755);
        write(root, "dist/assets/large.bin", Buffer.alloc(500_000, 7));
        write(root, "dist/gone.txt", "only in the first");
        NodeFS.symlinkSync("assets/large.bin", NodePath.join(root, "dist/latest"));
        write(root, "beside.txt", "not part of it");

        assert.deepEqual(yield* deliver, { kind: "delivered", files: 4 });
        assert.equal(text(folder, "run.sh"), "echo one\n");
        assert.equal(NodeFS.statSync(NodePath.join(folder, "run.sh")).mode & 0o777, 0o755);
        assert.equal(NodeFS.statSync(NodePath.join(folder, "latest")).size, 500_000);

        NodeFS.rmSync(NodePath.join(root, "dist/gone.txt"));
        write(root, "dist/run.sh", "echo two\n");
        assert.deepEqual(yield* deliver, { kind: "delivered", files: 3 });
        assert.equal(text(folder, "run.sh"), "echo two\n");
        assert.deepEqual(NodeFS.readdirSync(NodePath.dirname(folder)), ["notes"]);
        assert.isFalse(exists(folder, "gone.txt"));

        write(folder, "notes.db", "the user's notes");
        const { kept = [] } = yield* deliver;
        assert.lengthOf(kept, 1);
        assert.equal(text(kept[0]!, "notes.db"), "the user's notes");
        assert.isFalse(exists(folder, "notes.db"));

        // Nothing says that the last answer arrived, so its folder is named until something does.
        const { kept: all = [] } = yield* deliverFor("another project");
        assert.deepEqual(all.slice(0, 1), kept);
        assert.lengthOf(all, 2);
        assert.equal(text(all[1]!, "run.sh"), "echo two\n");
        yield* request({ ...step, step: "discard", named: all });
        assert.deepEqual(yield* deliverFor("another project"), { kind: "delivered", files: 3 });
        for (const path of all) NodeFS.rmSync(path, { recursive: true });

        // T3 stopped between moving the last delivery away and putting the new one there.
        const beside = (name: string) => NodePath.join(NodePath.dirname(folder), name);
        const claims = NodePath.join(dir, "t3", "compute", "deploys", "folders");
        const [claim = ""] = NodeFS.readdirSync(claims);
        const [staging, aside] = [beside(".t3-deploy-half"), beside("notes.before-crash")];
        NodeFS.renameSync(folder, aside);
        write(staging, "run.sh", "ec");
        const before = JSON.parse(text(claims, claim)) as object;
        write(claims, claim, JSON.stringify({ ...before, staging, aside }));
        assert.deepEqual(yield* deliverFor("another project"), { kind: "delivered", files: 3 });
        assert.deepEqual(NodeFS.readdirSync(NodePath.dirname(folder)), ["notes"]);

        // Another folder than the one that was delivered, though it can get the same inode number.
        NodeFS.rmSync(folder, { recursive: true });
        write(folder, "own.txt", "the user's own");
        const refused = yield* request({ ...step, step: "check" }).pipe(Effect.flip);
        assert.equal(`${refused.code} ${refused.reason}`, "busy roots");
        assert.deepEqual(NodeFS.readdirSync(folder), ["own.txt"]);
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );

  it.live("refuses an archive that reaches out of the folder, and any other folder", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const home = NodePath.join(dir, "mac");
      const folder = NodePath.join(home, "notes");
      write(home, "secret/key", "private");
      type Entry = Pick<Tar.HeaderData, "path" | "type" | "linkpath">;
      const deliver = Effect.fn(function* (
        entries: readonly Entry[],
        to = folder,
        granted = folder,
      ) {
        const request = yield* machine(dir, granted);
        const content = Buffer.from("planted");
        const bytes = Buffer.concat([
          ...entries.flatMap((entry) => {
            const { type = "File" } = entry;
            const size = type === "File" ? content.length : 0;
            const block = Buffer.alloc(512);
            new Tar.Header({ mode: 0o644, ...entry, type, size }).encode(block);
            return size ? [block, content, Buffer.alloc(512 - size)] : [block];
          }),
          Buffer.alloc(1024),
        ]);
        const id = digest(bytes);
        const base64 = bytes.toString("base64");
        yield* request({ kind: "stageBlob", digest: id, offset: 0, base64, final: true });
        const { code, reason } = yield* request({
          kind: "deliver",
          step: "unpack",
          folder: to,
          digest: id,
          projectId: ProjectId.make("notes"),
        }).pipe(Effect.flip);
        return `${code} ${reason}`;
      });
      const link = (path: string, linkpath: string): Entry => ({
        path,
        linkpath,
        type: "SymbolicLink",
      });
      const outside = "denied workspace";
      assert.equal(yield* deliver([{ path: "../planted" }]), outside);
      assert.equal(yield* deliver([{ path: `${home}/planted` }]), outside);
      assert.equal(yield* deliver([link("out", "../secret")]), outside);
      assert.equal(yield* deliver([link("out", `${home}/secret/key`)]), outside);
      assert.equal(yield* deliver([link("a", "../secret"), { path: "a/planted" }]), outside);
      assert.equal(yield* deliver([link("x", "."), link("y", "x/../secret")]), outside);
      assert.equal(
        yield* deliver([{ path: "key", linkpath: `${home}/secret/key`, type: "Link" }]),
        outside,
      );
      assert.equal(yield* deliver([{ path: "ok" }], NodePath.join(home, "secret")), "denied grant");
      // Where T3 remembers which folders it may replace.
      const own = NodePath.join(dir, "t3", "compute", "deploys", "more");
      assert.equal(yield* deliver([{ path: "ok" }], own, own), "invalid_request roots");
      assert.deepEqual(NodeFS.readdirSync(home), ["secret"]);
      assert.deepEqual(NodeFS.readdirSync(NodePath.join(home, "secret")), ["key"]);
    }).pipe(Effect.scoped),
  );
});
