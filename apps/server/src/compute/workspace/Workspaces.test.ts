// oxlint-disable effecttsgo/node-builtin-import -- These cases need real Git repositories, modes and links.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  ThreadId,
  type ComputeBinding,
  type ComputeSkillSource,
  type ComputeSnapshotManifest,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as ServerConfig from "../../config.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2, type ProjectRow } from "../../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { RepositoryIdentityResolver } from "../../project/RepositoryIdentityResolver.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";
import * as ComputeStore from "../ComputeStore.ts";
import { failure } from "../Core.ts";
import { files } from "../worker/Files.ts";
import { ComputeWorkspaces, layer as layerWorkspaces } from "./Workspaces.ts";
import {
  exists,
  git,
  repository,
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

const thread = (worktreePath: string) =>
  ({
    id: threadId,
    projectId: "project",
    worktreePath,
  }) as unknown as OrchestrationV2ThreadProjection["thread"];

/** Main: a real store and content folder, with one project and one skills repository. */
const layerMain = (dir: string, checkpointRef = "refs/none") => {
  const project = NodePath.join(dir, "project");
  const skills = NodePath.join(dir, "skills");
  const rows = [project, skills].map((workspaceRoot) => ({ workspaceRoot }) as ProjectRow);
  return layerWorkspaces.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ComputeStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
        ServerSettingsService.layerTest(),
        ServerConfig.layerTest(dir, NodePath.join(dir, "main")),
        Layer.mock(ProjectionStoreV2)({
          getThread: () => Effect.succeed(thread(project)),
          getThreadRecords: () =>
            Effect.succeed({
              checkpoints: [
                { id: "checkpoint", scopeId: "scope", status: "ready", ref: checkpointRef },
              ],
              checkpointScopes: [{ id: "scope", cwd: project }],
            } as never),
        }),
        Layer.mock(ProjectStoreV2)({
          get: () => Effect.succeed(Option.fromUndefinedOr(rows[0])),
          list: () => Effect.succeed(rows),
        }),
        Layer.mock(RepositoryIdentityResolver)({
          resolve: (cwd) =>
            Effect.succeed(
              cwd === skills ? ({ canonicalKey: "example.test/approved/skills" } as never) : null,
            ),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
};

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

        // The worker and everything it kept are gone.
        NodeFS.rmSync(first.stateDir, { recursive: true });
        NodeFS.renameSync(first.root, `${first.root}-lost`);
        const second = sandbox(dir, "work-b");
        let staged = 0;
        second.state.fail = ({ kind }) => kind === "stageBlob" && ++staged > 3;
        assert.strictEqual(
          (yield* Effect.flip(workspaces.restore(second.access, snapshot))).code,
          "unavailable",
        );
        assert.isFalse(NodeFS.existsSync(second.root));

        second.state.fail = () => false;
        const restored = yield* workspaces.restore(second.access, snapshot);
        assert.strictEqual(restored.snapshotDigest, snapshot.digest);
        assert.strictEqual(status(second.root), before);
        assert.isFalse(exists(second.root, "gone.txt"));
        assert.strictEqual(text(second.root, ".env.example"), "TOKEN=\n");

        // A copy main cannot verify is never sent.
        const large = snapshot.entries.find(({ path }) => path === "large.bin")?.value;
        if (large?.kind !== "file") throw new Error("Expected the large file");
        const { stateDir } = yield* ServerConfig.ServerConfig;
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
        const revision = sandbox(dir, "work-a", { root: NodePath.join(dir, "from-revision") });
        yield* workspaces.prepare(revision.access, { kind: "revision", commit });
        assert.strictEqual(git(revision.root, "rev-parse", "HEAD").trim(), commit);
        assert.strictEqual(text(revision.root, "run.sh"), "echo hi\n");
        assert.isFalse(exists(revision.root, "loose.md"));
        assert.isFalse(exists(revision.root, ".env"));

        const saved = sandbox(dir, "work-b", { root: NodePath.join(dir, "from-checkpoint") });
        const checkpointId = CheckpointId.make("checkpoint");
        const workspace = yield* workspaces.prepare(saved.access, {
          kind: "checkpoint",
          checkpointId,
        });
        assert.strictEqual(git(saved.root, "rev-parse", "HEAD").trim(), commit);
        assert.strictEqual(text(saved.root, "run.sh"), "echo from the checkpoint\n");
        assert.isFalse(exists(saved.root, "gone.txt"));
        const snapshot = yield* store.snapshots.get(workspace.snapshotDigest ?? "");
        assert.strictEqual(snapshot?.value.checkpointId, checkpointId);
      }).pipe(Effect.provide(layerMain(dir, "refs/t3/checkpoint")));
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

const boundTo = (access: ComputeWorkspaceAccess, skillDigest: string | null): ComputeBinding => ({
  threadId,
  workspaceId: access.workspaceId,
  target,
  roots: access.roots,
  revision: 1,
  state: "bound",
  provider: "sbx",
  environmentId: EnvironmentId.make("main"),
  policyRevision: 1,
  skillDigest,
  snapshotDigest: null,
});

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
      write(root, "AGENTS.md", "Worker rules. See @docs/more.md and `@docs/code.md`.\n");
      write(root, "docs/more.md", "Imported rules.\n");
      write(root, "docs/code.md", "Not imported.\n");
      write(NodePath.join(dir, "project"), "AGENTS.md", "Host rules.\n");

      yield* Effect.gen(function* () {
        const workspaces = yield* ComputeWorkspaces;
        const settings = yield* ServerSettingsService;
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
          operation: { kind: "skill", name: "build", path: "references/guide.md", offset: 0 },
        });
        if (read.kind !== "content") throw new Error("Expected content");
        assert.strictEqual(read.content, "approved guide\n");
        const outside = access.request({
          kind: "dispatch",
          operation: { kind: "skill", name: "build", path: "../../bundle.json", offset: 0 },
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
        variant(link("../../other/SKILL.md")),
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
