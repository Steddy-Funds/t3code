import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Worker paths are POSIX whatever the controller runs on.
import * as NodePath from "node:path";

import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";
import { digest, failure } from "../Core.ts";
import { inside } from "../worker/Files.ts";
import { namePolicy } from "./Policy.ts";

const characterLimit = 200_000;
const fileLimit = 64;
const depthLimit = 5;

/** `@path` as Claude Code imports it: never inside code. */
function imports(content: string) {
  const prose = content.replace(/^(```|~~~)[^]*?^\1/gm, "").replace(/`[^`\n]*`/g, "");
  return [...prose.matchAll(/(?:^|\s)@((?:~\/|\.{0,2}\/)?[\w./-]*[\w-])/g)].flatMap(
    ([, path]) => path ?? [],
  );
}

interface InstructionFile {
  readonly content: string;
  readonly digest: string;
}

/** Collects instruction files and what they import, each text once. */
function collect<E, R>(
  read: (path: string) => Effect.Effect<InstructionFile | null, E, R>,
  used: number,
) {
  const seen = new Set<string>();
  const texts = new Set<string>();
  const sections: string[] = [];
  let remaining = characterLimit - used;
  /** Whether `first` says anything. `resolve` finds an import, or returns null to leave it out. */
  const add = Effect.fnUntraced(function* (
    first: string,
    resolve: (folder: string, target: string) => string | null,
  ) {
    const queue = [{ path: first, depth: 0 }];
    let found = false;
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { path, depth } = next;
      if (seen.has(path)) continue;
      seen.add(path);
      const file = yield* read(path);
      if (file === null) continue;
      const { content } = file;
      if (path === first && content.trim()) found = true;
      // Half of an instruction file could drop the rule that matters.
      if (content.length > remaining || seen.size > fileLimit)
        return yield* failure("invalid_request", "quota");
      remaining -= content.length;
      // One file often links to the other.
      if (texts.has(file.digest)) continue;
      texts.add(file.digest);
      if (content.trim()) sections.push(`# ${path}\n\n${content.trim()}`);
      if (depth === depthLimit) continue;
      for (const target of imports(content)) {
        const resolved = resolve(NodePath.dirname(path), target);
        if (resolved) queue.push({ path: resolved, depth: depth + 1 });
      }
    }
    return found;
  });
  return { add, sections };
}

/** Each root's own instruction files, read from the worker. The project's copy here is never used. */
export const readInstructions = Effect.fn("ComputeWorkspaces.readInstructions")(function* (
  access: ComputeWorkspaceAccess,
  used = 0,
) {
  const read = (path: string) =>
    access.request({ kind: "dispatch", operation: { kind: "read", path, offset: 0 } }).pipe(
      Effect.flatMap((result) =>
        result.kind !== "content" || result.encoding !== "utf8"
          ? failure("unavailable", "protocol")
          : result.truncated
            ? failure("invalid_request", "quota")
            : Effect.succeed(result),
      ),
      Effect.catchIf(
        // The worker withholds it, or it links out of the root. The other files still count.
        ({ code, reason }) =>
          code === "not_found" ||
          (code === "denied" && (reason === "roots" || reason === "withheld")),
        () => Effect.succeed(null),
      ),
    );
  const { add, sections } = collect(read, used);
  for (const root of access.roots) {
    // A root that cannot be read is a failure. A root without instruction files is not.
    const listed = yield* access.request({
      kind: "dispatch",
      operation: { kind: "list", path: root },
    });
    if (listed.kind !== "entries") return yield* failure("unavailable", "protocol");
    const resolve = (folder: string, target: string) => {
      if (/^[~/]/.test(target)) return null;
      const resolved = NodePath.posix.resolve(folder, target);
      return inside(root, resolved) ? resolved : null;
    };
    if (!(yield* add(NodePath.posix.join(root, "AGENTS.override.md"), resolve)))
      yield* add(NodePath.posix.join(root, "AGENTS.md"), resolve);
    yield* add(NodePath.posix.join(root, "CLAUDE.md"), resolve);
  }
  return sections.join("\n\n");
});

export const userInstructionsText = (files: string) =>
  `The user's own instructions for every project. A script, file or folder they name is on the machine that runs T3. It does not exist in this sandbox, so don't try it here.\n\n${files}`;

/**
 * The user's own instructions for every project, which an agent on this machine reads from its home
 * folder and a sandbox session does not. They only go into its prompt, never into the sandbox.
 */
export const readUserInstructions = Effect.fn("ComputeWorkspaces.readUserInstructions")(function* (
  fs: FileSystem.FileSystem,
  provider: "codex" | "claude",
  /** The provider's own, which need not be the default one. */
  home: string | undefined,
) {
  if (!home) return "";
  const userHome = yield* HostProcess.HomeDirectory;
  const read = Effect.fnUntraced(
    function* (path: string) {
      // An `@` before a word can also name a folder.
      if (
        namePolicy(NodePath.basename(path)) === "withheld" ||
        (yield* fs.stat(path)).type !== "File"
      )
        return null;
      const content = yield* fs.readFileString(path);
      return { content, digest: digest(content) };
    },
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
    Effect.mapError(() => failure("unavailable", "startup_reads")),
  );
  const { add, sections } = collect(read, 0);
  if (provider === "claude")
    yield* add(NodePath.join(home, "CLAUDE.md"), (folder, target) =>
      target.startsWith("~/")
        ? NodePath.join(userHome, target.slice(2))
        : NodePath.resolve(folder, target),
    );
  // Codex imports nothing.
  else if (!(yield* add(NodePath.join(home, "AGENTS.override.md"), () => null)))
    yield* add(NodePath.join(home, "AGENTS.md"), () => null);
  return sections.length ? userInstructionsText(sections.join("\n\n")) : "";
});
