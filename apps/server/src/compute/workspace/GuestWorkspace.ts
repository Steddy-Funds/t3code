// oxlint-disable effecttsgo/node-builtin-import -- This runs in the standalone guest beside the supervisor.
import {
  ComputeCommit,
  ComputeDigest,
  ComputeWorkspaceId,
  NonNegativeInt,
  ThreadId,
  type ComputeInlineOperation,
  type ComputeSnapshotEntry,
  type ComputeWorkerContext,
  type ComputeWorkerResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import type { ComputeGuestWorkspace, ComputeGuestWorkspaceRequest } from "../ComputePorts.ts";
import { digest, failure, fingerprint, keepFolder } from "../Core.ts";
import { installSkills, skillFolder } from "../skills/Install.ts";
import { files, inside, resolvePath, rootDirectory } from "../worker/Files.ts";
import { placeAttachment } from "./Attach.ts";
import { exportBase, refsBeside } from "./Base.ts";
import {
  besidePack,
  isMissing,
  linkFile,
  openBlobs,
  workspaceFolder,
  type Blobs,
} from "./Blobs.ts";
import { changesOfCommit, workspaceChanges } from "./Changes.ts";
import { commitAll, exportCommits, receiveCommits } from "./Commits.ts";
import { attempt, isFailure } from "./Failure.ts";
import { runTo, type JobUser } from "./Git.ts";
import {
  baseBytes,
  captureExceptions,
  checkSize,
  contentDigest,
  entryBlobs,
  leftOutFields,
  manifestBytes,
  packsOf,
  readBase,
  readManifest,
  withheldFields,
  WorkspaceBase,
} from "./Manifest.ts";
import { checkKeptSaved, keptBlobs, saveKept, type KeptSave } from "./Kept.ts";
import { readKnown, updateKnown, writeKnown } from "./Known.ts";
import { pack } from "./Pack.ts";
import { checkReplaceable, clearStaging, occupied, stageRoot, type StagedRoot } from "./Restore.ts";
import { searchWorkspace } from "./Search.ts";
import { readRoot, saveChanges, type LeafCache, type LeftFile, type RootState } from "./Tree.ts";
import { checkWhole } from "./Whole.ts";

type Command<K> = Extract<ComputeGuestWorkspaceRequest["command"], { kind: K }>;

const WorkspaceState = Schema.Struct({
  bindingRevision: NonNegativeInt,
  revision: NonNegativeInt,
  bases: Schema.Array(WorkspaceBase),
  skills: Schema.NullOr(ComputeDigest),
  /** The last capture: what its manifest has, how the folders were, and where their work begins. */
  saved: Schema.optionalKey(
    Schema.Struct({
      content: ComputeDigest,
      seen: ComputeDigest,
      /** How the `keep` folder was. Null where there was none. */
      keptSeen: Schema.optionalKey(Schema.NullOr(Schema.String)),
      start: Schema.NullOr(ComputeCommit),
    }),
  ),
  /** Its folders are being deleted, so nothing can be read from them any more. */
  emptying: Schema.optionalKey(Schema.Literal(true)),
});
type WorkspaceState = typeof WorkspaceState.Type;

/** Who last published a root here, so another thread's files are never replaced. */
const RootClaim = Schema.Struct({
  threadId: ThreadId,
  workspaceId: ComputeWorkspaceId,
  manifest: Schema.NullOr(ComputeDigest),
  published: Schema.Boolean,
  refsLost: Schema.optionalKey(NonNegativeInt),
});
type RootClaim = typeof RootClaim.Type;

const readState = Schema.decodeUnknownSync(Schema.fromJsonString(WorkspaceState));
const readClaim = Schema.decodeUnknownSync(Schema.fromJsonString(RootClaim));

async function readRecord<A>(path: string, decode: (text: string) => A): Promise<A | null> {
  try {
    return decode(await NodeFSP.readFile(path, "utf8"));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function writeRecord(path: string, value: WorkspaceState | RootClaim) {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(`${path}.part`, JSON.stringify(value), { mode: 0o600 });
  await NodeFSP.rename(`${path}.part`, path);
}

function checkRoots(roots: readonly string[]) {
  for (const [at, root] of roots.entries())
    if (
      resolvePath([root], root) !== root ||
      roots.some((other, index) => index !== at && inside(other, root))
    )
      throw failure("denied", "roots");
}

/** A file that is left out may go on growing. */
const seenOf = (roots: ReadonlyArray<{ readonly state: RootState; readonly refs: unknown }>) =>
  fingerprint(roots.map(({ state, refs }) => [{ ...state, leftOut: [] }, refs]));

/** What can be downloaded again, below an account's home. */
const caches = [".cache", ".npm/_cacache", ".local/share/pnpm/store"];

const isBusy = (error: unknown) => isFailure(error) && error.code === "busy";

/**
 * How long something counts among those that run at once. A thread can stop its own save, which then
 * goes on for many minutes and must not hold up the others.
 */
const longestPlace = 2 * 60_000;
/** Each reads all files of a workspace, and more at once can keep the disk from everybody else. */
const savesAtOnce = 2;

function makePlaces(count: number) {
  let taken = 0;
  const waiting: Array<() => void> = [];
  const next = () => {
    while (taken < count && waiting.length) waiting.shift()?.();
  };
  /** Answers with what gives the place back. */
  return () =>
    new Promise<() => void>((resolve) => {
      waiting.push(() => {
        taken++;
        let has = true;
        const late = AbortSignal.timeout(longestPlace);
        const free = () => {
          late.removeEventListener("abort", free);
          if (!has) return;
          has = false;
          taken--;
          next();
        };
        late.addEventListener("abort", free);
        resolve(free);
      });
      next();
    });
}

export interface GuestWorkspaceOptions {
  /** Private to the supervisor. */
  readonly stateDir: string;
  /** Readable by jobs, writable only by the supervisor. */
  readonly skillsDir: string;
  /** As `skillsDir`, for the files attached to messages of threads without an account of their own. */
  readonly attachmentsDir: string;
}

export function makeGuestWorkspace(options: GuestWorkspaceOptions) {
  const { stateDir, skillsDir, attachmentsDir } = options;
  const queues = new Map<string, Promise<unknown>>();
  const exclusive = <A>(queue: string, run: () => Promise<A>): Promise<A> => {
    const next = (queues.get(queue) ?? Promise.resolve()).then(run);
    queues.set(
      queue,
      next.catch(() => undefined),
    );
    return next;
  };
  const places = makePlaces(NodeOS.availableParallelism());
  const saves = makePlaces(savesAtOnce);
  /**
   * One at a time in each account, and in all accounts together as many as there are processors.
   * Saves have places of their own, so that a thread can start while others are saved.
   */
  const inAccount = <A>(user: JobUser | undefined, run: () => Promise<A>, take = places) =>
    exclusive(`account ${user?.uid ?? ""}`, async () => {
      const free = await take();
      try {
        return await run();
      } finally {
        free();
        // The lists of all files pile up to hundreds of megabytes, and only this kind of collection
        // also gives the emptied pages back to the system.
        globalThis.gc?.({ type: "major", execution: "sync", flavor: "last-resort" });
      }
    });
  const folder = (context: ComputeWorkerContext) =>
    NodePath.join(stateDir, workspaceFolder(context.workspaceId));
  const statePath = (context: ComputeWorkerContext) => NodePath.join(folder(context), "state.json");
  /** Only for the worker, as the state: whoever can change it can keep a file out of a save. */
  const knownPath = (context: ComputeWorkerContext) => NodePath.join(folder(context), "known.json");
  const claimPath = (root: string) => NodePath.join(stateDir, "roots", `${digest(root)}.json`);

  const loadState = async (context: ComputeWorkerContext): Promise<WorkspaceState> => {
    const state = await readRecord(statePath(context), readState);
    if (state && (state.bindingRevision > context.bindingRevision || state.emptying))
      throw failure("stale_binding", "workspace");
    return {
      ...(state ?? { revision: 0, bases: [], skills: null }),
      bindingRevision: context.bindingRevision,
    };
  };

  const checkOwn = async ({ roots, workspaceId }: ComputeWorkerContext) => {
    for (const root of roots) {
      const claim = await readRecord(claimPath(root), readClaim);
      if (claim?.workspaceId !== workspaceId || !(await occupied(root)))
        throw failure("not_found", "roots");
    }
  };

  const captureOnce = async (
    context: ComputeWorkerContext,
    command: Command<"capture">,
    previous: WorkspaceState,
    blobs: Blobs,
    user: JobUser | undefined,
    cache: LeafCache,
    { kept, seen: keptSeen }: KeptSave,
  ): Promise<ComputeWorkerResult> => {
    const { roots } = context;
    const { start = null, twoPacks = false, approved = [], leaveOut, unmerged } = command;
    const approvals = new Map<string, Set<string>>();
    const keyOf = ({ root, path }: { readonly root: number; readonly path: string }) =>
      `${root}\0${path}`;
    for (const { digest, ...at } of approved)
      approvals.set(keyOf(at), (approvals.get(keyOf(at)) ?? new Set()).add(digest));
    const read = async () => {
      const result = [];
      for (const [at, root] of roots.entries()) {
        const large = (path: string) =>
          leaveOut === "unapproved" && !approvals.has(keyOf({ root: at, path }));
        const found = await readRoot(root, user, cache, leaveOut && { large, unmerged });
        const refs = found.git ? await refsBeside({ cwd: root, user }, found.commit, start) : [];
        result.push({ root, state: found, refs });
      }
      return result;
    };
    const before = await read();
    const left = new Map<string, LeftFile & { root: number }>();
    for (const [root, { state }] of before.entries())
      for (const file of state.leftOut) left.set(keyOf({ root, ...file }), { root, ...file });
    const found = before.flatMap(({ state: { changes } }, root) =>
      changes.map(({ path, layer, value, exception }) => {
        const approval = exception ? ("exception" as const) : ("policy" as const);
        const entry: ComputeSnapshotEntry = { root, path, layer, value, approval };
        return { entry, exception };
      }),
    );
    const pending = found.filter(({ entry, exception }) => {
      const digests = exception && approvals.get(keyOf(entry));
      return exception && !(digests && (exception === "size" || digests.has(fingerprint(entry))));
    });
    if (leaveOut === "unapproved")
      for (const { entry, exception } of pending) {
        const { root, path, value } = entry;
        const size = value.kind === "file" && { sizeBytes: value.sizeBytes };
        if (exception) left.set(keyOf(entry), { root, path, reason: exception, ...size });
      }
    else {
      const exceptions = captureExceptions(pending.map(({ entry }) => entry));
      if (
        exceptions &&
        (!command.exceptions || fingerprint(command.exceptions) !== fingerprint(exceptions))
      )
        return { kind: "approval", exceptions };
    }
    const entries = found.flatMap(({ entry }) => (left.has(keyOf(entry)) ? [] : [entry]));
    checkSize({ entries }, []);
    const bases: WorkspaceBase[] = [];
    const here = async (base: WorkspaceBase) => {
      for (const { digest } of packsOf(base)) if ((await blobs.size(digest)) === null) return false;
      return true;
    };
    for (const [at, { root, state, refs }] of before.entries()) {
      const saved = state.changes.filter(({ path }) => !left.has(keyOf({ root: at, path })));
      await saveChanges(root, user, { ...state, changes: saved }, blobs);
      const { commit, branch } = state;
      const wanted = refs.length ? fingerprint(refs) : undefined;
      const known = previous.bases.find(
        (base) =>
          base.pack &&
          base.commit === commit &&
          base.beside?.found === wanted &&
          (!start || base.start === start) &&
          (twoPacks || !base.added),
      );
      const earlier = (twoPacks && previous.bases[at]?.pack) || null;
      const options = { cwd: root, user };
      if (known && (await here(known))) bases.push({ ...known, branch });
      else if (commit || refs.length)
        bases.push(await exportBase(options, commit, branch, blobs, { refs, start, earlier }));
      else bases.push({ git: state.git, branch, commit, shallow: [], pack: null });
    }
    const seen = seenOf(before);
    if (seenOf(await read()) !== seen) throw failure("busy", "workspace");
    const treeDigests = await Promise.all(bases.map((base) => blobs.put(baseBytes(base))));
    const content = {
      workspaceId: context.workspaceId,
      revision: command.revision,
      policyRevision: context.policyRevision,
      bases: roots.map((root, at) => ({
        root,
        commit: bases[at]?.commit ?? null,
        treeDigest: treeDigests[at] ?? "",
      })),
      entries,
      ...withheldFields(
        before.map(({ state: { withheld } }, at) => [
          ...new Set([...withheld, ...(bases[at]?.beside?.withheld ?? [])]),
        ]),
      ),
      refsLeft: bases.reduce((total, { beside }) => total + (beside?.left ?? 0), 0),
      ...leftOutFields([...left.values()]),
      ...(kept && { kept }),
    };
    const manifest = await blobs.put(manifestBytes(content));
    const saved = { content: contentDigest(content), seen, keptSeen, start };
    await writeRecord(statePath(context), {
      ...previous,
      revision: command.revision,
      bases,
      saved,
    });
    await blobs.retain(
      new Set([
        manifest,
        ...treeDigests,
        ...bases.flatMap(packsOf).map(({ digest }) => digest),
        ...entryBlobs({ entries }),
        ...keptBlobs({ kept }),
      ]),
    );
    return { kind: "manifest", digest: manifest };
  };

  const capture = async (
    context: ComputeWorkerContext,
    command: Command<"capture">,
    user: JobUser | undefined,
  ) => {
    const state = await loadState(context);
    if (command.revision < state.revision) throw failure("stale_binding", "workspace");
    const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
    const known: LeafCache = command.quick ? await readKnown(knownPath(context)) : new Map();
    const read: LeafCache = new Map(known);
    const keptRead: LeafCache = new Map(known);
    const kept = await saveKept(context, user, keptRead, blobs);
    for (let tries = 1; ; tries++) {
      if (!command.quick) read.clear();
      else if (tries === 3) {
        // A file whose content went unseen never matches the list, however often it is read.
        known.clear();
        read.clear();
      }
      try {
        const result = await captureOnce(context, command, state, blobs, user, read, kept);
        for (const [file, leaf] of keptRead) if (!read.has(file)) read.set(file, leaf);
        await updateKnown(knownPath(context), known, read);
        return result;
      } catch (error) {
        // A process is still writing. Only two identical reads make one snapshot.
        if (!isBusy(error) || tries === 3) throw error;
      }
    }
  };

  const restore = async (
    context: ComputeWorkerContext,
    command: Command<"restore">,
    user: JobUser | undefined,
  ): Promise<ComputeWorkerResult> => {
    const { roots, threadId, workspaceId } = context;
    const state = await loadState(context);
    const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
    const claimed = { threadId, workspaceId, manifest: command.manifest };
    const pending: Array<{ root: string; at: number }> = [];
    let refsLost = 0;
    const done = () => ({ kind: "ack" as const, ...(refsLost && { refsLost }) });
    for (const [at, root] of roots.entries()) {
      const claim = await readRecord(claimPath(root), readClaim);
      const exists = await occupied(root);
      if (
        exists &&
        claim?.published &&
        claim.workspaceId === workspaceId &&
        claim.manifest === command.manifest
      ) {
        refsLost += claim.refsLost ?? 0;
        continue;
      }
      if (exists && claim?.threadId !== threadId) throw failure("busy", "roots");
      pending.push({ root, at });
    }
    if (!pending.length) return done();
    await checkReplaceable(pending.map(({ root }) => root));
    const manifest = readManifest(await blobs.read(command.manifest));
    if (
      manifest.revision !== command.revision ||
      // A thread's folder can have had another path in its last sandbox.
      manifest.bases.length !== roots.length
    )
      throw failure("snapshot_mismatch", "workspace");
    const bases = await Promise.all(
      manifest.bases.map(async ({ treeDigest, commit }) => {
        const base = readBase(await blobs.read(treeDigest));
        if (base.commit !== commit) throw failure("snapshot_mismatch", "digest");
        return base;
      }),
    );
    const scratch = NodePath.join(stateDir, "restore", String(user?.uid ?? "all"));
    await NodeFSP.rm(scratch, { recursive: true, force: true });
    await NodeFSP.mkdir(scratch, { recursive: true, mode: 0o700 });
    for (const { root } of pending) await clearStaging(root, user);
    const staged: Array<StagedRoot & { root: string }> = [];
    let kept: StagedRoot | undefined;
    try {
      for (const { root, at } of pending) {
        const base = bases[at];
        if (!base) throw failure("snapshot_mismatch", "workspace");
        const entries = manifest.entries.filter((entry) => entry.root === at);
        const copy = await stageRoot(scratch, root, base, entries, blobs, user, command.author);
        staged.push({ root, ...copy });
      }
      const keep = roots[0] === undefined ? null : keepFolder(roots[0]);
      if (keep !== null) {
        await checkReplaceable([keep]);
        const base = { git: false, branch: null, commit: null, shallow: [], pack: null };
        const entries = [];
        // One that no store has any more is lost already, and keeps nobody from the rest.
        const from = command.kept ? readManifest(await blobs.read(command.kept)).kept : undefined;
        for (const entry of from?.threadId === threadId ? from.entries : [])
          if (entry.value.kind !== "file" || (await blobs.size(entry.value.digest)) !== null)
            entries.push(entry);
        kept = await stageRoot(scratch, keep, base, entries, blobs, user, undefined, true);
        // Before the roots, whose claim says that everything is there.
        await kept.publish();
      }
      for (const { root, publish, refsLost: lost } of staged) {
        await writeRecord(claimPath(root), { ...claimed, published: false });
        await publish();
        await writeRecord(claimPath(root), { ...claimed, published: true, refsLost: lost });
        refsLost += lost;
      }
    } finally {
      for (const { discard } of [...staged, ...(kept ? [kept] : [])]) await discard();
    }
    await writeRecord(statePath(context), { ...state, revision: manifest.revision, bases });
    // No program had them open yet, so these need no time to settle.
    await writeKnown(
      knownPath(context),
      new Map([...staged, ...(kept ? [kept] : [])].flatMap(({ files }) => [...files])),
    );
    return done();
  };

  /** Refuses unless the snapshot with this content has all that is in the folders, as they are now. */
  const checkSaved = async (
    { roots }: ComputeWorkerContext,
    { saved, bases }: WorkspaceState,
    content: string,
    user: JobUser | undefined,
  ) => {
    if (saved?.content !== content) throw failure("snapshot_mismatch", "workspace");
    const { start } = saved;
    const now = [];
    for (const root of roots) {
      const state = await readRoot(root, user);
      const refs = state.git ? await refsBeside({ cwd: root, user }, state.commit, start) : [];
      now.push({ root, state, refs });
    }
    if (seenOf(now) !== saved.seen) throw failure("snapshot_mismatch", "workspace");
    await checkKeptSaved(roots[0], user, saved.keptSeen ?? null);
    for (const [at, { root, state }] of now.entries())
      await checkWhole({ cwd: root, user }, state, bases[at], start);
  };

  const empty = async (
    context: ComputeWorkerContext,
    { saved, check, folderOnly }: Command<"empty">,
    user: JobUser | undefined,
  ): Promise<ComputeWorkerResult> => {
    const { roots, workspaceId } = context;
    // Threads without an account of their own have their files in one home.
    if (!folderOnly && !(user?.temporary && user.home))
      throw failure("unsupported_surface", "roots");
    const home = user?.home ?? NodePath.dirname(roots[0]!);
    const stale = () => failure("stale_binding", "workspace");
    const state = await readRecord(statePath(context), readState);
    if (state && state.bindingRevision > context.bindingRevision) throw stale();
    const own: string[] = [];
    for (const root of roots) {
      if (!inside(home, root)) throw failure("denied", "roots");
      const claim = await readRecord(claimPath(root), readClaim);
      if (claim?.workspaceId === workspaceId && claim.published) own.push(root);
    }
    if (saved === null) {
      if (state?.saved) throw stale();
      for (const root of roots) await clearStaging(root, user);
    } else if (!state?.emptying) {
      // With neither, an earlier try got to its end and its answer was lost.
      if (check || state || own.length) {
        if (!state || own.length < roots.length) throw stale();
        await checkSaved(context, state, saved, user).catch((error: unknown) => {
          const { code } = isFailure(error) ? error : { code: null };
          throw code === "busy" || code === "snapshot_mismatch"
            ? error
            : failure("unsupported_surface", "workspace");
        });
        if (check) return { kind: "ack" };
        await writeRecord(statePath(context), { ...state, emptying: true });
      }
    }
    if (own.length) {
      // Root's, so it also gets into folders the account closed. It starts in one that only root can
      // replace, and follows no link.
      const nowhere = () => new NodeStream.Writable({ write: (_chunk, _encoding, done) => done() });
      const keep = folderOnly ? [] : own.flatMap((root) => keepFolder(root) ?? []);
      const gone = [
        ...own,
        ...keep,
        ...(folderOnly ? [] : caches.map((at) => NodePath.join(home, at))),
      ]
        .map((path) => path.replace(/[\\*?[]/g, "\\$&"))
        .flatMap((path) => ["-o", "-path", path, "-o", "-path", `${path}/*`])
        .slice(1);
      const below = ["-xdev", "-mindepth", "1"];
      await runTo(
        "find",
        ["-P", home, ...below, "(", ...gone, ")", "-delete"],
        { cwd: "/" },
        nowhere(),
      );
      if (!folderOnly && user?.temporary) {
        const attached = NodePath.join(user.temporary, "attachments");
        await runTo("find", ["-P", attached, ...below, "-delete"], { cwd: "/" }, nowhere());
      }
      for (const root of own) await NodeFSP.rm(claimPath(root), { force: true });
    }
    await NodeFSP.rm(folder(context), { recursive: true, force: true });
    return { kind: "ack" };
  };

  /**
   * Shares what another workspace of the project has. No file is ever changed, and each workspace
   * deletes its own name for it, so the content goes with the last one. Other projects are not
   * looked at, so that no thread can tell from a quick start what those have.
   */
  const reuseBlob = async (
    context: ComputeWorkerContext,
    { digest: id, project }: Command<"reuseBlob">,
  ) => {
    await loadState(context);
    const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
    await NodeFSP.writeFile(NodePath.join(folder(context), "project"), project, { mode: 0o600 });
    if ((await blobs.size(id)) !== null) return;
    const workspaces = NodePath.join(stateDir, "workspaces");
    for (const name of await NodeFSP.readdir(workspaces)) {
      const other = NodePath.join(workspaces, name);
      const from = NodePath.join(other, "blobs", id);
      try {
        if ((await NodeFSP.readFile(NodePath.join(other, "project"), "utf8")) !== project) continue;
        await linkFile(from, blobs.path(id));
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      const [index, own] = [besidePack(from).index, besidePack(blobs.path(id)).index];
      return linkFile(index, own).catch(() => undefined);
    }
    throw failure("not_found", "digest");
  };

  const run = async (
    { context, command }: ComputeGuestWorkspaceRequest,
    user: JobUser | undefined,
    signal: AbortSignal,
  ): Promise<ComputeWorkerResult> => {
    checkRoots(context.roots);
    switch (command.kind) {
      case "capture":
        return inAccount(
          user,
          async () => {
            if (command.unreplaced) await checkOwn(context);
            for (const root of context.roots) await rootDirectory([root], root);
            return capture(context, command, user);
          },
          saves,
        );
      case "commits":
      case "commit":
      case "receive":
        return inAccount(user, async () => {
          const [root, ...others] = context.roots;
          if (!root || others.length) throw failure("unsupported_surface", "roots");
          await rootDirectory([root], root);
          await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          const repository = { cwd: root, user };
          if (command.kind === "commits") return exportCommits(repository, command, blobs);
          if (command.kind === "commit") return commitAll(repository, command, blobs);
          return { kind: "received", branch: await receiveCommits(repository, command, blobs) };
        });
      case "changes":
      case "searchFiles": {
        const [root, ...others] = context.roots;
        if (!root || others.length) throw failure("unsupported_surface", "roots");
        await rootDirectory([root], root);
        await loadState(context);
        // Not exclusive: a save can take minutes, and these only read.
        const repository = { cwd: root, user, signal };
        if (command.kind === "searchFiles")
          return { kind: "foundFiles", found: await searchWorkspace(repository, command) };
        if (command.commit) {
          const { changes, ...commit } = await changesOfCommit(repository, command.commit);
          return { kind: "changes", changes, commit };
        }
        return { kind: "changes", changes: await workspaceChanges(repository, command.start) };
      }
      case "restore":
        return inAccount(user, () => restore(context, command, user));
      case "empty":
        return inAccount(user, () => empty(context, command, user));
      case "installSkills":
        return inAccount(user, async () => {
          const state = await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          // Threads share the installed bundles.
          await exclusive("skills", () => installSkills(skillsDir, command.manifest, blobs));
          await writeRecord(statePath(context), { ...state, skills: command.manifest });
          return { kind: "ack" };
        });
      case "pack":
        // A capture clears the store, so the two must not overlap.
        return inAccount(user, async () => {
          await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          return { kind: "packed", ...(await pack(context.roots, command.path, blobs, user)) };
        });
      case "attach": {
        await loadState(context);
        const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
        const own = user?.temporary && NodePath.join(user.temporary, "attachments");
        await placeAttachment(own || attachmentsDir, command, blobs);
        return { kind: "ack" };
      }
      case "fetchBlob": {
        await loadState(context);
        const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
        const { digest: id, offset } = command;
        const { bytes, ...rest } = await blobs.chunk(id, offset);
        return { kind: "blob", digest: id, offset, base64: bytes.toString("base64"), ...rest };
      }
      case "reuseBlob":
        await reuseBlob(context, command);
        return { kind: "ack" };
      case "stageBlob": {
        await loadState(context);
        const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
        const { digest: id, offset, base64, final } = command;
        await blobs.stage(id, offset, Buffer.from(base64, "base64"), final);
        return { kind: "ack" };
      }
      case "splitBlob": {
        await loadState(context);
        const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
        await blobs.split(command.digest, command.sizes);
        return { kind: "ack" };
      }
      case "joinBlobs": {
        await loadState(context);
        const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
        return { kind: "joined", ...(await blobs.join(command.digests)) };
      }
    }
  };

  const workspace: ComputeGuestWorkspace = (request, user) =>
    attempt((signal) => run(request, user, signal));

  /** Serves `skill` operations from the bundle installed for this workspace. */
  const skill = Effect.fn("GuestWorkspace.skill")(function* (
    context: ComputeWorkerContext,
    operation: Extract<ComputeInlineOperation, { kind: "skill" }>,
  ) {
    const root = yield* attempt(async () => {
      const { skills } = await loadState(context);
      if (!skills) throw failure("not_found", "skill_bundle");
      return skillFolder(skillsDir, skills, operation);
    });
    const { name: _name, ...read } = operation;
    return yield* files([root], { ...read, kind: "read" });
  });

  return { workspace, skill };
}
