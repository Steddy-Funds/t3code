import type {
  ChatAttachment,
  ComputeBinding,
  ComputeCommitProblem,
  ComputeCommits,
  ComputeDigest,
  ComputeFailure,
  ComputeRunRecord,
  ComputeSkillBundle,
  ComputeSkillSource,
  ComputeSnapshotManifest,
  ComputeWorkspace,
  ComputeWorkspaceSource,
  ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { RepositoryIdentityResolver } from "../../project/RepositoryIdentityResolver.ts";
import { resolveExtractedTextPath } from "../../provider/DocumentText.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type {
  ComputeArrival,
  ComputeCaptureRequest,
  ComputeCommitsRequest,
  ComputeWorkspaceAccess,
  ComputeWorkspacePort,
} from "../ComputePorts.ts";
import { ComputeStore } from "../ComputeStore.ts";
import { failure, fingerprint, required, written } from "../Core.ts";
import {
  approvedSkills as buildApproved,
  buildSkillBundle,
  isRefused,
  skillIndex,
} from "../skills/Bundle.ts";
import { hashFile, openBlobs } from "./Blobs.ts";
import {
  branchTip,
  checkedOut,
  descends,
  exportCommits,
  importCommits,
  isCheckedOut,
  savedCommits,
  unfinishedIn,
  type CommitImport,
} from "./Commits.ts";
import { attempt, isFailure } from "./Failure.ts";
import { importChanges, importRevision, readAuthor } from "./Import.ts";
import { readInstructions } from "./Instructions.ts";
import {
  baseBytes,
  checkSize,
  entryBlobs,
  leftOutFields,
  manifestBytes,
  packsOf,
  readBase,
  readManifest,
  withheldFields,
  type ManifestContent,
} from "./Manifest.ts";
import { makePublish } from "./Publish.ts";
import { removeUnused, snapshotContents } from "./Retention.ts";
import { arrive, changedSince, unchangedIn } from "./Return.ts";
import { runLogName, runLogs } from "./RunLogs.ts";
import { makeTransfer, send } from "./Transfer.ts";

const isTaken = (rule: ComputeCommitProblem["rule"]) =>
  rule === "diverged" || rule === "checked_out";

export class ComputeWorkspaces extends Context.Service<ComputeWorkspaces, ComputeWorkspacePort>()(
  "t3/compute/workspace/Workspaces/ComputeWorkspaces",
) {}

const make = Effect.gen(function* () {
  const store = yield* ComputeStore;
  const { stateDir, attachmentsDir } = yield* ServerConfig;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const projections = yield* ProjectionStoreV2;
  const projects = yield* ProjectStoreV2;
  const identities = yield* RepositoryIdentityResolver;
  const settings = yield* ServerSettingsService;
  const providers = yield* ProviderRegistry;
  const blobs = yield* Effect.promise(() => openBlobs(path.join(stateDir, "compute", "blobs")));
  const logs = runLogs(stateDir);
  const { download, upload } = yield* makeTransfer(blobs);
  const publish = yield* makePublish;

  yield* Clock.currentTimeMillis.pipe(
    // Anything newer may belong to a capture or move that is still under way.
    Effect.flatMap((now) => removeUnused(store, blobs, logs, now - 60 * 60_000)),
    Effect.catch((error) => Effect.logWarning("Old snapshots were not removed", { error })),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  const storage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(() => failure("unavailable", "storage")));

  /** Everything a manifest names besides itself. */
  const contents = Effect.fn("ComputeWorkspaces.contents")(function* (
    manifest: Pick<ManifestContent, "bases" | "entries">,
    fetch: (ids: Iterable<ComputeDigest>) => ReturnType<typeof download>,
  ) {
    yield* fetch(manifest.bases.map(({ treeDigest }) => treeDigest));
    const bases = yield* Effect.forEach(manifest.bases, ({ treeDigest, commit }) =>
      attempt(async () => {
        const base = readBase(await blobs.read(treeDigest));
        if (base.commit !== commit) throw failure("snapshot_mismatch", "digest");
        return base;
      }),
    );
    yield* attempt(async () => checkSize(manifest, bases));
    const packs = bases.flatMap(packsOf).map(({ digest }) => digest);
    yield* fetch([...packs, ...entryBlobs(manifest)]);
  });

  const projectFolder = Effect.fn("ComputeWorkspaces.projectFolder")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* storage(projections.getThread(threadId));
    if (thread.worktreePath) return thread.worktreePath;
    const project = Option.getOrNull(yield* storage(projects.get(thread.projectId)));
    return project?.workspaceRoot ?? (yield* failure("not_found", "workspace"));
  });

  /** The thread's own worktree, unless that is the project's folder. */
  const ownWorktree = Effect.fn("ComputeWorkspaces.ownWorktree")(function* (threadId: ThreadId) {
    const { worktreePath, projectId } = yield* storage(projections.getThread(threadId));
    const project = Option.getOrNull(yield* storage(projects.get(projectId)));
    if (!worktreePath || !project) return undefined;
    const real = (folder: string) =>
      fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
    return (yield* real(worktreePath)) === (yield* real(project.workspaceRoot))
      ? undefined
      : worktreePath;
  });

  /** The workspace of the sandbox that the thread leaves for this one. */
  const workspaceBefore = Effect.fn("ComputeWorkspaces.workspaceBefore")(function* (
    threadId: ThreadId,
  ) {
    const bound = (yield* storage(store.bindings.get(threadId)))?.value.binding;
    if (!bound) return undefined;
    return (yield* storage(store.workspaces.get(bound.workspaceId)))?.value;
  });

  /** Where the thread was before its sandbox, also if that is not its first one. */
  const folderBefore = Effect.fn("ComputeWorkspaces.folderBefore")(function* (
    threadId: ThreadId,
    last: ComputeWorkspace | undefined,
  ) {
    if (last) return last.machineFolder;
    const path = yield* projectFolder(threadId);
    const here = yield* attempt(() => checkedOut(path)).pipe(Effect.option);
    return Option.isSome(here) ? { path, branch: here.value.branch } : undefined;
  });

  const restore = Effect.fn("ComputeWorkspaces.restore")(function* (
    access: ComputeWorkspaceAccess,
    snapshot: ComputeSnapshotManifest,
  ): Effect.fn.Return<ComputeWorkspace, ReturnType<typeof failure>> {
    const { threadId, workspaceId, target, roots } = access;
    const { digest: snapshotDigest, revision } = snapshot;
    yield* contents(snapshot, (ids) => upload(access, ids));
    yield* upload(access, [snapshotDigest]);
    // Commits there need an author, but a project without one is no reason to refuse the files.
    const author = yield* projectFolder(threadId).pipe(
      Effect.flatMap((cwd) => attempt(() => readAuthor(cwd))),
      Effect.orElseSucceed(() => ({})),
    );
    const result = yield* access.request({
      kind: "restore",
      revision,
      manifest: snapshotDigest,
      author,
    });
    if (result.kind !== "ack") return yield* failure("snapshot_mismatch", "protocol");
    const source = (yield* storage(store.workspaces.get(snapshot.workspaceId)))?.value;
    const { startCommit, startBranch, parentSnapshot, changesFrom } = source ?? {};
    const last = yield* workspaceBefore(threadId);
    const origin = {
      ...(startCommit && { startCommit }),
      ...(startBranch && { startBranch }),
      ...(parentSnapshot && { parentSnapshot }),
      ...(changesFrom && { changesFrom }),
      // Another thread's record, or one from before a return, says nothing about the folder now.
      ...(parentSnapshot &&
        parentSnapshot === last?.parentSnapshot &&
        last.changesFolder && { changesFolder: last.changesFolder }),
    };
    const lost = result.refsLost && { refsLost: result.refsLost };
    const machineFolder = yield* folderBefore(threadId, last);
    return {
      workspaceId,
      target,
      roots,
      revision,
      snapshotDigest,
      ...origin,
      ...lost,
      ...(machineFolder && { machineFolder }),
    };
  });

  const prepare = Effect.fn("ComputeWorkspaces.prepare")(function* (
    access: ComputeWorkspaceAccess,
    source: ComputeWorkspaceSource,
    uncommitted?: boolean,
  ): Effect.fn.Return<ComputeWorkspace, ReturnType<typeof failure>> {
    const { threadId, workspaceId, target, roots, policyRevision } = access;
    if (source.kind === "worker") {
      for (const root of roots) {
        const operation = { kind: "list", path: root } as const;
        const listed = yield* access.request({ kind: "dispatch", operation });
        if (listed.kind !== "entries") return yield* failure("unavailable", "protocol");
      }
      return { workspaceId, target, roots, revision: 1, snapshotDigest: null };
    }
    // A project has one tree to import, so there is nothing to say which other root gets what.
    const [root] = roots;
    if (!root || roots.length > 1) return yield* failure("unsupported_surface", "roots");
    const cwd = yield* projectFolder(threadId);
    const { base, withheld } = yield* attempt(() =>
      importRevision(cwd, source.commit, blobs, source.branch),
    );
    const { entries, stayed } = uncommitted
      ? yield* attempt(() => importChanges(cwd, base.commit, blobs))
      : { entries: [], stayed: [] };
    const { leftOut } = leftOutFields(stayed);
    const changesFolder = entries.length ? yield* ownWorktree(threadId) : undefined;
    const treeDigest = yield* attempt(() => blobs.put(baseBytes(base)));
    const content: ManifestContent = {
      workspaceId,
      revision: 1,
      policyRevision,
      bases: [{ root, commit: base.commit, treeDigest }],
      entries,
      ...withheldFields([withheld]),
    };
    const snapshot: ComputeSnapshotManifest = {
      ...content,
      digest: yield* attempt(() => blobs.put(manifestBytes(content))),
      verifiedAtMs: yield* Clock.currentTimeMillis,
    };
    const workspace = yield* restore(access, snapshot);
    yield* written(yield* storage(store.snapshots.insert(snapshot)));
    const { commit: startCommit, branch: startBranch } = base;
    return {
      ...workspace,
      ...(startCommit && { startCommit }),
      ...(startCommit && startBranch && { startBranch }),
      ...(entries.length && { parentSnapshot: snapshot.digest, changesFrom: "machine" as const }),
      ...(changesFolder && { changesFolder }),
      ...(leftOut && { stayed: leftOut }),
    };
  });

  const capture = Effect.fn("ComputeWorkspaces.capture")(function* (
    access: ComputeWorkspaceAccess,
    asked: ComputeCaptureRequest,
  ) {
    const { workspaceId, roots, policyRevision } = access;
    const { value: workspace } = yield* required(
      yield* storage(store.workspaces.get(workspaceId)),
      "workspace",
    );
    const revision = workspace.revision + 1;
    const result = yield* access.request({
      kind: "capture",
      revision,
      twoPacks: true,
      ...asked,
      ...(workspace.startCommit && { start: workspace.startCommit }),
    });
    if (result.kind === "approval") return result.exceptions;
    if (result.kind !== "manifest") return yield* failure("snapshot_mismatch", "protocol");
    yield* download(access, [result.digest]);
    const manifest = yield* attempt(async () => readManifest(await blobs.read(result.digest)));
    if (
      manifest.workspaceId !== workspaceId ||
      manifest.revision !== revision ||
      manifest.policyRevision !== policyRevision ||
      fingerprint(manifest.bases.map(({ root }) => root)) !== fingerprint(roots)
    )
      return yield* failure("snapshot_mismatch", "workspace");
    yield* contents(manifest, (ids) => download(access, ids));
    yield* attempt(async () => {
      for (const { value } of manifest.entries)
        if (value.kind === "file" && (await blobs.size(value.digest)) !== value.sizeBytes)
          throw failure("snapshot_mismatch", "digest");
    });
    return { ...manifest, digest: result.digest, verifiedAtMs: yield* Clock.currentTimeMillis };
  });

  const imported = (input: Omit<CommitImport, "scratch">) =>
    fileSystem.makeTempDirectoryScoped({ directory: path.join(stateDir, "compute") }).pipe(
      storage,
      Effect.flatMap((scratch) => attempt(() => importCommits({ ...input, scratch }, blobs))),
      Effect.scoped,
    );

  /** What of `started` nobody changed since in the folder it came from, and what the save changed. */
  const stillInWorktree = Effect.fn("ComputeWorkspaces.stillInWorktree")(function* (
    threadId: ThreadId,
    folder: string,
    started: ComputeSnapshotManifest["entries"],
    save: ComputeDigest,
  ) {
    const { worktreePath } = yield* storage(projections.getThread(threadId));
    const saved = yield* storage(store.snapshots.get(save));
    if (worktreePath !== folder || !saved) return undefined;
    const files = yield* attempt(() => unchangedIn(folder, started));
    return { files, changed: changedSince(started, saved.value.entries) };
  });

  const commitsTo = Effect.fn("ComputeWorkspaces.commitsTo")(function* (
    branch: string,
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
    asked: ComputeCommitsRequest,
  ) {
    const { threadId, apply, expectedHead, packed, uncommitted, message, replacesWith } = asked;
    const { value: workspace } = yield* required(
      yield* storage(store.workspaces.get(from.workspaceId)),
      "workspace",
    );
    const start = workspace.startCommit;
    // It was filled by its worker, so nothing here says where its history belongs.
    if (!start) return yield* failure("unsupported_surface", "workspace");
    const cwd = yield* projectFolder(threadId);
    const tip = yield* attempt(() => branchTip({ cwd }, branch));
    const inherited = workspace.parentSnapshot
      ? yield* storage(store.snapshots.get(workspace.parentSnapshot))
      : null;
    const sent = Effect.fnUntraced(function* (worker: ComputeWorkspaceAccess) {
      const result = yield* worker.request({ kind: "commits", start, tip });
      if (result.kind !== "commits") return yield* failure("snapshot_mismatch", "protocol");
      return { ...result, packs: result.pack ? [result.pack] : [], changes: [] };
    });
    const result =
      "request" in from
        ? yield* sent(from)
        : yield* attempt(() => savedCommits(from, blobs, inherited?.value.entries));
    const { head, packs } = result;
    if (!head) return yield* failure("not_found", "workspace");
    if (expectedHead && expectedHead !== head) return yield* failure("busy", "workspace");
    if ("request" in from) yield* download(from, packs);
    const changes = uncommitted || message ? result.changes : [];
    const received = { ...result, head, changes, message };
    const { changesFolder } = workspace;
    const stillThere =
      replacesWith && changesFolder && inherited
        ? yield* stillInWorktree(threadId, changesFolder, inherited.value.entries, replacesWith)
        : undefined;
    const input = { cwd, start, branch, tip, apply, packed, received, stillThere };
    const found = yield* imported(input);
    return "request" in from ? found : { ...found, savedAtMs: from.verifiedAtMs };
  });

  const commits = Effect.fn("ComputeWorkspaces.commits")(function* (
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
    asked: ComputeCommitsRequest,
  ) {
    const { own, message, expectedHead } = asked;
    let input = asked;
    if (message && expectedHead && "request" in from) {
      const made = yield* from.request({ kind: "commit", message, expectedHead });
      if (made.kind !== "committed") return yield* failure("snapshot_mismatch", "protocol");
      input = { ...asked, expectedHead: made.head };
    }
    const first = yield* commitsTo(input.branch ?? own, from, input);
    const taken = ({ problems: [problem] }: ComputeCommits) =>
      problem && isTaken(problem.rule) ? problem.rule : null;
    const reason = input.branch ? null : taken(first);
    if (!reason) return first;
    for (let at = 2; at < 100; at++) {
      const branch = `${own}-${at}`;
      const next = yield* commitsTo(branch, from, input);
      if (!taken(next)) return { ...next, instead: { branch, reason } };
    }
    return first;
  });

  const inFolder = Effect.mapError((error: ComputeFailure) =>
    error.code === "unavailable" && error.reason === "workspace"
      ? failure("unavailable", "folder")
      : error,
  );

  const arriveIn = Effect.fn("ComputeWorkspaces.arrive")(function* (
    folder: string,
    snapshot: ComputeSnapshotManifest,
    { changes, brought }: Parameters<ComputeWorkspacePort["arrive"]>[2],
  ): Effect.fn.Return<ComputeArrival, ReturnType<typeof failure>> {
    const { value: workspace } = yield* required(
      yield* storage(store.workspaces.get(snapshot.workspaceId)),
      "workspace",
    );
    const { startCommit: start, parentSnapshot, changesFolder, machineFolder } = workspace;
    if (!start) return yield* failure("unsupported_surface", "workspace");
    const { head, ...saved } = yield* attempt(() => savedCommits(snapshot, blobs));
    const here = yield* inFolder(attempt(() => checkedOut(folder)));
    const clash = { kind: "clash" as const, files: [], diverged: false };
    const unfinished = yield* inFolder(attempt(() => unfinishedIn(folder)));
    if (unfinished) return { ...clash, unfinished };
    if (machineFolder?.path === folder && machineFolder.branch !== here.branch)
      return { ...clash, branch: { now: here.branch, before: machineFolder.branch } };
    if (!head || !here.commit) return yield* failure("not_found", "workspace");
    const tip = here.commit;
    if (!(yield* attempt(() => descends(tip, head, { cwd: folder })))) {
      const found = yield* imported({
        cwd: folder,
        start,
        branch: here.branch ?? tip,
        tip,
        apply: true,
        forCheckout: true,
        brought: brought && (yield* attempt(() => branchTip({ cwd: folder }, brought))),
        received: { ...saved, head, changes: [] },
      });
      if (found.problems[0]?.rule === "diverged") return { ...clash, diverged: true };
      if (found.problems.length) return { kind: "problems", commits: found };
    }
    // The files of any other folder say nothing about what is in this one.
    const first =
      changesFolder === folder &&
      parentSnapshot &&
      (yield* storage(store.snapshots.get(parentSnapshot)));
    const entries = changes ? snapshot.entries : [];
    const started = first ? first.value.entries : [];
    const files = yield* inFolder(attempt(() => arrive({ folder, head, entries, started }, blobs)));
    if (files === null) return { ...clash, diverged: true };
    if (files.length) return { ...clash, files };
    const uncommitted = new Set(entries.map((entry) => entry.path)).size;
    return { kind: "arrived", branch: here.branch, commits: head !== start, uncommitted };
  });

  const receive = Effect.fn("ComputeWorkspaces.receive")(function* (
    access: ComputeWorkspaceAccess,
    commits: Parameters<ComputeWorkspacePort["receive"]>[1],
  ) {
    yield* upload(access, [commits.pack]);
    const result = yield* access.request({ kind: "receive", ...commits });
    if (result.kind !== "received") return yield* failure("snapshot_mismatch", "protocol");
    return result.branch;
  });

  const machineCommits: ComputeWorkspacePort["machineCommits"] = Effect.fn(
    "ComputeWorkspaces.machineCommits",
  )(function* (threadId, commits) {
    const cwd = yield* projectFolder(threadId);
    return yield* attempt(() => exportCommits({ cwd }, commits, blobs));
  });

  const branchName = Effect.fn("ComputeWorkspaces.branchName")(function* (
    threadId: ThreadId,
    name?: string,
  ) {
    const { title } = yield* storage(projections.getThread(threadId));
    return yield* publish.freeName(yield* projectFolder(threadId), name ?? title);
  });
  const branch = Effect.fnUntraced(function* (threadId: ThreadId, name: string) {
    return yield* publish.branch(yield* projectFolder(threadId), name);
  });
  const isBranchCheckedOut = Effect.fnUntraced(function* (threadId: ThreadId, name: string) {
    const cwd = yield* projectFolder(threadId);
    return yield* attempt(() => isCheckedOut({ cwd }, name));
  });
  const push = Effect.fnUntraced(function* (
    threadId: ThreadId,
    commits: Pick<ComputeCommits, "branch" | "head">,
  ) {
    return yield* publish.push(yield* projectFolder(threadId), commits);
  });

  /** Checkouts this machine's agents load skills from, with the names of those skills. */
  const linkedSkills = Effect.fn("ComputeWorkspaces.linkedSkills")(function* (
    skills: ReadonlyArray<ServerProviderSkill>,
  ) {
    const checkouts = new Map<string, Set<string>>();
    for (const skill of skills) {
      if (!skill.enabled) continue;
      const file = yield* fileSystem.realPath(skill.path).pipe(Effect.orElseSucceed(() => ""));
      const [, checkout, name] = /^(.+)\/skills\/([^/]+)\/SKILL\.md$/.exec(file) ?? [];
      if (!checkout || !name) continue;
      checkouts.set(checkout, (checkouts.get(checkout) ?? new Set()).add(name));
    }
    return checkouts;
  });

  /** Some providers only look for skills when asked about a folder, which may not have happened yet. */
  const threadSkills = Effect.fn("ComputeWorkspaces.threadSkills")(function* (threadId: ThreadId) {
    const { instanceId } = (yield* storage(projections.getThread(threadId))).modelSelection;
    const cwd = yield* projectFolder(threadId);
    const provider = (yield* providers.refreshWorkspaceSnapshot({ instanceId, cwd })).find(
      (candidate) => candidate.instanceId === instanceId,
    );
    const scanned = provider?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
    return scanned?.skills ?? provider?.skills ?? [];
  });

  /** The approved repository must already be here. Nothing is cloned or fetched. */
  const skillRepository = Effect.fn("ComputeWorkspaces.skillRepository")(function* (
    threadId: ThreadId,
    source: ComputeSkillSource,
  ) {
    const wanted = normalizeGitRemoteUrl(source.repository);
    let unread = false;
    const linked = yield* linkedSkills([
      ...(yield* threadSkills(threadId)),
      ...(yield* providers.getProviders).flatMap((p) => p.skills),
    ]);
    const roots = (yield* storage(projects.list())).map((project) => project.workspaceRoot);
    for (const root of [...linked.keys(), ...roots]) {
      const identity = yield* identities.resolve(root).pipe(
        Effect.catchTags({
          RepositoryIdentityUnavailableError: () => {
            unread = true;
            return Effect.succeed(null);
          },
        }),
      );
      if (identity && [identity.canonicalKey, identity.origin?.canonicalKey].includes(wanted))
        return root;
    }
    return yield* failure(unread ? "unavailable" : "not_found", "skill_bundle");
  });

  const disabledSkills = Effect.fn("ComputeWorkspaces.disabledSkills")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* storage(projections.getThread(threadId));
    const current = yield* storage(settings.getSettings);
    return applyThreadToolOverrides(
      resolveProjectSettings(current, thread.projectId).settings,
      thread.toolOverrides,
    ).disabledSkills;
  });

  const keepBundle = Effect.fn("ComputeWorkspaces.keepBundle")(function* (
    bundle: ComputeSkillBundle,
  ) {
    if (!(yield* storage(store.skillBundles.get(bundle.digest))))
      yield* storage(store.skillBundles.insert(bundle));
    return bundle;
  });

  /**
   * The skills this thread's agent already loads on this machine, at their merged commit, or those
   * of the run it starts from. Whatever is wrong with them, the thread still gets its sandbox.
   */
  const approvedSkills = Effect.fn("ComputeWorkspaces.approvedSkills")(
    function* (threadId: ThreadId) {
      const { runs } = yield* storage(projections.getThreadRecords(threadId, ["runs"]));
      for (const { workspacePreparation: from } of runs) {
        if (from?.type !== "root" || !from.fromRun) continue;
        const { threadId: source, runId } = from.fromRun;
        const [start] = yield* storage(store.runs.attempts(source, runId));
        if (!start?.value.skills) return null;
        const { repository, commit, selection } = start.value.skills;
        return { repository, commit, selection };
      }
      const disabled = yield* disabledSkills(threadId);
      const linked = yield* linkedSkills(yield* threadSkills(threadId));
      for (const [checkout, names] of linked) {
        const identity = yield* identities.resolve(checkout).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("Skills not used in sandboxes", { checkout, error }),
          ),
          Effect.orElseSucceed(() => null),
        );
        if (!identity) continue;
        const allowed = [...names].filter((name) => !isSkillDisabled(disabled, name));
        const approved = yield* Effect.tryPromise({
          try: () => buildApproved(checkout, identity.canonicalKey, allowed, blobs),
          catch: (error) =>
            isFailure(error) || isRefused(error) ? error : failure("unavailable", "skill_bundle"),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("Skills not used in sandboxes", { checkout, error }),
          ),
          Effect.orElseSucceed(() => null),
        );
        if (!approved) continue;
        const { bundle, left } = approved;
        if (left.length) yield* Effect.logWarning("Skills left out of a sandbox", { left });
        yield* keepBundle(bundle);
        const { repository, commit, selection } = bundle;
        return { repository, commit, selection };
      }
      return null;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("A sandbox starts without skills", { cause }).pipe(Effect.as(null)),
    ),
  );

  const skillDisabled = (threadId: ThreadId, name: string) =>
    disabledSkills(threadId).pipe(Effect.map((disabled) => isSkillDisabled(disabled, name)));

  const skillBundle = Effect.fn("ComputeWorkspaces.skillBundle")(function* (
    threadId: ThreadId,
    source: ComputeSkillSource,
    disabled: ReadonlyArray<string>,
    bound: ComputeDigest | null,
  ): Effect.fn.Return<ComputeSkillBundle, ReturnType<typeof failure>> {
    const sourceOf = ({ repository, commit, selection }: ComputeSkillSource) =>
      fingerprint({ repository, commit, selection });
    // A bound thread keeps its bundle until the grant or the binding changes.
    const current = bound ? yield* storage(store.skillBundles.get(bound)) : null;
    if (current && sourceOf(current.value) === sourceOf(source)) return current.value;
    const cwd = yield* skillRepository(threadId, source);
    const bundle = yield* Effect.tryPromise({
      try: () => buildSkillBundle(cwd, source, disabled, blobs),
      catch: (error) =>
        isFailure(error) || isRefused(error) ? error : failure("unavailable", "skill_bundle"),
    }).pipe(
      Effect.catchTags({
        SkillBundleRefused: ({ detail }) =>
          Effect.logWarning("Skill bundle refused", { detail }).pipe(
            Effect.andThen(Effect.fail(failure("invalid_request", "skill_bundle"))),
          ),
      }),
    );
    return yield* keepBundle(bundle);
  });

  const installSkills = Effect.fn("ComputeWorkspaces.installSkills")(function* (
    access: ComputeWorkspaceAccess,
    bundle: ComputeSkillBundle,
  ) {
    const install = access.request({ kind: "installSkills", manifest: bundle.digest });
    const result = yield* install.pipe(
      // The worker checks what it has installed first, and only then asks for content.
      Effect.catchIf(
        (error) => error.code === "snapshot_mismatch",
        () =>
          upload(access, [bundle.digest, ...bundle.files.map((file) => file.digest)]).pipe(
            Effect.andThen(install),
          ),
      ),
    );
    if (result.kind !== "ack") return yield* failure("snapshot_mismatch", "skill_bundle");
  });

  // Files stay for the life of a sandbox, so each is asked about once.
  const attached = new Set<string>();

  const attachFile = Effect.fn("ComputeWorkspaces.attachFile")(function* (
    access: ComputeWorkspaceAccess,
    file: string,
  ) {
    const name = path.basename(file);
    const key = [access.target.targetId, access.target.generation, name].join("/");
    if (attached.has(key)) return;
    const { size } = yield* fileSystem
      .stat(file)
      .pipe(Effect.mapError(() => failure("not_found", "digest")));
    const sizeBytes = Number(size);
    const digest = yield* attempt(() => hashFile(file));
    const place = access.request({ kind: "attach", name, digest, sizeBytes });
    const isMissing = (error: { readonly code: string }) => error.code === "snapshot_mismatch";
    yield* place.pipe(
      Effect.catchIf(isMissing, () =>
        send(access, digest, file, sizeBytes).pipe(Effect.andThen(place)),
      ),
      // A capture at the same time clears what is only half sent.
      Effect.retry({ times: 2, while: isMissing }),
    );
    attached.add(key);
  });

  const attach = Effect.fn("ComputeWorkspaces.attach")(function* (
    access: ComputeWorkspaceAccess,
    attachment: ChatAttachment,
  ) {
    const file = resolveAttachmentPath({ attachmentsDir, attachment });
    if (!file) return yield* failure("not_found", "digest");
    yield* attachFile(access, file);
    const extracted = yield* resolveExtractedTextPath(file).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    if (extracted) yield* attachFile(access, extracted);
  });

  const context = Effect.fn("ComputeWorkspaces.context")(function* (
    access: ComputeWorkspaceAccess,
    binding: ComputeBinding,
    userInstructions = "",
  ) {
    const own = yield* readInstructions(access, userInstructions.length);
    const instructions = [userInstructions, own && `Workspace instructions\n${own}`]
      .filter(Boolean)
      .join("\n\n");
    // A run record names these by digest, so the text has to outlive the worker.
    if (instructions) yield* attempt(() => blobs.put(Buffer.from(instructions, "utf8")));
    if (!access.skills) return { instructions, skillIndex: "", skillDigest: null };
    const disabled = yield* disabledSkills(access.threadId);
    const bundle = yield* skillBundle(
      access.threadId,
      access.skills,
      disabled,
      binding.skillDigest,
    );
    yield* installSkills(access, bundle);
    const index = yield* attempt(() => skillIndex(bundle, disabled, blobs));
    return { instructions, skillIndex: index, skillDigest: bundle.digest };
  });

  const keptBytes = (snapshot: ComputeSnapshotManifest) =>
    attempt(async () => {
      let total = 0;
      for (const [id, size] of await snapshotContents(blobs, snapshot)) {
        if (size === null || !(await blobs.renew(id))) return null;
        total += size;
      }
      return total;
    });

  const runFile = Effect.fnUntraced(function* (
    { attemptId, instructionsDigest }: ComputeRunRecord,
    file: "log" | "instructions",
  ) {
    const at =
      file === "log"
        ? path.join(logs, runLogName(attemptId))
        : instructionsDigest && blobs.path(instructionsDigest);
    if (!at) return null;
    return yield* fileSystem.stat(at).pipe(
      Effect.map(({ size }) => ({ path: at, sizeBytes: Number(size) })),
      Effect.orElseSucceed(() => null),
    );
  });

  return ComputeWorkspaces.of({
    prepare,
    capture,
    commits,
    arrive: arriveIn,
    projectFolder,
    receive,
    machineCommits,
    branchName,
    branch,
    isCheckedOut: isBranchCheckedOut,
    push,
    restore,
    attach,
    context,
    approvedSkills,
    skillDisabled,
    keptBytes,
    runFile,
  });
});

export const layer = Layer.effect(ComputeWorkspaces, make);
