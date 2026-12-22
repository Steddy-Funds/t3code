// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest publishes files with exact modes and renames.
import type { ComputeWorkspaceCommand } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { failure } from "../Core.ts";
import { isMissing, type Blobs } from "./Blobs.ts";

/** Where a worker keeps the files attached to messages. Outside every root, so Git never sees them. */
export const attachmentsDirectory = "/opt/t3-compute/attachments";

/** Where jobs find a file that this server keeps at `path`. */
export const sandboxAttachmentPath = (path: string) =>
  `${attachmentsDirectory}/${NodePath.basename(path)}`;

/** A name always stands for the same content, so a file that is there already stays. */
export async function placeAttachment(
  directory: string,
  { name, digest, sizeBytes }: Extract<ComputeWorkspaceCommand, { kind: "attach" }>,
  blobs: Blobs,
) {
  const file = NodePath.join(directory, name);
  const present = await NodeFSP.stat(file).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (present) return;
  await NodeFSP.mkdir(directory, { recursive: true });
  if ((await blobs.size(digest)) === null) {
    const { bavail, bsize } = await NodeFSP.statfs(directory);
    if (bavail * bsize < sizeBytes) throw failure("no_capacity", "quota");
    throw failure("snapshot_mismatch", "digest");
  }
  const staging = NodePath.join(directory, `.${NodeCrypto.randomUUID()}`);
  try {
    // A second name costs no space, and stays when a capture clears the store.
    await NodeFSP.link(blobs.path(digest), staging);
    await NodeFSP.chmod(staging, 0o444);
    await NodeFSP.rename(staging, file);
  } finally {
    await NodeFSP.rm(staging, { force: true });
  }
}
