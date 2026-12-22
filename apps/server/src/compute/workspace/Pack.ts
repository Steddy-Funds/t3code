// oxlint-disable effecttsgo/node-builtin-import -- This runs in the standalone guest beside the supervisor.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { failure } from "../Core.ts";
import { resolvePath } from "../worker/Files.ts";
import { isMissing, sizeLimit, type Blobs } from "./Blobs.ts";
import { runTo, type JobUser } from "./Git.ts";

const CHANGED = 1;

/**
 * Archives what a folder holds, or one file. The same files always give the same bytes. Tar runs
 * with a job's rights, so a link swapped in reaches nothing that a job can't read.
 */
export async function pack(
  roots: readonly string[],
  path: string,
  blobs: Blobs,
  user: JobUser | undefined,
) {
  const absolute = resolvePath(roots, path, true);
  const stats = await NodeFSP.lstat(absolute).catch((error: unknown) => {
    if (isMissing(error)) throw failure("not_found", "workspace");
    throw error;
  });
  if (
    (!stats.isDirectory() && !stats.isFile()) ||
    (await NodeFSP.realpath(absolute)) !== absolute
  )
    throw failure("denied", "roots");
  const [cwd, name] = stats.isDirectory()
    ? [absolute, "."]
    : [NodePath.dirname(absolute), NodePath.basename(absolute)];
  return blobs.create(async (file) => {
    let size = 0;
    const limited = new NodeStream.Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        done(size > sizeLimit ? failure("invalid_request", "quota") : null, chunk);
      },
    });
    const written = NodeStream.promises.pipeline(
      limited,
      NodeFS.createWriteStream(file, { mode: 0o600 }),
    );
    const args = ["--create", "--file=-", "--format=gnu", "--sort=name", "--hard-dereference"];
    const owner = ["--owner=0", "--group=0", "--numeric-owner"];
    const [code] = await Promise.all([
      runTo("tar", [...args, ...owner, "--", name], { cwd, user, allow: [CHANGED] }, limited),
      written,
    ]);
    if (code === CHANGED) throw failure("busy", "workspace");
  });
}
