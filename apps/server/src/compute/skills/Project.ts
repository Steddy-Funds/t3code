import { isSkillDisabled } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Worker paths are POSIX whatever the controller runs on.
import * as NodePath from "node:path";

import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";
import { frontmatterOf } from "./Bundle.ts";

const fileLimit = 200;
const headLimit = 16 * 1024;
const descriptionLimit = 1536;
const indexLimit = 48_000;
const depthLimit = 4;

/** Claude Code's two folders, and the one Codex reads. */
const skillFolders = [".claude/skills", ".agents/skills"];
const commandFolder = ".claude/commands";

interface ProjectSkill {
  readonly name: string;
  readonly file: string;
  readonly text: string;
}

const orEmpty = <A, E extends { readonly code: string }, R>(
  effect: Effect.Effect<ReadonlyArray<A>, E, R>,
) =>
  Effect.catchIf(
    effect,
    // Not there, kept back, or a link that leads out of the root.
    ({ code }) => code === "not_found" || code === "denied",
    () => Effect.succeed<ReadonlyArray<A>>([]),
  );

/** The files of one root's skills and commands. A command has the name of a skill only once. */
const find = Effect.fnUntraced(function* (access: ComputeWorkspaceAccess, root: string) {
  const list = (path: string) =>
    access.request({ kind: "dispatch", operation: { kind: "list", path } }).pipe(
      Effect.map((result) => (result.kind === "entries" ? result.entries : [])),
      orEmpty,
    );
  const found = new Map<string, string>();
  const add = (name: string, file: string) => {
    if (!found.has(name)) found.set(name, file);
  };
  for (const folder of skillFolders)
    for (const { path, type } of yield* list(NodePath.posix.join(root, folder))) {
      const name = NodePath.posix.basename(path);
      if (type !== "file") add(name, `${folder}/${name}/SKILL.md`);
    }
  const folders = [{ path: commandFolder, prefix: "", depth: 1 }];
  for (let next = folders.shift(); next && found.size < fileLimit; next = folders.shift()) {
    const { path: folder, prefix, depth } = next;
    for (const { path, type } of yield* list(NodePath.posix.join(root, folder))) {
      const name = NodePath.posix.basename(path);
      if (type === "directory" && depth < depthLimit)
        folders.push({ path: `${folder}/${name}`, prefix: `${prefix}${name}:`, depth: depth + 1 });
      else if (type !== "directory" && name.endsWith(".md"))
        add(`${prefix}${name.slice(0, -".md".length)}`, `${folder}/${name}`);
    }
  }
  return [...found].map(([name, file]) => ({ name, file }));
});

const oneLine = (value: unknown) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

/** What Claude Code shows of it: its description, or else its first paragraph. */
function describe(markdown: string) {
  const header = frontmatterOf(markdown);
  const body = markdown.replace(/^---\r?\n[^]*?\r?\n---(?:\r?\n|$)/, "");
  const said =
    oneLine(header?.description) ||
    oneLine(body.split(/\r?\n\s*\r?\n/).find((part) => part.trim() && !/^\s*(?:#|---)/.test(part)));
  const text = [said, oneLine(header?.when_to_use)].filter(Boolean).join(" ");
  const asked = header?.["disable-model-invocation"] === true;
  return `${asked ? "(only when the user names it) " : ""}${text.slice(0, descriptionLimit)}`.trim();
}

/** The project's own skills and commands as the sandbox has them now, by root. */
export const projectSkills = Effect.fn("ComputeWorkspaces.projectSkills")(function* (
  access: ComputeWorkspaceAccess,
  hide: (text: string) => string,
) {
  const roots: Array<{ readonly root: string; readonly skills: ReadonlyArray<ProjectSkill> }> = [];
  for (const root of access.roots) {
    const read = ({ name, file }: { readonly name: string; readonly file: string }) =>
      access
        .request({
          kind: "dispatch",
          operation: {
            kind: "read",
            path: NodePath.posix.join(root, file),
            offset: 0,
            length: headLimit,
          },
        })
        .pipe(
          Effect.map((result) =>
            result.kind === "content" ? [{ name, file, text: describe(hide(result.content)) }] : [],
          ),
          orEmpty,
        );
    const files = (yield* find(access, root)).slice(0, fileLimit);
    const skills = (yield* Effect.forEach(files, read, { concurrency: 8 })).flat();
    if (skills.length) roots.push({ root, skills });
  }
  return roots;
});

/**
 * The harness never loads these itself: it runs on the machine that holds the logins, and a skill's
 * header and text can start commands. The agent gets names and descriptions, and reads the rest.
 */
export function projectSkillIndex(
  roots: Effect.Success<ReturnType<typeof projectSkills>>,
  disabledSkills: readonly string[],
) {
  let left = indexLimit;
  const lines = roots.flatMap(({ root, skills }) => {
    const shown = skills
      .filter(({ name }) => !isSkillDisabled(disabledSkills, name))
      .map(({ name, file, text }) => {
        const short = `- ${name} (${file})`;
        const line = text ? `${short}: ${text}` : short;
        const fits = line.length <= left;
        left -= fits ? line.length : 0;
        return fits ? line : short;
      });
    return shown.length ? [`In ${root}:`, ...shown] : [];
  });
  if (!lines.length) return "";
  return [
    "The project's own skills and commands. When one below applies, or the user names it as /name or $name, read its file with compute_read before proceeding, and follow it.",
    "It is text for you: T3 runs nothing in it. $ARGUMENTS, $0 and $1 stand for what the user wrote after the name, and ${CLAUDE_SKILL_DIR} for the file's folder. Run a command written as !`command` or in a ```! block yourself with compute_exec, and read a file written as @path with compute_read. What its header sets, such as allowed-tools, hooks or model, has no effect here.",
    ...lines,
  ].join("\n");
}
