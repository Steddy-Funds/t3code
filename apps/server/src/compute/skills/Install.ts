// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest installs bundles with exact modes and renames.
import {
  ComputeSkillBundle,
  type ComputeDigest,
  type ComputeInlineOperation,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { digest, failure } from "../Core.ts";
import { hashFile, isMissing, type Blobs } from "../workspace/Blobs.ts";
import { validPath } from "../workspace/Policy.ts";

/** Where a worker keeps bundles. Main names this path so an agent can run a bundled script. */
export const skillsDirectory = "/opt/t3-compute/skills";

const { digest: _digest, ...content } = ComputeSkillBundle.fields;
const BundleContent = Schema.fromJsonString(Schema.Struct(content));
export type SkillBundleContent = Omit<ComputeSkillBundle, "digest">;
const encode = Schema.encodeSync(BundleContent);
const decode = Schema.decodeUnknownSync(BundleContent);

export const bundleBytes = ({ repository, commit, selection, files, homes }: SkillBundleContent) =>
  Buffer.from(encode({ repository, commit, selection, files, homes }), "utf8");

function readBundle(bytes: Buffer): SkillBundleContent {
  let bundle: SkillBundleContent;
  try {
    bundle = decode(bytes.toString("utf8"));
  } catch {
    throw failure("snapshot_mismatch", "skill_bundle");
  }
  const paths = new Set(bundle.files.map(({ path }) => path));
  if (
    paths.size !== bundle.files.length ||
    ![...paths, ...Object.values(bundle.homes)].every(validPath) ||
    !paths.has(bundle.homes.antigravity)
  )
    throw failure("snapshot_mismatch", "skill_bundle");
  return bundle;
}

const skillLinks = ({ homes }: SkillBundleContent) =>
  [homes.codex, homes.claude].map((home) => ({
    home,
    destination: NodePath.posix.relative(NodePath.posix.dirname(home), "skills"),
  }));

async function matches(directory: string, bundle: SkillBundleContent) {
  try {
    const expected = new Set([
      ...bundle.files.map(({ path }) => path),
      ...skillLinks(bundle).map(({ home }) => home),
    ]);
    for (const entry of await NodeFSP.readdir(directory, {
      recursive: true,
      withFileTypes: true,
    })) {
      const path = NodePath.relative(directory, NodePath.join(entry.parentPath, entry.name));
      if (!entry.isDirectory() && !expected.has(path)) return false;
    }
    for (const { path, digest: id, executable } of bundle.files) {
      const absolute = NodePath.join(directory, path);
      const stats = await NodeFSP.lstat(absolute);
      if (!stats.isFile() || (stats.mode & 0o777) !== (executable ? 0o555 : 0o444)) return false;
      if ((await hashFile(absolute)) !== id) return false;
    }
    for (const { home, destination } of skillLinks(bundle))
      if ((await NodeFSP.readlink(NodePath.join(directory, home))) !== destination) return false;
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function chmodFolders(directory: string, mode: number) {
  await NodeFSP.chmod(directory, mode);
  for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await chmodFolders(NodePath.join(directory, entry.name), mode);
}

async function remove(directory: string) {
  try {
    // Read-only folders refuse to give up their files, even to their owner.
    await chmodFolders(directory, 0o700);
    await NodeFSP.rm(directory, { recursive: true, force: true });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/** Installs a bundle under its own digest, read-only. An altered copy is replaced. */
export async function installSkills(skillsDir: string, id: ComputeDigest, blobs: Blobs) {
  const directory = NodePath.join(skillsDir, id);
  const saved = NodePath.join(directory, "bundle.json");
  const manifest = await NodeFSP.readFile(saved).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  const current = manifest !== null && digest(manifest) === id ? manifest : null;
  if (current && (await matches(NodePath.join(directory, "home"), readBundle(current)))) return;
  const bytes = await blobs.read(id);
  const bundle = readBundle(bytes);
  const staging = NodePath.join(skillsDir, `.${NodeCrypto.randomUUID()}`);
  await NodeFSP.mkdir(NodePath.join(staging, "home"), { recursive: true });
  try {
    for (const { path, digest: file, sizeBytes, executable } of bundle.files) {
      const absolute = NodePath.join(staging, "home", path);
      const source = await blobs.read(file);
      if (source.length !== sizeBytes) throw failure("snapshot_mismatch", "skill_bundle");
      await NodeFSP.mkdir(NodePath.dirname(absolute), { recursive: true });
      await NodeFSP.writeFile(absolute, source, { flag: "wx" });
      await NodeFSP.chmod(absolute, executable ? 0o555 : 0o444);
    }
    for (const { home, destination } of skillLinks(bundle)) {
      const absolute = NodePath.join(staging, "home", home);
      await NodeFSP.mkdir(NodePath.dirname(absolute), { recursive: true });
      await NodeFSP.symlink(destination, absolute);
    }
    await NodeFSP.writeFile(NodePath.join(staging, "bundle.json"), bytes, { mode: 0o444 });
    await remove(directory);
    await NodeFSP.rename(staging, directory);
    await chmodFolders(directory, 0o555);
  } finally {
    await remove(staging);
  }
}

/** The folder one skill's files may be read from. */
export function skillFolder(
  skillsDir: string,
  id: ComputeDigest,
  { name }: Extract<ComputeInlineOperation, { kind: "skill" }>,
) {
  if (!validPath(name) || name.includes("/")) throw failure("not_found", "skill_bundle");
  return NodePath.join(skillsDir, id, "home", "skills", name);
}
