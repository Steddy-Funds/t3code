import {
  ComputeCommit,
  ComputeDigest,
  ComputePath,
  ComputeSnapshotManifest,
  NonNegativeInt,
  type ComputeCaptureExceptions,
  type ComputeLeftOut,
  type ComputeSnapshotEntry,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { failure, fingerprint } from "../Core.ts";
import { type ComputeSavedValue, heldValue } from "../SavedValues.ts";
import { sizeLimit } from "./Blobs.ts";
import { checkKept } from "./Kept.ts";
import { namePolicy, safeLink, sandboxPolicy, validPath } from "./Policy.ts";

const { digest: _digest, verifiedAtMs: _verifiedAtMs, ...content } = ComputeSnapshotManifest.fields;
const ManifestContent = Schema.fromJsonString(Schema.Struct(content));
export type ManifestContent = Omit<ComputeSnapshotManifest, "digest" | "verifiedAtMs">;

const Pack = Schema.Struct({ digest: ComputeDigest, sizeBytes: NonNegativeInt });

/** How one root's base is rebuilt. `treeDigest` in the manifest names this record. */
export const WorkspaceBase = Schema.Struct({
  git: Schema.Boolean,
  branch: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096))),
  commit: Schema.NullOr(ComputeCommit),
  /** Where the thread began. The packs have it too, unless the sandbox had lost it by then. */
  start: Schema.optionalKey(ComputeCommit),
  /** Commits whose parents were left behind. */
  shallow: Schema.Array(ComputeCommit).check(Schema.isMaxLength(4096)),
  /** May be from an earlier snapshot. Read both through `packsOf`. */
  pack: Schema.NullOr(Pack),
  /** What `pack` lacks. */
  added: Schema.optionalKey(Pack),
  /** The stashes, and the branches with commits that neither `commit` nor the start has. */
  beside: Schema.optionalKey(
    Schema.Struct({
      /** All of them as they were read, so unchanged ones are not packed again. */
      found: ComputeDigest,
      refs: Schema.Array(
        Schema.Struct({
          name: Schema.String.check(Schema.isPattern(/^refs\/(?:heads\/.|stash$)/)),
          commit: ComputeCommit,
          message: Schema.optionalKey(Schema.String),
        }),
      ),
      /** As above, for the commits only they have. */
      shallow: Schema.Array(ComputeCommit).check(Schema.isMaxLength(4096)),
      /** How many were too many, too large or incomplete. */
      left: NonNegativeInt,
      /** Files in `refs` that stay behind because of their names. */
      withheld: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});
export type WorkspaceBase = typeof WorkspaceBase.Type;

/** Everything that holds a base's commits. None of them works without the others. */
export const packsOf = ({ pack, added }: Pick<WorkspaceBase, "pack" | "added">) =>
  [pack, added].filter((one) => one != null);
const BaseRecord = Schema.fromJsonString(WorkspaceBase);

const encodeManifest = Schema.encodeSync(ManifestContent);
const decodeManifest = Schema.decodeUnknownSync(ManifestContent);
const encodeBase = Schema.encodeSync(BaseRecord);
const decodeBase = Schema.decodeUnknownSync(BaseRecord);
const bytes = (text: string) => Buffer.from(text, "utf8");

function decoded<A>(read: () => A): A {
  try {
    return read();
  } catch {
    throw failure("snapshot_mismatch", "protocol");
  }
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const sortEntries = (entries: readonly ComputeSnapshotEntry[]) =>
  entries.toSorted(
    (a, b) => a.root - b.root || compareText(a.path, b.path) || compareText(a.layer, b.layer),
  );

export const manifestBytes = (manifest: ManifestContent) => {
  const { workspaceId, revision, policyRevision, bases, entries } = manifest;
  const { withheld, withheldCount, refsLeft, leftOut, kept } = manifest;
  return bytes(
    encodeManifest({
      workspaceId,
      revision,
      policyRevision,
      bases,
      entries: sortEntries(entries),
      withheld,
      withheldCount,
      ...(refsLeft && { refsLeft }),
      ...(leftOut && { leftOut }),
      ...(kept && { kept }),
    }),
  );
};
/** What was captured. The revision alone makes each manifest of an untouched workspace new. */
export const contentDigest = (manifest: ManifestContent) => {
  const { bases, entries, withheld, withheldCount, leftOut, kept } = manifest;
  const content = [bases, sortEntries(entries), withheld, withheldCount, leftOut];
  // Without that folder it is what it was before there was one.
  if (!kept) return fingerprint(content);
  // Threads that share the folder each save it as their own.
  const { threadId: _, ...folder } = kept;
  return fingerprint([...content, folder]);
};
/** Lists what each root leaves behind, by root index. */
export function withheldFields(roots: readonly (readonly string[])[]) {
  const all = roots.flatMap((paths, root) => paths.map((path) => ({ root, path })));
  return { withheld: all.slice(0, 4096), withheldCount: all.length };
}
/** Lists what a save leaves out, if anything. */
export function leftOutFields(files: ComputeLeftOut["files"]): { leftOut?: ComputeLeftOut } {
  if (!files.length) return {};
  const sorted = files.toSorted((a, b) => a.root - b.root || compareText(a.path, b.path));
  return { leftOut: { count: files.length, files: sorted.slice(0, 100) } };
}
/** Whether a person who has seen `shown` has seen everything in `left`. */
export const wasShown = (left: ComputeLeftOut, shown: ComputeLeftOut | undefined) =>
  shown !== undefined &&
  left.count <= shown.count &&
  left.files.every(({ root, path }) =>
    shown.files.some((file) => file.root === root && file.path === path),
  );
/** The manifest without the files that `values` names as holding a saved value. */
export function withoutFiles<A extends ManifestContent>(
  manifest: A,
  values: ReadonlyMap<ComputeSnapshotEntry, ComputeSavedValue>,
): A {
  const { entries, leftOut } = manifest;
  // Every state of a path goes, since an older one alone would look like the file as it is now.
  const at = ({ root, path }: { readonly root: number; readonly path: string }) =>
    `${root}\0${path}`;
  const dropped = new Map<string, ComputeLeftOut["files"][number]>();
  for (const entry of entries) {
    const { root, path } = entry;
    const value = values.get(entry);
    if (value) dropped.set(at(entry), { root, path, reason: "name", ...heldValue(value) });
  }
  if (!dropped.size) return manifest;
  const files = [...dropped.values(), ...(leftOut?.files ?? [])].slice(0, 100);
  return {
    ...manifest,
    entries: entries.filter((entry) => !dropped.has(at(entry))),
    leftOut: { count: dropped.size + (leftOut?.count ?? 0), files },
  };
}
/** What a commit of everything would take, and the object `HEAD` has at each path. */
const Uncommitted = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      path: ComputePath,
      digest: ComputeDigest,
      object: Schema.optionalKey(ComputeCommit),
    }),
  ),
);
export type Uncommitted = typeof Uncommitted.Type;
const encodeUncommitted = Schema.encodeSync(Uncommitted);
const decodeUncommitted = Schema.decodeUnknownSync(Uncommitted);
export const uncommittedBytes = (files: Uncommitted) => bytes(encodeUncommitted(files));
export const readUncommitted = (source: Uint8Array) =>
  decoded(() => decodeUncommitted(Buffer.from(source).toString("utf8")));

export const baseBytes = (base: WorkspaceBase) => bytes(encodeBase(base));
export const readBase = (source: Uint8Array) =>
  decoded(() => decodeBase(Buffer.from(source).toString("utf8")));

/** A worker writes the manifest, so every path is checked again wherever it is read. */
export function readManifest(source: Uint8Array): ManifestContent {
  const manifest = decoded(() => decodeManifest(Buffer.from(source).toString("utf8")));
  const seen = new Set<string>();
  for (const { root, path, layer, value, approval } of manifest.entries) {
    const key = `${root}\0${layer}\0${path}`;
    const policy = sandboxPolicy(path);
    if (
      root >= manifest.bases.length ||
      seen.has(key) ||
      !validPath(path) ||
      policy === "withheld" ||
      (policy === "exception" && approval !== "exception") ||
      (value.kind === "symlink" && !safeLink(path, value.destination, true))
    )
      throw failure("snapshot_mismatch", "policy");
    seen.add(key);
  }
  if (manifest.kept) checkKept(manifest.kept);
  if (
    manifest.withheldCount < manifest.withheld.length ||
    manifest.withheld.some(
      ({ root, path }) =>
        root >= manifest.bases.length || !validPath(path) || namePolicy(path) !== "withheld",
    ) ||
    (manifest.leftOut &&
      (manifest.leftOut.count < manifest.leftOut.files.length ||
        manifest.leftOut.files.some(
          ({ root, path }) =>
            root >= manifest.bases.length || !validPath(path) || sandboxPolicy(path) === "withheld",
        )))
  )
    throw failure("snapshot_mismatch", "policy");
  return manifest;
}

/** Files a manifest needs besides its bases and its `keep` folder. */
export const entryBlobs = ({ entries }: Pick<ManifestContent, "entries">) =>
  new Set(entries.flatMap(({ value }) => (value.kind === "file" ? [value.digest] : [])));

/** Keeps one sandbox from filling this server's disk. */
export function checkSize(
  { entries }: Pick<ManifestContent, "entries">,
  bases: readonly WorkspaceBase[],
) {
  const sizes = new Map(bases.flatMap(packsOf).map(({ digest, sizeBytes }) => [digest, sizeBytes]));
  for (const { value } of entries)
    if (value.kind === "file") sizes.set(value.digest, value.sizeBytes);
  let total = 0;
  for (const size of sizes.values()) total += size;
  if (total > sizeLimit) throw failure("invalid_request", "quota");
}

/** Approval covers the exact content, so a later edit to an approved path asks again. */
export function captureExceptions(
  entries: readonly ComputeSnapshotEntry[],
): ComputeCaptureExceptions | null {
  const pending = sortEntries(entries.filter(({ approval }) => approval === "exception"));
  if (!pending.length) return null;
  const paths = [
    ...new Map(pending.map(({ root, path }) => [`${root}\0${path}`, { root, path }])).values(),
  ];
  if (paths.length > 4096) throw failure("invalid_request", "quota");
  return { digest: fingerprint(pending), paths };
}

/** What a person approved for a snapshot, in the forms a later capture takes it. */
export function approvedIn(snapshot: Pick<ManifestContent, "entries"> | undefined) {
  const approved = (snapshot?.entries ?? []).filter(({ approval }) => approval === "exception");
  const digests = approved.map((entry) => {
    const { root, path } = entry;
    return { root, path, digest: fingerprint(entry) };
  });
  return { approved, digests, exceptions: captureExceptions(approved) };
}
