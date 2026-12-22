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
import { isMissing, openBlobs, type Blobs } from "./Blobs.ts";
import { exportCommits, receiveCommits } from "./Commits.ts";
import { attempt, isFailure } from "./Failure.ts";
import type { JobUser } from "./Git.ts";
import {
  baseBytes,
  captureExceptions,
  checkSize,
  entryBlobs,
  manifestBytes,
  readBase,
  readManifest,
  withheldFields,
  WorkspaceBase,
} from "./Manifest.ts";
import { checkReplaceable, clearStaging, occupied, stageRoot, type StagedRoot } from "./Restore.ts";
import { readRoot, saveChanges, type LeafCache } from "./Tree.ts";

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
  const { stateDir, skillsDir, attachmentsDir } = options;
  let last: Promise<unknown> = Promise.resolve();
  const exclusive = <A>(run: () => Promise<A>): Promise<A> => {
    const next = last.then(run, run);
    last = next.catch(() => undefined);
    return next;
  };
  const folder = (context: ComputeWorkerContext) =>
    NodePath.join(stateDir, "workspaces", digest(context.workspaceId));
  const statePath = (context: ComputeWorkerContext) => NodePath.join(folder(context), "state.json");
  const claimPath = (root: string) => NodePath.join(stateDir, "roots", `${digest(root)}.json`);

  // Without a configured user, a privileged supervisor still never runs Git as itself.
  const ownerOf = async (root: string): Promise<JobUser | undefined> => {
    if (options.user || process.getuid?.() !== 0) return options.user;
    for (let path = root; ; path = NodePath.dirname(path)) {
      const stats = await NodeFSP.lstat(path).catch(() => null);
      if (stats) return stats.uid === 0 ? undefined : { uid: stats.uid, gid: stats.gid };
    }
  };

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
    state: WorkspaceState,
    blobs: Blobs,
  ): Promise<ComputeWorkerResult> => {
    const { roots } = context;
    const { start = null } = command;
    const cache: LeafCache = new Map();
    const read = async () => {
      const result = [];
      for (const root of roots) {
        const user = await ownerOf(root);
        const found = await readRoot(root, user, cache);
        const refs = found.git ? await refsBeside({ cwd: root, user }, found.commit, start) : [];
        result.push({ root, user, state: found, refs });
      }
      return result;
    };
    const before = await read();
    const entries = before.flatMap(({ state: { changes } }, root) =>
      changes.map(({ path, layer, value, policy }): ComputeSnapshotEntry => ({
        root,
        path,
        layer,
        value,
        approval: policy,
      })),
    );
    const exceptions = captureExceptions(entries);
    if (
      exceptions &&
      (!command.exceptions || fingerprint(command.exceptions) !== fingerprint(exceptions))
    )
      return { kind: "approval", exceptions };
    checkSize({ entries }, []);
    const bases: WorkspaceBase[] = [];
    for (const { root, user, state: found, refs } of before) {
      await saveChanges(root, user, found, blobs);
      const { commit, branch } = found;
      const wanted = refs.length ? fingerprint(refs) : undefined;
      const known = state.bases.find(
        (base) => base.pack && base.commit === commit && base.beside?.found === wanted,
      );
      if (known?.pack && (await blobs.size(known.pack.digest)) !== null)
        bases.push({ ...known, branch });
      else if (commit || refs.length)
        bases.push(await exportBase({ cwd: root, user }, commit, branch, blobs, { refs, start }));
      else bases.push({ git: found.git, branch, commit, shallow: [], pack: null });
    }
    const seen = (roots: typeof before) => fingerprint(roots.map((r) => [r.state, r.refs]));
    if (seen(await read()) !== seen(before)) throw failure("busy", "workspace");
    const treeDigests = await Promise.all(bases.map((base) => blobs.put(baseBytes(base))));
    const manifest = await blobs.put(
      manifestBytes({
        workspaceId: context.workspaceId,
        revision: command.revision,
        policyRevision: context.policyRevision,
        checkpointId: null,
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
      }),
    );
    await writeRecord(statePath(context), { ...state, revision: command.revision, bases });
    await blobs.retain(
      new Set([
        manifest,
        ...treeDigests,
        ...bases.flatMap(({ pack }) => (pack ? [pack.digest] : [])),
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
    for (const { root } of pending) await clearStaging(root, await ownerOf(root));
    const staged: Array<StagedRoot & { root: string }> = [];
    try {
      for (const { root, at } of pending) {
        const base = bases[at];
        if (!base) throw failure("snapshot_mismatch", "workspace");
        const entries = manifest.entries.filter((entry) => entry.root === at);
        const user = await ownerOf(root);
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

  const run = async ({
    context,
    command,
  }: ComputeGuestWorkspaceRequest): Promise<ComputeWorkerResult> => {
    checkRoots(context.roots);
    switch (command.kind) {
      case "capture":
        return exclusive(async () => {
          for (const root of context.roots) await rootDirectory([root], root);
          return capture(context, command);
        });
      case "commits":
      case "receive":
        return exclusive(async () => {
          const [root, ...others] = context.roots;
          if (!root || others.length) throw failure("unsupported_surface", "roots");
          await rootDirectory([root], root);
          await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          const repository = { cwd: root, user: await ownerOf(root) };
          if (command.kind === "commits") return exportCommits(repository, command, blobs);
          return { kind: "received", branch: await receiveCommits(repository, command, blobs) };
        });
      case "restore":
        return exclusive(() => restore(context, command));
      case "installSkills":
        return exclusive(async () => {
          const state = await loadState(context);
          const blobs = await openBlobs(NodePath.join(folder(context), "blobs"));
          await installSkills(skillsDir, command.manifest, blobs);
          await writeRecord(statePath(context), { ...state, skills: command.manifest });
          return { kind: "ack" };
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
        const { bytes, final } = await blobs.chunk(id, offset);
        return { kind: "blob", digest: id, offset, base64: bytes.toString("base64"), final };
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

  const workspace: ComputeGuestWorkspace = (request) => attempt(() => run(request));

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
