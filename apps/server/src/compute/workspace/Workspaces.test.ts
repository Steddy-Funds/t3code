// oxlint-disable effecttsgo/node-builtin-import -- These cases need real Git repositories, modes and links.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ComputeTargetId,
  ComputeWorkspaceId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ComputeSkillSource,
  type ComputeSnapshotManifest,
  type ServerProvider,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";
import * as ComputeStore from "../ComputeStore.ts";
import { failure } from "../Core.ts";
import { files } from "../worker/Files.ts";
import { openBlobs } from "./Blobs.ts";
import { removeUnused } from "./Retention.ts";
import { ComputeWorkspaces, layer as layerWorkspaces } from "./Workspaces.ts";
import {
  bindingOf,
  exists,
  git,
  repository,
  runOf,
  scratch,
  status,
  text,
  worker,
  write,
} from "./Workspaces.testkit.ts";

const threadId = ThreadId.make("thread-a");
const target = { targetId: ComputeTargetId.make("target"), generation: 1 };
const remote = "https://example.test/approved/skills.git";
type Command = Parameters<ComputeWorkspaceAccess["request"]>[0];

/** A sandbox as the controller reaches it: only through `request`. */
function sandbox(
  dir: string,
  name: string,
  options: { root?: string; skills?: ComputeSkillSource } = {},
) {
  const { root = NodePath.join(dir, "guest"), skills = null } = options;
  const stateDir = NodePath.join(dir, name);
  const guest = worker(stateDir, [root], threadId, name);
  const state = { sent: new Array<Command>(), fail: (_command: Command): boolean => false };
  const access: ComputeWorkspaceAccess = {
    threadId,
    workspaceId: ComputeWorkspaceId.make(name),
    target,
    roots: [root],
    policyRevision: 1,
    skills,
    request: (command) => {
      state.sent.push(command);
      if (state.fail(command)) return Effect.fail(failure("unavailable", "channel"));
      if (command.kind !== "dispatch") return guest.send(command);
      const { operation } = command;
      return operation.kind === "skill" ? guest.readSkill(operation) : files([root], operation);
    },
  };
  return { access, root, state, stateDir };
}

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

/** Main: real stores and content folder. */
const layerMain = (dir: string, skills: ReadonlyArray<ServerProviderSkill> = []) =>
  layerWorkspaces.pipe(
    Layer.provide(
      Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.succeed([{ ...codexProvider, skills }]),
        })),
      ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        ComputeStore.layer,
        ProjectionStore.layer,
        ProjectStore.layer,
        RepositoryIdentityResolver.layer,
        ServerSettingsService.layerTest(),
        ServerConfig.layerTest(dir, NodePath.join(dir, "main")),
      ).pipe(Layer.provideMerge(Sqlite.layerMemory), Layer.provide(NodeCrypto.layerDigest)),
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

const addThread = Effect.fn(function* (project: string) {
  yield* addProject("project", project);
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const providerInstanceId = ProviderInstanceId.make("codex");
  yield* store.apply({
    id: EventId.make("event-thread"),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      id: threadId,
      createdBy: "user",
      creationSource: "web",
      projectId: ProjectId.make("project"),
      title: "Thread",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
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

const addCheckpoint = Effect.fn(function* (cwd: string, ref: string) {
  const { store, now } = yield* addThread(cwd);
  const scopeId = CheckpointScopeId.make("scope");
  const nodeId = NodeId.make("node");
  const id = CheckpointId.make("checkpoint");
  const event = { threadId, nodeId, occurredAt: now };
  yield* store.apply({
    ...event,
    id: EventId.make("event-scope"),
    type: "checkpoint-scope.created",
    payload: {
      id: scopeId,
      threadId,
      runId: null,
      nodeId,
      parentScopeId: null,
      providerThreadId: null,
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd,
      createdAt: now,
    },
  });
  yield* store.apply({
    ...event,
    id: EventId.make("event-checkpoint"),
    type: "checkpoint.captured",
    payload: {
      id,
      threadId,
      scopeId,
      runId: null,
      nodeId,
      parentCheckpointId: null,
      ordinalWithinScope: 0,
      appRunOrdinal: null,
      ref: CheckpointRef.make(ref),
      status: "ready",
      files: [],
      capturedAt: now,
    },
  });
  return id;
});

const snapshotOf = (result: object) => {
  if (!("digest" in result) || "paths" in result) throw new Error("Expected a snapshot");
  return result as ComputeSnapshotManifest;
};
const input = { threadId, bindingRevision: 1, clientRequestId: "capture" };

describe("ComputeWorkspaces", () => {
  it.effect("replaces a lost worker from main's own verified copy", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const first = sandbox(dir, "work-a");
      repository(first.root);
      write(first.root, "large.bin", Buffer.alloc(500_000, 5));
      write(first.root, ".env.example", "TOKEN=\n");
      NodeFS.rmSync(NodePath.join(first.root, "gone.txt"));
      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const store = yield* ComputeStore.ComputeStore;
        yield* store.workspaces.insert(yield* workspaces.prepare(first.access, { kind: "worker" }));

        // Main never fills an exception in itself.
        const asked = yield* workspaces.capture(first.access, input);
        if (!("paths" in asked)) throw new Error("Expected an approval request");
        assert.deepStrictEqual(
          asked.paths.map(({ path }) => path),
          [".env.example"],
        );
        const snapshot = snapshotOf(
          yield* workspaces.capture(first.access, { ...input, exceptions: asked }),
        );
        assert.deepStrictEqual(
          snapshot.withheld.map(({ path }) => path),
          [".env"],
        );
        const before = status(first.root);

        // Who commits is not part of what was captured.
        git(first.root, "config", "user.name", "Someone Else");
        const same = yield* workspaces.capture(first.access, { ...input, exceptions: asked });
        assert.strictEqual(snapshotOf(same).digest, snapshot.digest);

        // Main keeps what the binding names. Newer content may belong to a move under way.
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const blobs = yield* Effect.promise(() =>
          openBlobs(NodePath.join(stateDir, "compute", "blobs")),
        );
        write(first.root, "later.md", "superseded\n");
        const newer = yield* workspaces.capture(first.access, { ...input, exceptions: asked });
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
        yield* removeUnused(store, blobs, 0);
        assert.isNotNull(yield* Effect.promise(() => blobs.size(later.digest)));
        yield* removeUnused(store, blobs, Infinity);
        assert.isNotNull(yield* Effect.promise(() => blobs.size(later.digest)));
        assert.isNull(yield* store.snapshots.get(unnamed.digest));
        // Once the run has ended, only the list of what it started from stays.
        yield* store.runs.replace({ ...run, endedAtMs: 2, outcome: "succeeded" }, 1);
        yield* removeUnused(store, blobs, Infinity);
        assert.isNull(yield* Effect.promise(() => blobs.size(later.digest)));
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
        NodeFS.writeFileSync(stored, Buffer.alloc(500_000, 6));
        const third = sandbox(dir, "work-c", { root: NodePath.join(dir, "third") });
        yield* Effect.flip(workspaces.restore(third.access, snapshot));
        assert.isFalse(NodeFS.existsSync(third.root));
        assert.isFalse(
          third.state.sent.some((c) => c.kind === "stageBlob" && c.digest === large.digest),
        );
      }).pipe(Effect.provide(layerMain(dir)));
    }).pipe(Effect.scoped),
  );

  it.effect("imports a revision or checkpoint without touching the project's checkout", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const project = NodePath.join(dir, "project");
      repository(project);
      const commit = git(project, "rev-parse", "HEAD").trim();
      write(project, "run.sh", "echo from the checkpoint\n");
      git(project, "rm", "-q", "--cached", "gone.txt");
      NodeFS.rmSync(NodePath.join(project, "gone.txt"));
      git(project, "add", "run.sh");
      const tree = git(project, "write-tree").trim();
      const checkpoint = git(project, "commit-tree", tree, "-p", "HEAD", "-m", "saved").trim();
      git(project, "update-ref", "refs/t3/checkpoint", checkpoint);
      write(project, "run.sh", "echo host only\n");
      write(project, "loose.md", "host only\n");
      const before = status(project);

      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const store = yield* ComputeStore.ComputeStore;
        const checkpointId = yield* addCheckpoint(project, "refs/t3/checkpoint");
        const revision = sandbox(dir, "work-a", { root: NodePath.join(dir, "from-revision") });
        const chosen = { kind: "revision", commit: "HEAD", branch: "topic/chosen" } as const;
        const invalid = yield* workspaces
          .prepare(revision.access, { ...chosen, branch: "a..b" })
          .pipe(Effect.flip);
        assert.strictEqual(invalid.code, "denied");
        yield* workspaces.prepare(revision.access, chosen);
        assert.strictEqual(git(revision.root, "rev-parse", "HEAD").trim(), commit);
        assert.strictEqual(git(revision.root, "branch", "--show-current").trim(), chosen.branch);
        assert.strictEqual(text(revision.root, "run.sh"), "echo hi\n");
        assert.isFalse(exists(revision.root, "loose.md"));
        assert.isFalse(exists(revision.root, ".env"));

        const saved = sandbox(dir, "work-b", { root: NodePath.join(dir, "from-checkpoint") });
        const workspace = yield* workspaces.prepare(saved.access, {
          kind: "checkpoint",
          checkpointId,
        });
        assert.strictEqual(git(saved.root, "rev-parse", "HEAD").trim(), commit);
        assert.strictEqual(text(saved.root, "run.sh"), "echo from the checkpoint\n");
        assert.isFalse(exists(saved.root, "gone.txt"));
        const snapshot = yield* store.snapshots.get(workspace.snapshotDigest ?? "");
        assert.strictEqual(snapshot?.value.checkpointId, checkpointId);
      }).pipe(Effect.provide(layerMain(dir)));
      assert.strictEqual(status(project), before);
      assert.strictEqual(text(project, "run.sh"), "echo host only\n");
    }).pipe(Effect.scoped),
  );
});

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
      const { access, root, stateDir } = sandbox(dir, "work-a", { skills: source });
      // A link is followed inside the root only. One that leads out does not block the thread.
      NodeFS.mkdirSync(root, { recursive: true });
      NodeFS.symlinkSync("docs/agents.md", NodePath.join(root, "AGENTS.md"));
      NodeFS.symlinkSync("/etc/hostname", NodePath.join(root, "CLAUDE.md"));
      write(root, "docs/agents.md", "Worker rules. See @docs/more.md and `@docs/code.md`.\n");
      write(root, "docs/more.md", "Imported rules.\n");
      write(root, "docs/code.md", "Not imported.\n");
      write(NodePath.join(dir, "project"), "AGENTS.md", "Host rules.\n");

      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const settings = yield* ServerSettingsService;
        yield* addThread(NodePath.join(dir, "project"));
        yield* addProject("skills", skills);
        yield* settings.updateSettings({ disabledSkills: ["off"] });
        const context = yield* workspaces.context(access, boundTo(access, null));
        assert.include(context.instructions, "Worker rules.");
        assert.include(context.instructions, "Imported rules.");
        assert.notInclude(context.instructions, "Not imported.");
        assert.notInclude(context.instructions, "Host rules.");
        assert.include(context.skillIndex, "- build: Use build: now");
        assert.notInclude(context.skillIndex, "- off");
        const { skillDigest } = context;
        if (!skillDigest) throw new Error("Expected a bundle");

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
        const moved = yield* workspaces.context(next.access, boundTo(next.access, skillDigest));
        assert.strictEqual(moved.skillDigest, skillDigest);
        assert.isTrue(exists(next.stateDir, `skills/${skillDigest}/home/skills/build/SKILL.md`));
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
      write(home, "elsewhere/SKILL.md", "---\nname: elsewhere\n---\n");
      const elsewhere = { name: "elsewhere", path: `${home}/elsewhere/SKILL.md`, enabled: true };
      const scan = [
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
