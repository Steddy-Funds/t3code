// oxlint-disable effecttsgo/node-builtin-import -- This runs in the standalone guest beside the supervisor.
import { ComputeDigest, NonNegativeInt } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as NodeFSP from "node:fs/promises";

import type { LeafCache } from "./Tree.ts";

/**
 * A program that writes through mapped memory changes a file's times with its first write only, until
 * the system has written that out, which it does after some 30 seconds.
 */
const settledMs = 5 * 60_000;
/** Whatever may still have slipped through is found within a day. */
const longestMs = 24 * 60 * 60_000;

const KnownFiles = Schema.fromJsonString(
  Schema.Struct({
    boot: Schema.String,
    files: Schema.Array(
      Schema.Tuple([
        Schema.String,
        Schema.Struct({
          stats: Schema.Struct({
            signature: Schema.String,
            changedAtMs: Schema.Number,
            readAtMs: Schema.Number,
            hardLinked: Schema.Boolean,
          }),
          value: Schema.Struct({
            kind: Schema.Literal("file"),
            digest: ComputeDigest,
            sizeBytes: NonNegativeInt,
            executable: Schema.Boolean,
          }),
          object: Schema.String,
        }),
      ]),
    ),
  }),
);
const decode = Schema.decodeUnknownSync(KnownFiles);
const encode = Schema.encodeSync(KnownFiles);

/** A disk that stopped without warning can have a file's new content with its old times. */
const bootId = () =>
  NodeFSP.readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(() => "not Linux");

/** The files that an earlier save or restore read. A list that can't be used counts as none. */
export async function readKnown(path: string): Promise<LeafCache> {
  try {
    const { boot, files } = decode(await NodeFSP.readFile(path, "utf8"));
    if (boot !== (await bootId())) return new Map();
    const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
    return new Map(files.filter(([, { stats }]) => Math.abs(now - stats.readAtMs) < longestMs));
  } catch {
    return new Map();
  }
}

/** Replaces the list. Without one the next save reads every file, so a failure is no matter. */
export async function writeKnown(path: string, known: LeafCache) {
  const files = [...known].flatMap(([file, { value, ...leaf }]) =>
    value.kind === "file" ? [[file, { ...leaf, value }] as const] : [],
  );
  try {
    await NodeFSP.writeFile(`${path}.part`, encode({ boot: await bootId(), files }), {
      mode: 0o600,
    });
    await NodeFSP.rename(`${path}.part`, path);
  } catch {
    await NodeFSP.rm(path, { force: true }).catch(() => undefined);
  }
}

/** After a save that began with `known` and has `read` now. */
export async function updateKnown(path: string, known: LeafCache, read: LeafCache) {
  const next: LeafCache = new Map();
  let same = known.size > 0;
  for (const [file, leaf] of read) {
    const listed = known.get(file) === leaf;
    if (leaf.value.kind !== "file") continue;
    if (!listed && leaf.stats.changedAtMs > leaf.stats.readAtMs - settledMs) continue;
    next.set(file, leaf);
    same &&= listed;
  }
  if (!same) await writeKnown(path, next);
}
