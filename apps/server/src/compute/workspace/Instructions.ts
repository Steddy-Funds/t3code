import * as Effect from "effect/Effect";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Worker paths are POSIX whatever the controller runs on.
import * as NodePath from "node:path";

import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";
import { failure } from "../Core.ts";
import { inside } from "../worker/Files.ts";

const characterLimit = 200_000;
const fileLimit = 64;
const depthLimit = 5;

/** `@path` as Claude Code imports it: never inside code. */
function imports(content: string) {
  const prose = content.replace(/^(```|~~~)[^]*?^\1/gm, "").replace(/`[^`\n]*`/g, "");
  return [...prose.matchAll(/(?:^|\s)@((?:\.{0,2}\/)?[\w./-]*[\w-])/g)].flatMap(([, path]) =>
    path && !path.startsWith("/") ? [path] : [],
  );
}

/** Each root's own instruction files, read from the worker. The adapter host's are never used. */
export const readInstructions = Effect.fn("ComputeWorkspaces.readInstructions")(function* (
  access: ComputeWorkspaceAccess,
) {
  const seen = new Set<string>();
  const texts = new Set<string>();
  const sections: string[] = [];
  let remaining = characterLimit;
  const read = Effect.fn(function* (path: string) {
    const result = yield* access
      .request({ kind: "dispatch", operation: { kind: "read", path, offset: 0 } })
      .pipe(
        Effect.catchIf(
          (error) => error.code === "not_found",
          () => Effect.succeed(null),
        ),
      );
    if (result === null) return null;
    if (result.kind !== "content" || result.encoding !== "utf8")
      return yield* failure("unavailable", "protocol");
    // Half of an instruction file could drop the rule that matters.
    if (result.truncated || result.content.length > remaining || seen.size > fileLimit)
      return yield* failure("invalid_request", "quota");
    remaining -= result.content.length;
    return result;
  });
  for (const root of access.roots) {
    // A root that cannot be read is a failure. A root without instruction files is not.
    const listed = yield* access.request({
      kind: "dispatch",
      operation: { kind: "list", path: root },
    });
    if (listed.kind !== "entries") return yield* failure("unavailable", "protocol");
    const add = Effect.fn(function* (first: string) {
      const queue = [{ path: first, depth: 0 }];
      let found = false;
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { path, depth } = next;
        if (seen.has(path)) continue;
        seen.add(path);
        const file = yield* read(path).pipe(
          // The worker withholds it, or it links out of the root. The other files still count.
          Effect.catchIf(
            (error) => error.code === "denied" && error.reason === "roots",
            () => Effect.succeed(null),
          ),
        );
        if (file === null) continue;
        found = true;
        // One file often links to the other.
        if (texts.has(file.digest)) continue;
        texts.add(file.digest);
        const { content } = file;
        if (content.trim()) sections.push(`# ${path}\n\n${content.trim()}`);
        if (depth === depthLimit) continue;
        for (const target of imports(content)) {
          const resolved = NodePath.posix.resolve(NodePath.posix.dirname(path), target);
          if (inside(root, resolved)) queue.push({ path: resolved, depth: depth + 1 });
        }
      }
      return found;
    });
    if (!(yield* add(NodePath.posix.join(root, "AGENTS.override.md"))))
      yield* add(NodePath.posix.join(root, "AGENTS.md"));
    yield* add(NodePath.posix.join(root, "CLAUDE.md"));
  }
  return sections.join("\n\n");
});
