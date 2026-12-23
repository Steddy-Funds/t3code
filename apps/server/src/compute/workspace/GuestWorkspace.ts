// oxlint-disable effecttsgo/node-builtin-import -- This runs in the standalone guest beside the supervisor.
import {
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
import * as NodePath from "node:path";

import type { ComputeGuestWorkspace, ComputeGuestWorkspaceRequest } from "../ComputePorts.ts";
import { digest, failure, fingerprint } from "../Core.ts";
import { installSkills, skillFolder } from "../skills/Install.ts";
import { files, inside, resolvePath, rootDirectory } from "../worker/Files.ts";
import { placeAttachment } from "./Attach.ts";
import { exportBase, refsBeside } from "./Base.ts";
import { isMissing, openBlobs, workspaceFolder, type Blobs } from "./Blobs.ts";
import { changesOfCommit, workspaceChanges } from "./Changes.ts";
import { commitAll, exportCommits, receiveCommits } from "./Commits.ts";
import { attempt, isFailure } from "./Failure.ts";
import { indexOf, type JobUser } from "./Git.ts";
import {
  baseBytes,
  captureExceptions,
  checkSize,
  entryBlobs,
  leftOutFields,
  manifestBytes,
  packsOf,
  readBase,
  readManifest,
  withheldFields,
  WorkspaceBase,
} from "./Manifest.ts";
import { pack } from "./Pack.ts";
import {
  checkReplaceable,
  clearStaging,
  occupied,
  runAs,
  stageRoot,
  type StagedRoot,
} from "./Restore.ts";
import { readRoot, saveChanges, type LeafCache, type LeftFile } from "./Tree.ts";

type Command<K> = Extract<ComputeGuestWorkspaceRequest["command"], { kind: K }>;

const WorkspaceState = Schema.Struct({
  bindingRevision: NonNegativeInt,
  revision: NonNegativeInt,
  bases: Schema.Array(WorkspaceBase),
  skills: Schema.NullOr(ComputeDigest),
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

const isBusy = (error: unknown) => isFailure(error) && error.code === "busy";

export interface GuestWorkspaceOptions {
  /** Private to the supervisor. */
  readonly stateDir: string;
  /** Readable by jobs, writable only by the supervisor. */
  readonly skillsDir: string;
  /** As `skillsDir`, for the files attached to messages. */
  readonly attachmentsDir: string;
  /** Owner of restored files, and who runs Git over job-controlled repositories. */
  readonly user?: JobUser;
}

export function makeGuestWorkspace(options: GuestWorkspaceOptions) {
  const { stateDir, skillsDir, attachmentsDir, user } = options;
  let last: Promise<unknown> = Promise.resolve();
  const exclusive = <A>(run: () => Promise<A>): Promise<A> => {
    const next = last.then(run, run);
    last = next.catch(() => undefined);
    return next;
  };
  const folder = (context: ComputeWorkerContext) =>
    NodePath.join(stateDir, workspaceFolder(context.workspaceId));
  const statePath = (context: ComputeWorkerContext) => NodePath.join(folder(context), "state.json");
  const claimPath = (root: string) => NodePath.join(stateDir, "roots", `${digest(root)}.json`);

  const loadState = async (context: ComputeWorkerContext): Promise<WorkspaceState> => {
    const state = await readRecord(statePath(context), readState);
    if (state && state.bindingRevision > context.bindingRevision) throw failure("stale_binding");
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
  ): Promise<ComputeWorkerResult> => {
    const { roots } = context;
    const { start = null, twoPacks = false, approved = [], leaveOut, unmerged } = command;
    const approvals = new Map<string, Set<string>>();
    const keyOf = ({ root, path }: { readonly root: number; readonly path: string }) =>
      `${root}\0${path}`;
    for (const { digest, ...at } of approved)
      approvals.set(keyOf(at), (approvals.get(keyOf(at)) ?? new Set()).add(digest));
    const cache: LeafCache = new Map();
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
    // A file that is left out may go on growing.
    const seen = (roots: typeof before) =>
      fingerprint(roots.map((r) => [{ ...r.state, leftOut: [] }, r.refs]));
    if (seen(await read()) !== seen(before)) throw failure("busy", "workspace");
    const treeDigests = await Promise.all(bases.map((base) => blobs.put(baseBytes(base))));
    const manifest = await blobs.put(
      manifestBytes({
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
      }),
    );
    await writeRecord(statePath(context), { ...previous, revision: command.revision, bases });
    await blobs.retain(
      new Set([
        manifest,
        ...treeDigests,
        ...bases.flatMap(packsOf).flatMap(({ digest }) => [digest, indexOf(digest)]),
        ...entryBlobs({ entries }),
      ]),
    );
    return { kind: "manifest", digest: manifest };
  };

  const capture = async (context: ComputeWorkerContext, command: Command<"capture">) => {
    const state = await loadState(context);
    if (command.revision < state.revision) throw failure("stale_binding", "workspace");
    const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
    for (let tries = 1; ; tries++) {
      try {
        return await captureOnce(context, command, state, blobs);
      } catch (error) {
        // A process is still writing. Only two identical reads make one snapshot.
        if (!isBusy(error) || tries === 3) throw error;
      }
    }
  };

  const restore = async (
    context: ComputeWorkerContext,
    command: Command<"restore">,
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
    const scratch = NodePath.join(stateDir, "restore");
    await NodeFSP.rm(scratch, { recursive: true, force: true });
    await NodeFSP.mkdir(scratch, { recursive: true, mode: 0o700 });
    for (const { root } of pending) await clearStaging(root, user);
    const staged: Array<StagedRoot & { root: string }> = [];
    try {
      for (const { root, at } of pending) {
        const base = bases[at];
        if (!base) throw failure("snapshot_mismatch", "workspace");
        const entries = manifest.entries.filter((entry) => entry.root === at);
        const copy = await stageRoot(scratch, root, base, entries, blobs, user, command.author);
        staged.push({ root, ...copy });
      }
      for (const { root, publish, refsLost: lost } of staged) {
        await writeRecord(claimPath(root), { ...claimed, published: false });
        await publish();
        await writeRecord(claimPath(root), { ...claimed, published: true, refsLost: lost });
        refsLost += lost;
      }
    } finally {
      for (const { discard } of staged) await discard();
    }
    await writeRecord(statePath(context), { ...state, revision: manifest.revision, bases });
    return done();
  };

  /** Deletes a copy that no thread worked in. */
  const empty = async (
    context: ComputeWorkerContext,
    { saved }: Command<"empty">,
  ): Promise<ComputeWorkerResult> => {
    if (saved !== null) throw failure("unsupported_surface", "workspace");
    await loadState(context);
    for (const root of context.roots) {
      await clearStaging(root, user);
      const claim = await readRecord(claimPath(root), readClaim);
      if (claim?.workspaceId !== context.workspaceId) continue;
      await runAs(["rm", "-rf", "--", root], "/", user);
      await NodeFSP.rm(claimPath(root), { force: true });
    }
    await NodeFSP.rm(folder(context), { recursive: true, force: true });
    return { kind: "ack" };
  };

  const run = async (
    { context, command }: ComputeGuestWorkspaceRequest,
    signal: AbortSignal,
  ): Promise<ComputeWorkerResult> => {
    checkRoots(context.roots);
    switch (command.kind) {
      case "capture":
        return exclusive(async () => {
          if (command.unreplaced) await checkOwn(context);
          for (const root of context.roots) await rootDirectory([root], root);
          return capture(context, command);
        });
      case "commits":
      case "commit":
      case "receive":
        return exclusive(async () => {
          const [root, ...others] = context.roots;
          if (!root || others.length) throw failure("unsupported_surface", "roots");
          await rootDirectory([root], root);
          await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          const repository = { cwd: root, user };
          if (command.kind === "commits") return exportCommits(repository, command, blobs);
          if (command.kind === "commit")
            return { kind: "committed", head: await commitAll(repository, command) };
          return { kind: "received", branch: await receiveCommits(repository, command, blobs) };
        });
      case "changes": {
        const [root, ...others] = context.roots;
        if (!root || others.length) throw failure("unsupported_surface", "roots");
        await rootDirectory([root], root);
        await loadState(context);
        // Not exclusive: a save can take minutes, and this only reads.
        const repository = { cwd: root, user, signal };
        if (command.commit) {
          const { changes, ...commit } = await changesOfCommit(repository, command.commit);
          return { kind: "changes", changes, commit };
        }
        return { kind: "changes", changes: await workspaceChanges(repository, command.start) };
      }
      case "restore":
        return exclusive(() => restore(context, command));
      case "empty":
        return exclusive(() => empty(context, command));
      case "installSkills":
        return exclusive(async () => {
          const state = await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          await installSkills(skillsDir, command.manifest, blobs);
          await writeRecord(statePath(context), { ...state, skills: command.manifest });
          return { kind: "ack" };
        });
      case "pack":
        // A capture clears the store, so the two must not overlap.
        return exclusive(async () => {
          await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          return { kind: "packed", ...(await pack(context.roots, command.path, blobs, user)) };
        });
      case "attach": {
        await loadState(context);
        const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
        await placeAttachment(attachmentsDir, command, blobs);
        return { kind: "ack" };
      }
      case "fetchBlob": {
        await loadState(context);
        const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
        const { digest: id, offset } = command;
        const { bytes, ...rest } = await blobs.chunk(id, offset);
        return { kind: "blob", digest: id, offset, base64: bytes.toString("base64"), ...rest };
      }
      case "stageBlob": {
        await loadState(context);
        const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
        const { digest: id, offset, base64, final } = command;
        await blobs.stage(id, offset, Buffer.from(base64, "base64"), final);
        return { kind: "ack" };
      }
    }
  };

  const workspace: ComputeGuestWorkspace = (request) => attempt((signal) => run(request, signal));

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
