import {
  isSavedValueLength,
  savedValueNameProblem,
  type ChatAttachment,
  type ComputeBinding,
  type ComputeChanges,
  type ComputeCommitProblem,
  type ComputeCommits,
  type ComputeDigest,
  type ComputeFailure,
  type ComputeFileSearch,
  type ComputeKept,
  type ComputeLeftOut,
  type ComputeRunRecord,
  type ComputeSkillBundle,
  type ComputeSkillSource,
  type ComputeSnapshotManifest,
  type ComputeWorkspace,
  type ComputeWorkspaceSource,
  type OrchestrationV2AppThread,
  type ServerProviderSkill,
  type ThreadId,
} from "@t3tools/contracts";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { RepositoryIdentityResolver } from "../../project/RepositoryIdentityResolver.ts";
import { resolveExtractedTextPath } from "../../provider/DocumentText.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import * as ThreadModelEnv from "../../modelEnv/ThreadModelEnv.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../../worktreesDirectory.ts";
import type {
  ComputeArrival,
  ComputeCaptureRequest,
  ComputeCommitsRequest,
  ComputeWorkspaceAccess,
  ComputeWorkspacePort,
} from "../ComputePorts.ts";
import { ComputeStore } from "../ComputeStore.ts";
import { failure, fingerprint, keepFolder, required, sameTarget, written } from "../Core.ts";
import { workspaceId as newWorkspaceId } from "../WorkspaceAccess.ts";
import {
  addedSavedValue,
  countSavedValues,
  heldValue,
  hideSavedValues,
  type ComputeSavedValue,
  type SavedValueCounts,
} from "../SavedValues.ts";
import {
  approvedSkills as buildApproved,
  buildSkillBundle,
  isRefused,
  skillIndex,
} from "../skills/Bundle.ts";
import { projectSkillIndex, projectSkills } from "../skills/Project.ts";
import { CopyMoved } from "../WorkspaceAccess.ts";
import { sandboxAttachmentPath } from "./Attach.ts";
import { hashFile, openBlobs } from "./Blobs.ts";
import {
  branchTip,
  checkedOut,
  countInBlobs,
  descends,
  exportCommits,
  importCommits,
  isCheckedOut,
  layerTips,
  savedCommits,
  unfinishedIn,
  type CommitImport,
} from "./Commits.ts";
import { attempt, isFailure } from "./Failure.ts";
import {
  copyBytes,
  fullPacks,
  hasPacked,
  importChanges,
  importFolder,
  importRevision,
  readAuthor,
} from "./Import.ts";
import { readInstructions } from "./Instructions.ts";
import {
  bySize,
  keptBlobs,
  KeptCut,
  KeptPatience,
  keptSoFar,
  NO_PATIENCE,
  writeKept,
} from "./Kept.ts";
import { staysInSandbox } from "./Policy.ts";
import { readProjectTools } from "./ProjectTools.ts";
import {
  baseBytes,
  checkSize,
  entryBlobs,
  leftOutFields,
  manifestBytes,
  packsOf,
  readBase,
  readManifest,
  readUncommitted,
  withheldFields,
  withoutFiles,
  type ManifestContent,
  type WorkspaceBase,
} from "./Manifest.ts";
import { makePublish } from "./Publish.ts";
import { removeUnused, snapshotContents } from "./Retention.ts";
import { forgetRetiredValues } from "./RetiredValues.ts";
import { arrive, changedSince, unchangedIn } from "./Return.ts";
import { runLogName, runLogs } from "./RunLogs.ts";
import { changesOfCommit } from "./Changes.ts";
import {
  openSave,
  savedChanges,
  savedFile,
  savedFiles,
  savedPaths,
  searchSaved,
} from "./SavedFiles.ts";
import { makeTransfer, reuse, send } from "./Transfer.ts";
import { headEntries } from "./Tree.ts";

/** The threads of a project that fill their folders in one sandbox. */
interface Turns {
  /** What the sandbox knows the project by. */
  readonly project: ComputeDigest;
  readonly lock: Semaphore.Semaphore;
  /** Tells for each of them that a copy moves, also for those that wait for it. */
  readonly moved: Set<Effect.Effect<void>>;
  /** The last one sent. Its thread is not bound yet, so nothing else says that it is there. */
  pack: WorkspaceBase["pack"];
  /** The last one failed. */
  failed: boolean;
}

const skillContents = ({ digest, files }: ComputeSkillBundle) => [
  digest,
  ...files.map((file) => file.digest),
];

/** Whether the snapshot's `keep` folder belongs in this workspace. */
const hasOwnKept = (
  { threadId, roots }: Pick<ComputeWorkspaceAccess, "threadId" | "roots">,
  { kept }: Pick<ManifestContent, "kept">,
) => kept?.threadId === threadId && roots[0] !== undefined && keepFolder(roots[0]) !== null;

const isTaken = (rule: ComputeCommitProblem["rule"]) =>
  rule === "diverged" || rule === "checked_out";

type LeftFiles = ComputeLeftOut["files"];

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
  const modelEnv = yield* ThreadModelEnv.make;
  const providers = yield* ProviderRegistry;
  const isManaged = yield* makeIsManagedWorktreePath;
  const blobs = yield* Effect.promise(() => openBlobs(path.join(stateDir, "compute", "blobs")));
  const logs = runLogs(stateDir);
  const { download, upload, uploadMany } = yield* makeTransfer(blobs);
  const publish = yield* makePublish;
  const fullPackOf = fullPacks(blobs);

  /** Copies of `keep` folders for threads that left their sandbox. */
  const keptFolders = path.join(stateDir, "compute", "keep");
  const keptFolder = (threadId: ThreadId) =>
    path.join(keptFolders, fingerprint(["keep", threadId]).slice(0, 32));
  const removeKeptFolders = Effect.gen(function* () {
    if (!(yield* fileSystem.exists(keptFolders))) return;
    const names = yield* fileSystem.readDirectory(keptFolders);
    const here = (yield* store.bindings.withKept()).map(({ value }) => keptFolder(value.threadId));
    for (const folder of names.map((name) => path.join(keptFolders, name)))
      if (!here.includes(folder)) yield* fileSystem.remove(folder, { recursive: true });
  });

  yield* Clock.currentTimeMillis.pipe(
    // Anything newer may belong to a capture or move that is still under way.
    Effect.flatMap((now) => removeUnused(store, blobs, logs, now - 60 * 60_000)),
    Effect.catch((error) => Effect.logWarning("Old snapshots were not removed", { error })),
    Effect.andThen(
      forgetRetiredValues(store, projects, projections, settings).pipe(
        Effect.catch((error) => Effect.logWarning("Old saved values were not removed", { error })),
      ),
    ),
    Effect.andThen(
      removeKeptFolders.pipe(
        Effect.catch((error) => Effect.logWarning("Old kept files were not removed", { error })),
      ),
    ),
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

  /** Whether a thread works for `threadId`: its subagent or side chat, or one of theirs. */
  const worksFor = Effect.fnUntraced(function* (id: ThreadId, threadId: ThreadId) {
    const seen = new Set<ThreadId>();
    let at: ThreadId | null = id;
    while (at && at !== threadId && !seen.has(at)) {
      seen.add(at);
      const lineage: OrchestrationV2AppThread["lineage"] | undefined = (yield* storage(
        projections.findThread(at),
      ))?.lineage;
      at =
        lineage?.relationshipToParent === "subagent" || lineage?.sideChat
          ? lineage.parentThreadId
          : null;
    }
    return at === threadId;
  });

  const ownWorktree = Effect.fn("ComputeWorkspaces.ownWorktree")(function* (threadId: ThreadId) {
    const { worktreePath, projectId } = yield* storage(projections.getThread(threadId));
    const project = Option.getOrNull(yield* storage(projects.get(projectId)));
    if (!worktreePath || !project || !(yield* isManaged(worktreePath))) return undefined;
    const real = (folder: string) =>
      fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
    const folder = yield* real(worktreePath);
    if (folder === (yield* real(project.workspaceRoot))) return undefined;
    const all = yield* storage(projections.getThreadWorktreePaths({ includeArchived: true }));
    for (const other of all) {
      if (other.threadId === threadId || (yield* real(other.worktreePath)) !== folder) continue;
      if (!(yield* worksFor(other.threadId, threadId))) return undefined;
    }
    return worktreePath;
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

  const turnsOf = new Map<string, Turns>();

  /**
   * Threads that start together need the same pack. One at a time makes and sends what it needs, so
   * that the others find it there.
   */
  const inTurn = Effect.fnUntraced(function* <A, E, R>(
    { threadId, target }: ComputeWorkspaceAccess,
    fill: (turns: Turns) => Effect.Effect<A, E, R>,
  ) {
    const project = yield* storage(projections.getThread(threadId)).pipe(
      Effect.map(({ projectId }) => fingerprint(["project", projectId])),
      // It shares with nobody.
      Effect.orElseSucceed(() => fingerprint(["thread", threadId])),
    );
    const key = [target.targetId, target.generation, project].join("/");
    const turns = turnsOf.get(key) ?? {
      project,
      lock: Semaphore.makeUnsafe(1),
      moved: new Set(),
      pack: null,
      failed: false,
    };
    turnsOf.set(key, turns);
    const own = yield* CopyMoved;
    const moved = Effect.suspend(() => own);
    const all = Effect.suspend(() => Effect.all([...turns.moved], { discard: true }));
    const others = Effect.suspend(() =>
      Effect.all(
        [...turns.moved].filter((other) => other !== moved),
        { discard: true },
      ),
    );
    // Where its copy gets stuck, the others don't leave the sandbox with it: the next one tries.
    const holdOthers = Effect.suspend(() =>
      turns.failed ? Effect.never : Effect.forever(Effect.delay(others, "1 minute")),
    );
    turns.moved.add(moved);
    return yield* Effect.andThen(
      all,
      Effect.raceFirst(Effect.provideService(fill(turns), CopyMoved, all), holdOthers),
    ).pipe(
      Effect.onExit((exit) => Effect.sync(() => void (turns.failed = Exit.isFailure(exit)))),
      turns.lock.withPermit,
      Effect.ensuring(Effect.sync(() => turns.moved.delete(moved))),
    );
  });

  /** The snapshot with the folder that a thread gets back. The one it left with is the newest. */
  const keptOf = Effect.fn("ComputeWorkspaces.keptOf")(function* (
    access: ComputeWorkspaceAccess,
    keptIn: ComputeDigest | undefined,
    snapshot?: ComputeSnapshotManifest,
  ) {
    const left = keptIn && (yield* storage(store.snapshots.get(keptIn)))?.value;
    return [left, snapshot].find((one) => one && hasOwnKept(access, one)) || undefined;
  });

  const sendSnapshot = Effect.fn("ComputeWorkspaces.sendSnapshot")(function* (
    access: ComputeWorkspaceAccess,
    snapshot: ComputeSnapshotManifest,
    { project }: Turns,
    withKept: ComputeSnapshotManifest | undefined,
  ) {
    yield* contents(snapshot, (ids) => uploadMany(access, ids, project));
    yield* upload(access, [snapshot.digest]);
    if (!withKept) return;
    if (withKept.digest !== snapshot.digest) yield* upload(access, [withKept.digest]);
    const files = [...keptBlobs(withKept)];
    const here = yield* Effect.filter(files, (digest) =>
      attempt(() => blobs.verify(digest)).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ),
    );
    // As after a time with a T3 that didn't know the folder.
    if (here.length < files.length)
      yield* Effect.logWarning("Kept files are gone", {
        threadId: access.threadId,
        gone: files.length - here.length,
      });
    yield* uploadMany(access, here);
  });

  /** Fills the folder from what was sent. */
  const unpack = Effect.fn("ComputeWorkspaces.unpack")(function* (
    access: ComputeWorkspaceAccess,
    snapshot: ComputeSnapshotManifest,
    withKept: ComputeSnapshotManifest | undefined,
  ): Effect.fn.Return<ComputeWorkspace, ReturnType<typeof failure>> {
    const { threadId, workspaceId, target, roots } = access;
    const { digest: snapshotDigest, revision } = snapshot;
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
      ...(withKept && { kept: withKept.digest }),
    });
    if (result.kind !== "ack") return yield* failure("snapshot_mismatch", "protocol");
    const source = (yield* storage(store.workspaces.get(snapshot.workspaceId)))?.value;
    const { startCommit, startBranch, parentSnapshot, changesFrom, changesOwn, filledAtMs } =
      source ?? {};
    const last = yield* workspaceBefore(threadId);
    const origin = {
      ...(filledAtMs !== undefined && { filledAtMs }),
      ...(startCommit && { startCommit }),
      ...(startBranch && { startBranch }),
      ...(parentSnapshot && { parentSnapshot }),
      ...(changesFrom && { changesFrom }),
      ...(changesOwn && { changesOwn }),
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
      ...(withKept && { keptFrom: withKept.digest }),
    };
  });

  const restore = Effect.fn("ComputeWorkspaces.restore")(function* (
    access: ComputeWorkspaceAccess,
    snapshot: ComputeSnapshotManifest,
    keptIn?: ComputeDigest,
  ): Effect.fn.Return<ComputeWorkspace, ReturnType<typeof failure>> {
    const withKept = yield* keptOf(access, keptIn, snapshot);
    yield* inTurn(access, (turns) => sendSnapshot(access, snapshot, turns, withKept));
    return yield* unpack(access, snapshot, withKept);
  });

  const projectBytes = Effect.fn("ComputeWorkspaces.projectBytes")(function* (threadId: ThreadId) {
    const cwd = yield* projectFolder(threadId);
    return yield* attempt(() => copyBytes(cwd));
  });

  /**
   * The pack another thread of the project has in this sandbox, so that nobody makes and sends it
   * again. It can hold more than the commit needs, but nothing the project's repository hasn't got.
   */
  const packThere = Effect.fn("ComputeWorkspaces.packThere")(function* (
    access: ComputeWorkspaceAccess,
    cwd: string,
    { project, pack: last }: Turns,
  ) {
    const { threadId, target } = access;
    const usable = Effect.fnUntraced(function* (pack: WorkspaceBase["pack"]) {
      if (!pack || !(yield* attempt(() => hasPacked(cwd, blobs.path(pack.digest))))) return null;
      return (yield* reuse(access, pack.digest, project)) ? pack : null;
    });
    const sent = yield* usable(last).pipe(Effect.orElseSucceed(() => null));
    if (sent) return sent;
    const { projectId } = yield* storage(projections.getThread(threadId));
    const packOf = Effect.fnUntraced(function* (binding: ComputeBinding) {
      const { snapshotDigest } = binding;
      if (!snapshotDigest || !sameTarget(binding.target, target)) return null;
      const other = yield* storage(projections.getThread(binding.threadId));
      if (other.projectId !== projectId) return null;
      const [base] = (yield* storage(store.snapshots.get(snapshotDigest)))?.value.bases ?? [];
      if (!base) return null;
      const { pack } = yield* attempt(async () => readBase(await blobs.read(base.treeDigest)));
      return yield* usable(pack);
    });
    for (const { value } of yield* storage(store.bindings.forTarget(target.targetId))) {
      if (!value.binding) continue;
      const pack = yield* packOf(value.binding).pipe(Effect.orElseSucceed(() => null));
      if (pack) return pack;
    }
    return null;
  });

  const prepare = Effect.fn("ComputeWorkspaces.prepare")(function* (
    access: ComputeWorkspaceAccess,
    source: ComputeWorkspaceSource,
    uncommitted?: true | "own",
    keptIn?: ComputeDigest,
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
    const filledAtMs = yield* Clock.currentTimeMillis;
    const withKept = yield* keptOf(access, keptIn);
    const sendFiles = inTurn(
      access,
      Effect.fnUntraced(function* (turns) {
        const earlier = yield* packThere(access, cwd, turns).pipe(Effect.orElseSucceed(() => null));
        const { base, withheld } = yield* attempt(() =>
          importRevision(
            cwd,
            source.commit,
            blobs,
            source.branch,
            earlier,
            fullPackOf(turns.project),
          ),
        ).pipe(Effect.withSpan("ComputeWorkspaces.importRevision"));
        const { entries, stayed } = uncommitted
          ? yield* attempt(() => importChanges(cwd, base.commit, blobs))
          : { entries: [], stayed: [] };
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
        yield* sendSnapshot(access, snapshot, turns, withKept);
        turns.pack = base.pack;
        return { base, snapshot, entries, ...leftOutFields(stayed) };
      }),
    );
    // `context` sends what is missing then, so here a failure stops nothing.
    const [{ base, snapshot, entries, leftOut }] = yield* Effect.all(
      [sendFiles, Effect.ignore(sendSkills(access))],
      { concurrency: 2 },
    );
    const changesFolder = entries.length ? yield* ownWorktree(threadId) : undefined;
    const workspace = yield* unpack(access, snapshot, withKept);
    yield* written(yield* storage(store.snapshots.insert(snapshot)));
    const { commit: startCommit, branch: startBranch } = base;
    return {
      ...workspace,
      filledAtMs,
      ...(startCommit && { startCommit }),
      ...(startCommit && startBranch && { startBranch }),
      ...(entries.length && {
        parentSnapshot: snapshot.digest,
        changesFrom: "machine" as const,
        ...(uncommitted === "own" && changesFolder && { changesOwn: true as const }),
      }),
      ...(changesFolder && { changesFolder }),
      ...(leftOut && { stayed: leftOut }),
    };
  });

  const savedValues = Effect.fn("ComputeWorkspaces.savedValues")(function* (threadId: ThreadId) {
    const thread = yield* storage(projections.findThread(threadId));
    if (!thread) return [];
    const { projectSettingsOverrides } = yield* storage(settings.getSettings);
    const saved = projectSettingsOverrides[thread.projectId]?.savedValues ?? {};
    const current = Object.entries(saved).flatMap(([name, { value, enabled }]) =>
      savedValueNameProblem(name) || !isSavedValueLength(value) ? [] : [{ name, value, enabled }],
    );
    // Read after the settings, so that a value being removed right now is in one of the two.
    const retired = yield* storage(settings.retiredSavedValues(thread.projectId));
    const isCurrent = (value: string) => current.some((one) => one.value === value);
    return [
      ...current,
      ...retired.flatMap(({ name, value }) =>
        isCurrent(value) ? [] : [{ name, value, enabled: false, retired: true }],
      ),
    ];
  });

  const appVariables = Effect.fn("ComputeWorkspaces.appVariables")(function* (
    threadId: ThreadId,
    from: "this-machine" | "a-sandbox",
  ) {
    const thread = yield* storage(projections.findThread(threadId));
    if (!thread) return {};
    const project = yield* storage(projects.get(thread.projectId));
    const variables = yield* modelEnv.forThread({
      threadId,
      projectId: thread.projectId,
      instanceId: thread.modelSelection.instanceId,
      folders: [
        ...(thread.worktreePath === null ? [] : [thread.worktreePath]),
        ...(Option.isSome(project) ? [project.value.workspaceRoot] : []),
      ],
      from,
    });
    return Object.fromEntries(
      Object.entries(variables).map(([name, value]) => [name, Redacted.value(value)]),
    );
  });

  /** What a sandbox's files had at its commit and in the changes it started with, where that can be read. */
  const countAtStart = Effect.fn("ComputeWorkspaces.countAtStart")(
    function* (
      threadId: ThreadId,
      { workspaceId }: Pick<ManifestContent, "workspaceId">,
      paths: ReadonlySet<string>,
      values: ReadonlyArray<ComputeSavedValue>,
    ) {
      const { startCommit: start, parentSnapshot } =
        (yield* storage(store.workspaces.get(workspaceId)))?.value ?? {};
      const byPath = new Map<string, SavedValueCounts[]>();
      const add = (path: string, counts: SavedValueCounts) =>
        byPath.set(path, [...(byPath.get(path) ?? []), counts]);
      const began = parentSnapshot && (yield* storage(store.snapshots.get(parentSnapshot)))?.value;
      if (began)
        yield* attempt(async () => {
          for (const { path, value } of began.entries)
            if (value.kind === "file" && paths.has(path))
              add(path, await countSavedValues(blobs.stream(value.digest), values));
        }).pipe(Effect.ignore);
      if (!start) return byPath;
      const cwd = yield* projectFolder(threadId);
      yield* attempt(async () => {
        const entries = await headEntries(start, { cwd });
        const at = [...paths].flatMap((path) => {
          const object = entries.get(path)?.object;
          return object ? [{ path, object }] : [];
        });
        const counts = await countInBlobs(new Set(at.map(({ object }) => object)), { cwd }, values);
        for (const { path, object } of at) {
          const found = counts.get(object);
          if (found) add(path, found);
        }
      }).pipe(Effect.ignore);
      return byPath;
    },
    Effect.orElseSucceed(() => new Map<string, SavedValueCounts[]>()),
  );

  /** For each thread, the files last looked through that held none of these values. */
  const searched = new Map<ThreadId, { readonly values: string; readonly files: Set<string> }>();
  /** How often each of these files has each value. One without any is left out. */
  const countIn = Effect.fn("ComputeWorkspaces.countIn")(function* (
    threadId: ThreadId,
    ids: Iterable<ComputeDigest>,
    values: ReadonlyArray<ComputeSavedValue>,
  ) {
    const key = fingerprint(values);
    const before = searched.get(threadId);
    const files = new Set<string>();
    const found = new Map<string, SavedValueCounts>();
    yield* attempt(async () => {
      for (const id of ids) {
        const counts =
          before?.values === key && before.files.has(id)
            ? []
            : await countSavedValues(blobs.stream(id), values);
        if (counts.some((times) => times > 0)) found.set(id, counts);
        else files.add(id);
      }
    });
    searched.set(threadId, { values: key, files });
    return found;
  });
  /** The worker can't know a project's values, so what got one there is taken out here. */
  const withoutValues = Effect.fn("ComputeWorkspaces.withoutValues")(function* <
    A extends ManifestContent,
  >(threadId: ThreadId, manifest: A) {
    const values = yield* savedValues(threadId);
    if (!values.length) return manifest;
    const ids = [...entryBlobs(manifest), ...keptBlobs(manifest)];
    const found = yield* countIn(threadId, ids, values);
    if (!found.size) return manifest;
    const holding = manifest.entries.flatMap((entry) => {
      const counts = entry.value.kind === "file" && found.get(entry.value.digest);
      return counts ? [{ entry, counts }] : [];
    });
    const paths = new Set(holding.map(({ entry }) => entry.path));
    const start = yield* countAtStart(threadId, manifest, paths, values);
    const added = holding.flatMap(({ entry, counts }) => {
      const value = addedSavedValue(values, counts, start.get(entry.path) ?? []);
      return value ? [[entry, value] as const] : [];
    });
    return withoutFiles({ ...manifest, ...keptWithout(manifest, values, found) }, new Map(added));
  });

  /** Nothing there came with the project, so any saved value in it was put there. */
  const keptWithout = (
    { kept }: Pick<ManifestContent, "kept">,
    values: ReadonlyArray<ComputeSavedValue>,
    found: ReadonlyMap<string, SavedValueCounts>,
  ): { readonly kept?: ComputeKept } => {
    if (!kept) return {};
    const held = kept.entries.flatMap(({ path, value }) => {
      const counts = value.kind === "file" && found.get(value.digest);
      const one = counts && addedSavedValue(values, counts, []);
      return one ? [{ root: 0, path, reason: "name" as const, ...heldValue(one) }] : [];
    });
    if (!held.length) return { kept };
    const stays = new Set(held.map(({ path }) => path));
    const { leftOut } = kept;
    return {
      kept: {
        ...kept,
        entries: kept.entries.filter(({ path }) => !stays.has(path)),
        leftOut: {
          count: held.length + (leftOut?.count ?? 0),
          files: [...held, ...(leftOut?.files ?? [])].slice(0, 100),
        },
      },
    };
  };

  /**
   * The files of the `keep` folder, once they are here. They get a time of their own, so that no save
   * of the project waits long for them: until then the ones before count, and the next save goes on
   * with what is missing.
   */
  const receiveKept = Effect.fn("ComputeWorkspaces.receiveKept")(function* (
    access: ComputeWorkspaceAccess,
    { kept }: ManifestContent,
    { snapshotDigest, keptFrom }: ComputeWorkspace,
  ): Effect.fn.Return<ComputeKept | undefined, ComputeFailure> {
    if (!kept) return undefined;
    const patience = yield* KeptPatience;
    // Small ones first, so that no large one holds them up.
    const files = keptBlobs({ kept: { ...kept, entries: kept.entries.toSorted(bySize) } });
    const late = kept.older
      ? false
      : patience === NO_PATIENCE ||
        (yield* download(access, files).pipe(
          Effect.as(false),
          Effect.raceFirst(Effect.as(yield* KeptCut, true)),
          Effect.timeoutOrElse({
            duration: patience,
            orElse: () => Effect.succeed(true),
          }),
          Effect.catch(({ code, reason }) =>
            Effect.logInfo("Kept files did not arrive", {
              threadId: access.threadId,
              code,
              reason,
            }).pipe(Effect.as(true)),
          ),
        ));
    if (!late && !kept.older) {
      yield* attempt(async () => {
        for (const { value } of kept.entries)
          if (value.kind === "file" && (await blobs.size(value.digest)) !== value.sizeBytes)
            throw failure("snapshot_mismatch", "digest");
      });
      return kept;
    }
    const last = snapshotDigest
      ? (yield* storage(store.snapshots.get(snapshotDigest)))?.value
      : undefined;
    // The save that a thread started from can be another one's.
    const isSame = last && (last.workspaceId === access.workspaceId || hasOwnKept(access, last));
    // Before its first save here, the files are those it was filled with.
    const first = keptFrom ? (yield* storage(store.snapshots.get(keptFrom)))?.value : undefined;
    const isFirst = last?.workspaceId !== access.workspaceId;
    const before = ((isFirst && first?.kept) || (isSame && last?.kept) || null)?.entries ?? [];
    // The worker could not take the files at all.
    return kept.older
      ? { ...kept, entries: before }
      : yield* attempt(() => keptSoFar(kept, before, blobs));
  });

  const captureHere = Effect.fn("ComputeWorkspaces.captureHere")(function* (
    threadId: ThreadId,
    root: string,
    policyRevision: number,
  ) {
    const cwd = yield* projectFolder(threadId);
    const { base, changes, withheld, left } = yield* attempt(() => importFolder(cwd, blobs)).pipe(
      Effect.retry({ while: ({ code }) => code === "busy", times: 2 }),
    );
    const entries = changes.map(({ path, layer, value }) => ({
      root: 0,
      path,
      layer,
      value,
      approval: "policy" as const,
    }));
    const content: ManifestContent = {
      workspaceId: newWorkspaceId(),
      revision: 1,
      policyRevision,
      bases: [
        {
          root,
          commit: base.commit,
          treeDigest: yield* attempt(() => blobs.put(baseBytes(base))),
        },
      ],
      entries,
      ...withheldFields([withheld]),
      ...leftOutFields(left.map((file) => ({ root: 0, ...file }))),
    };
    yield* attempt(async () => checkSize(content, [base]));
    const snapshot: ComputeSnapshotManifest = {
      ...content,
      digest: yield* attempt(() => blobs.put(manifestBytes(content))),
      verifiedAtMs: yield* Clock.currentTimeMillis,
    };
    yield* written(yield* storage(store.snapshots.insert(snapshot)));
    return snapshot;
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
    const kept = yield* receiveKept(access, manifest, workspace);
    const { kept: _, ...files } = manifest;
    const received = kept === manifest.kept ? manifest : { ...files, ...(kept && { kept }) };
    const saved = yield* withoutValues(access.threadId, received);
    const digest =
      saved === manifest ? result.digest : yield* attempt(() => blobs.put(manifestBytes(saved)));
    return { ...saved, digest, verifiedAtMs: yield* Clock.currentTimeMillis };
  });

  const imported = Effect.fn("ComputeWorkspaces.imported")(function* (
    threadId: ThreadId,
    input: Omit<CommitImport, "scratch" | "values">,
  ) {
    const values = yield* savedValues(threadId);
    return yield* fileSystem
      .makeTempDirectoryScoped({ directory: path.join(stateDir, "compute") })
      .pipe(
        storage,
        Effect.flatMap((scratch) =>
          attempt(() => importCommits({ ...input, scratch, values }, blobs)),
        ),
        Effect.scoped,
      );
  });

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
    const later = saved.value.entries.filter((entry) => !staysInSandbox(entry));
    return { files, changed: changedSince(started, later) };
  });

  /** Of what a commit in the sandbox would take, the files that get a saved value with it. */
  const holding = Effect.fn("ComputeWorkspaces.holding")(function* (
    access: ComputeWorkspaceAccess,
    files: ComputeDigest,
    values: ReadonlyArray<ComputeSavedValue>,
  ): Effect.fn.Return<LeftFiles, ComputeFailure> {
    const { threadId } = access;
    yield* download(access, [files]);
    const listed = yield* attempt(async () => readUncommitted(await blobs.read(files)));
    const ids = new Set(listed.map(({ digest }) => digest));
    yield* download(access, ids);
    const found = yield* countIn(threadId, ids, values);
    const held = listed.filter(({ digest }) => found.has(digest));
    if (!held.length) return [];
    const start = yield* countAtStart(
      threadId,
      access,
      new Set(held.map(({ path }) => path)),
      values,
    );
    const cwd = yield* projectFolder(threadId);
    const objects = new Set(held.flatMap(({ object }) => object ?? []));
    // A commit that never came out is not here, and is refused itself if it added a value.
    const head = yield* attempt(() => countInBlobs(objects, { cwd }, values));
    return held.flatMap(({ path, digest, object = "" }) => {
      const before = [...(start.get(path) ?? []), head.get(object)];
      const value = addedSavedValue(values, found.get(digest) ?? [], before);
      return value ? [{ root: 0, path, reason: "name" as const, ...heldValue(value) }] : [];
    });
  });

  const commitsTo = Effect.fn("ComputeWorkspaces.commitsTo")(function* (
    branch: string,
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
    asked: ComputeCommitsRequest,
    /** What a commit just left out because of saved values. */
    justHeld?: LeftFiles,
  ) {
    const { threadId, apply, expectedHead, packed, uncommitted, message, replacesWith } = asked;
    const { branch: named, layers: made = [] } = asked;
    const { value: workspace } = yield* required(
      yield* storage(store.workspaces.get(from.workspaceId)),
      "workspace",
    );
    const start = asked.start ?? workspace.startCommit;
    // It was filled by its worker, so nothing here says where its history belongs.
    if (!start) return yield* failure("unsupported_surface", "workspace");
    const cwd = yield* projectFolder(threadId);
    const tip = yield* attempt(() => branchTip({ cwd }, branch));
    const layers = yield* attempt(() => layerTips({ cwd }, made));
    const inherited = workspace.parentSnapshot
      ? yield* storage(store.snapshots.get(workspace.parentSnapshot))
      : null;
    const ask = Effect.fnUntraced(function* (worker: ComputeWorkspaceAccess, since: string) {
      const result = yield* worker.request({ kind: "commits", start: since, tip });
      if (result.kind !== "commits") return yield* failure("snapshot_mismatch", "protocol");
      return { ...result, since, packs: result.pack ? [result.pack] : [], changes: [] };
    });
    const sent = Effect.fnUntraced(function* (worker: ComputeWorkspaceAccess) {
      const first = yield* ask(worker, start);
      // A sandbox that started from an upper layer has the lower ones, which don't build on it.
      const result =
        first.ahead === null && tip && named && made.includes(named)
          ? yield* ask(worker, tip)
          : first;
      const { uncommittedFiles = [], leftOut } = result;
      const save = replacesWith && (yield* storage(store.snapshots.get(replacesWith)));
      const held =
        justHeld ??
        ((save && save.value.leftOut?.files) || []).filter(
          ({ path, savedValue }) => savedValue && uncommittedFiles.includes(path),
        );
      const stays = new Set(held.map(({ path }) => path));
      return {
        ...result,
        uncommittedFiles: uncommittedFiles.filter((path) => !stays.has(path)),
        ...(held.length && {
          leftOut: {
            count: held.length + (leftOut?.count ?? 0),
            files: [...held, ...(leftOut?.files ?? [])].slice(0, 100),
          },
        }),
      };
    });
    const result =
      "request" in from
        ? yield* sent(from)
        : {
            ...(yield* attempt(() =>
              savedCommits(
                from,
                blobs,
                // Its own changes are work of the thread like any it does in the sandbox.
                inherited && workspace.changesOwn
                  ? { ...inherited.value, entries: [] }
                  : inherited?.value,
              ),
            )),
            since: start,
          };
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
    const input = {
      cwd,
      start: result.since,
      branch,
      tip,
      named: named !== undefined,
      layers,
      apply,
      packed,
      received,
      stillThere,
    };
    const found = yield* imported(threadId, input);
    return "request" in from ? found : { ...found, savedAtMs: from.verifiedAtMs };
  });

  const opened = Effect.fnUntraced(function* (snapshot: ComputeSnapshotManifest) {
    const scratch = yield* storage(
      fileSystem.makeTempDirectoryScoped({ directory: path.join(stateDir, "compute") }),
    );
    return yield* attempt(() => openSave(scratch, snapshot, blobs));
  });
  const fromSave = Effect.fn("ComputeWorkspaces.fromSave")(function* <A>(
    snapshot: ComputeSnapshotManifest,
    read: (save: Effect.Success<ReturnType<typeof opened>>) => Promise<A>,
  ) {
    return yield* Effect.scoped(
      Effect.flatMap(opened(snapshot), (save) =>
        attempt((signal) => read({ ...save, repository: { ...save.repository, signal } })),
      ),
    );
  });

  const root = ({ roots: [root, ...others] }: ComputeWorkspaceAccess) =>
    root && !others.length ? Effect.succeed(root) : failure("unsupported_surface", "roots");

  const files = Effect.fn("ComputeWorkspaces.files")(function* (
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
    folder: string,
  ) {
    if (!("request" in from)) return yield* fromSave(from, (save) => savedFiles(save, folder));
    const operation = { kind: "list", path: path.join(yield* root(from), folder) } as const;
    const result = yield* from.request({ kind: "dispatch", operation });
    if (result.kind !== "entries") return yield* failure("unavailable", "protocol");
    const { entries, truncated } = result;
    return {
      entries: entries.map((entry) => ({ name: path.basename(entry.path), kind: entry.type })),
      truncated,
    };
  });

  const file = Effect.fn("ComputeWorkspaces.file")(function* (
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
    name: string,
  ) {
    if (!("request" in from)) return yield* fromSave(from, (save) => savedFile(save, name));
    const operation = { kind: "read", path: path.join(yield* root(from), name) } as const;
    const result = yield* from.request({ kind: "dispatch", operation });
    if (result.kind !== "content") return yield* failure("unavailable", "protocol");
    const { content, digest, truncated } = result;
    return { content, digest, truncated };
  });

  /** Keeps what was read from the last saves, one read at a time: a save never changes. */
  const kept = <A>() => {
    const known = new Map<string, A>();
    const reading = Semaphore.makeUnsafe(1);
    return (key: string, read: Effect.Effect<A, ReturnType<typeof failure>>) => {
      const unlessKnown = (otherwise: typeof read) =>
        Effect.suspend(() => {
          const found = known.get(key);
          return found === undefined ? otherwise : Effect.succeed(found);
        });
      const fresh = Effect.tap(read, (found) =>
        Effect.sync(() => {
          known.set(key, found);
          for (const oldest of known.keys()) if (known.size > 8) known.delete(oldest);
        }),
      );
      return unlessKnown(reading.withPermit(unlessKnown(fresh)));
    };
  };
  const compared = kept<ComputeChanges>();
  const listed = kept<Awaited<ReturnType<typeof savedPaths>>>();

  const searchFiles = Effect.fn("ComputeWorkspaces.searchFiles")(function* (
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
    search: ComputeFileSearch,
  ) {
    if (!("request" in from)) {
      const paths = yield* listed(from.digest, fromSave(from, savedPaths));
      return yield* attempt(() => searchSaved(paths, search));
    }
    yield* root(from);
    const result = yield* from.request({ kind: "searchFiles", ...search }).pipe(
      // One that went silent must not hold up what is typed next: the last save has an answer.
      Effect.timeoutOrElse({
        duration: "3 seconds",
        orElse: () => Effect.fail(failure("unavailable", "channel")),
      }),
    );
    if (result.kind !== "foundFiles") return yield* failure("unavailable", "protocol");
    return result.found;
  });

  const changes = Effect.fn("ComputeWorkspaces.changes")(function* (
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
  ) {
    const start = (yield* storage(store.workspaces.get(from.workspaceId)))?.value.startCommit;
    if (!("request" in from)) {
      const found = yield* compared(
        fingerprint([from.digest, start]),
        fromSave(from, (save) => savedChanges(save, start)),
      );
      return {
        ...found,
        ...(from.leftOut && { leftOut: from.leftOut.count }),
        ...(from.withheldCount > 0 && { withheldUnknown: true as const }),
      };
    }
    const result = yield* from.request({ kind: "changes", ...(start && { start }) });
    if (result.kind !== "changes") return yield* failure("unavailable", "protocol");
    return result.changes;
  });

  const commitChanges = Effect.fn("ComputeWorkspaces.commitChanges")(function* (
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
    commit: string,
  ) {
    if (!("request" in from))
      return yield* fromSave(from, ({ repository }) => changesOfCommit(repository, commit));
    const result = yield* from.request({ kind: "changes", commit });
    if (result.kind !== "changes") return yield* failure("unavailable", "protocol");
    // Its worker is older than this request.
    if (!result.commit) return yield* failure("unsupported_surface", "outdated");
    return { ...result.commit, changes: result.changes };
  });

  const commits = Effect.fn("ComputeWorkspaces.commits")(function* (
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
    asked: ComputeCommitsRequest,
  ) {
    const { own, message, expectedHead } = asked;
    let input = asked;
    let held: LeftFiles | undefined;
    if (message && expectedHead && "request" in from) {
      const commit = { kind: "commit", message, expectedHead } as const;
      // The worker can't know a project's values, so what it would commit is looked through here.
      const values = yield* savedValues(from.threadId);
      let made = yield* from.request(values.length ? { ...commit, list: true } : commit);
      if (made.kind === "uncommitted") {
        held = yield* holding(from, made.files, values);
        made = yield* from.request({ ...commit, without: held.map(({ path }) => path) });
      }
      if (made.kind !== "committed") return yield* failure("snapshot_mismatch", "protocol");
      input = { ...asked, expectedHead: made.head };
    }
    const first = yield* commitsTo(input.branch ?? own, from, input, held);
    const taken = ({ problems: [problem] }: ComputeCommits) =>
      problem && !problem.layer && isTaken(problem.rule) ? problem.rule : null;
    const reason = taken(first);
    if (!reason) return first;
    // A branch that a person names can have commits that never were in the sandbox.
    if (input.branch) return reason === "diverged" ? Struct.omit(first, ["brought"]) : first;
    let brought = first.brought ?? [];
    for (let at = 2; at < 100; at++) {
      const branch = `${own}-${at}`;
      const next = yield* commitsTo(branch, from, input, held);
      const newer = next.brought ?? [];
      const known = new Set(newer.map(({ id }) => id));
      brought = [...newer, ...brought.filter(({ id }) => !known.has(id))];
      if (!taken(next))
        return { ...next, ...(brought.length && { brought }), instead: { branch, reason } };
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
    { threadId, changes, brought }: Parameters<ComputeWorkspacePort["arrive"]>[2],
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
      const found = yield* imported(threadId, {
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
    const entries = changes ? snapshot.entries.filter((entry) => !staysInSandbox(entry)) : [];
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
    return yield* attempt(() => exportCommits({ cwd }, { ...commits, toSandbox: true }, blobs));
  });
  const pack = Effect.fn("ComputeWorkspaces.pack")(function* (
    access: ComputeWorkspaceAccess,
    path: string,
  ) {
    const result = yield* access.request({ kind: "pack", path });
    if (result.kind !== "packed") return yield* failure("snapshot_mismatch", "protocol");
    const { digest, sizeBytes } = result;
    yield* download(access, [digest]);
    if ((yield* attempt(() => blobs.size(digest))) !== sizeBytes)
      return yield* failure("snapshot_mismatch", "digest");
    return { digest, sizeBytes };
  });
  const sendArchive: ComputeWorkspacePort["send"] = (to, { digest, sizeBytes }) =>
    send(to, digest, blobs.path(digest), sizeBytes).pipe(
      // A slow line takes longer than unused content is kept.
      Effect.raceFirst(
        attempt(() => blobs.renew(digest)).pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced("10 minutes")),
          Effect.andThen(Effect.never),
        ),
      ),
    );

  const branchName = Effect.fn("ComputeWorkspaces.branchName")(function* (
    threadId: ThreadId,
    name?: string,
  ) {
    const { title } = yield* storage(projections.getThread(threadId));
    return yield* publish.freeName(yield* projectFolder(threadId), name ?? title, title);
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
        () => uploadMany(access, skillContents(bundle)).pipe(Effect.andThen(install)),
      ),
    );
    if (result.kind !== "ack") return yield* failure("snapshot_mismatch", "skill_bundle");
  });

  /** Sends the thread's skills ahead to a new sandbox, for `context` to install. */
  const sendSkills = Effect.fn("ComputeWorkspaces.sendSkills")(function* (
    access: ComputeWorkspaceAccess,
  ) {
    const { threadId, target, skills } = access;
    if (!skills) return;
    const bound = yield* storage(store.bindings.forTarget(target.targetId));
    // With other threads there, it most likely has them.
    if (bound.some(({ value }) => value.threadId !== threadId)) return;
    const bundle = yield* skillBundle(threadId, skills, yield* disabledSkills(threadId), null);
    yield* uploadMany(access, skillContents(bundle));
  });

  // Files stay until their folder is emptied, and who comes back after that has a new workspace.
  const attached = new Set<string>();

  const attachFile = Effect.fn("ComputeWorkspaces.attachFile")(function* (
    access: ComputeWorkspaceAccess,
    file: string,
    name = path.basename(file),
  ) {
    const { targetId, generation } = access.target;
    const key = [targetId, generation, access.workspaceId, ...access.roots, name].join("/");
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
    const { text } = hideSavedValues(yield* savedValues(access.threadId));
    const [read, projects] = yield* Effect.all(
      [readInstructions(access, userInstructions.length), readProjectTools(access)],
      { concurrency: "unbounded" },
    );
    const own = text(read);
    const instructions = [userInstructions, own && `Workspace instructions\n${own}`]
      .filter(Boolean)
      .join("\n\n");
    // A run record names these by digest, so the text has to outlive the worker.
    if (instructions) yield* attempt(() => blobs.put(Buffer.from(instructions, "utf8")));
    const found = yield* projectSkills(access, text);
    if (!access.skills && !found.length)
      return { instructions, projects, skillIndex: "", skillDigest: null };
    const disabled = yield* disabledSkills(access.threadId);
    const ownIndex = text(projectSkillIndex(found, disabled));
    if (!access.skills) return { instructions, projects, skillIndex: ownIndex, skillDigest: null };
    const bundle = yield* skillBundle(
      access.threadId,
      access.skills,
      disabled,
      binding.skillDigest,
    );
    yield* installSkills(access, bundle);
    const index = yield* attempt(() => skillIndex(bundle, disabled, blobs));
    const both = [index, ownIndex].filter(Boolean).join("\n\n");
    return { instructions, projects, skillIndex: both, skillDigest: bundle.digest };
  });

  const readKept = Effect.fn("ComputeWorkspaces.readKept")((digest: ComputeDigest) =>
    attempt(() => blobs.read(digest)),
  );
  const keptHere = Effect.fn("ComputeWorkspaces.keptHere")(function* (
    threadId: ThreadId,
    kept: ComputeKept,
  ) {
    const folder = keptFolder(threadId);
    const left = yield* attempt(() => writeKept(folder, kept, blobs));
    if (left) yield* Effect.logWarning("Kept files not copied to this machine", { threadId, left });
    return folder;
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

  const attachRunFile = Effect.fn("ComputeWorkspaces.attachRunFile")(function* (
    access: ComputeWorkspaceAccess,
    run: ComputeRunRecord,
    file: "log" | "instructions",
  ) {
    const found = yield* runFile(run, file);
    if (!found) return yield* failure("not_found", "digest");
    const extension = file === "log" ? "jsonl" : "md";
    const name = `sandbox-run-${fingerprint(run.attemptId).slice(0, 16)}-${file}.${extension}`;
    yield* attachFile(access, found.path, name);
    return sandboxAttachmentPath(name);
  });

  return ComputeWorkspaces.of({
    prepare,
    capture,
    captureHere,
    commits,
    files,
    file,
    changes,
    searchFiles,
    commitChanges,
    arrive: arriveIn,
    projectFolder,
    ownWorktree,
    copyBytes: projectBytes,
    receive,
    machineCommits,
    pack,
    send: sendArchive,
    branchName,
    branch,
    isCheckedOut: isBranchCheckedOut,
    push,
    restore,
    attach,
    attachRunFile,
    context,
    approvedSkills,
    skillDisabled,
    savedValues,
    appVariables,
    withoutValues,
    keptBytes,
    readKept,
    keptHere,
    runFile,
  });
});

export const layer = Layer.effect(ComputeWorkspaces, make);
