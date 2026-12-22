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
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import type { ComputeGuestWorkspace, ComputeGuestWorkspaceRequest } from "../ComputePorts.ts";
import { digest, failure, fingerprint } from "../Core.ts";
import { installSkills, skillFolder } from "../skills/Install.ts";
import { files, inside, resolvePath, rootDirectory } from "../worker/Files.ts";
import { placeAttachment } from "./Attach.ts";
import { exportBase, refsBeside } from "./Base.ts";
import { isMissing, openBlobs, workspaceFolder, type Blobs } from "./Blobs.ts";
import { exportCommits, receiveCommits } from "./Commits.ts";
import { attempt, isFailure } from "./Failure.ts";
import { indexOf, runTo, type JobUser } from "./Git.ts";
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
import { checkReplaceable, clearStaging, occupied, stageRoot, type StagedRoot } from "./Restore.ts";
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

/**
 * How long a workspace waits for its turn at the processors. A thread can stop its own save, which
 * then keeps its place for many minutes, so after that the others go ahead beside it.
 */
const longestWait = 60_000;

function makePlaces(count: number) {
  let taken = 0;
  const waiting = new Set<() => void>();
  const take = () =>
    new Promise<void>((resolve) => {
      const late = AbortSignal.timeout(longestWait);
      const go = () => {
        late.removeEventListener("abort", go);
        waiting.delete(go);
        taken++;
        resolve();
      };
      if (taken < count) return go();
      waiting.add(go);
      late.addEventListener("abort", go);
    });
  const free = () => {
    taken--;
    const [next] = waiting;
    if (taken < count) next?.();
  };
  return { take, free };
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
  /** One at a time in each account, and in all accounts together as many as there are processors. */
  const inAccount = <A>(user: JobUser | undefined, run: () => Promise<A>) =>
    exclusive(`account ${user?.uid ?? ""}`, async () => {
      await places.take();
      try {
        return await run();
      } finally {
        places.free();
      }
    });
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

  const captureOnce = async (
    context: ComputeWorkerContext,
    command: Command<"capture">,
    previous: WorkspaceState,
    blobs: Blobs,
    user: JobUser | undefined,
  ): Promise<ComputeWorkerResult> => {
    const { roots } = context;
    const { start = null, twoPacks = false, approved = [], leaveOut } = command;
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
        const found = await readRoot(root, user, cache, leaveOut && { large });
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

  const capture = async (
    context: ComputeWorkerContext,
    command: Command<"capture">,
    user: JobUser | undefined,
  ) => {
    const state = await loadState(context);
    if (command.revision < state.revision) throw failure("stale_binding", "workspace");
    const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
    for (let tries = 1; ; tries++) {
      try {
        return await captureOnce(context, command, state, blobs, user);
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

  const empty = async (
    context: ComputeWorkerContext,
    user: JobUser | undefined,
  ): Promise<ComputeWorkerResult> => {
    // Threads without an account of their own have their files in one home.
    if (!user?.temporary || !user.home) throw failure("unsupported_surface", "roots");
    const { home, temporary } = user;
    for (const root of context.roots) {
      const claim = await readRecord(claimPath(root), readClaim);
      if (!inside(home, root) || (claim && claim.workspaceId !== context.workspaceId))
        throw failure("stale_binding", "workspace");
    }
    const folders = ["tmp", "var", "shm", "attachments"].map((at) => NodePath.join(temporary, at));
    // Root's, so it also gets into folders the account closed. It follows no link.
    const nowhere = new NodeStream.Writable({ write: (_chunk, _encoding, done) => done() });
    const all = ["-xdev", "-mindepth", "1", "-delete"];
    await runTo("find", ["-P", home, ...folders, ...all], { cwd: "/" }, nowhere);
    for (const root of context.roots) await NodeFSP.rm(claimPath(root), { force: true });
    await NodeFSP.rm(folder(context), { recursive: true, force: true });
    return { kind: "ack" };
  };

  const run = async (
    { context, command }: ComputeGuestWorkspaceRequest,
    user: JobUser | undefined,
  ): Promise<ComputeWorkerResult> => {
    checkRoots(context.roots);
    switch (command.kind) {
      case "capture":
        return inAccount(user, async () => {
          for (const root of context.roots) await rootDirectory([root], root);
          return capture(context, command, user);
        });
      case "commits":
      case "receive":
        return inAccount(user, async () => {
          const [root, ...others] = context.roots;
          if (!root || others.length) throw failure("unsupported_surface", "roots");
          await rootDirectory([root], root);
          await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          const repository = { cwd: root, user };
          if (command.kind === "commits") return exportCommits(repository, command, blobs);
          return { kind: "received", branch: await receiveCommits(repository, command, blobs) };
        });
      case "restore":
        return inAccount(user, () => restore(context, command, user));
      case "empty":
        return inAccount(user, () => empty(context, user));
      case "installSkills":
        return inAccount(user, async () => {
          const state = await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          // Threads share the installed bundles.
          await exclusive("skills", () => installSkills(skillsDir, command.manifest, blobs));
          await writeRecord(statePath(context), { ...state, skills: command.manifest });
          return { kind: "ack" };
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
      case "stageBlob": {
        await loadState(context);
        const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
        const { digest: id, offset, base64, final } = command;
        await blobs.stage(id, offset, Buffer.from(base64, "base64"), final);
        return { kind: "ack" };
      }
    }
  };

  const workspace: ComputeGuestWorkspace = (request, user) => attempt(() => run(request, user));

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
