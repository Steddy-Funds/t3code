import type { ComputeSkillBundle, ComputeSkillSource } from "@t3tools/contracts";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bundle paths are POSIX on every host.
import * as NodePath from "node:path";
import { parse as parseYaml } from "yaml";

import { quoteColonPlainScalars } from "../../provider/Drivers/skillFrontmatter.ts";
import { failure } from "../Core.ts";
import type { Blobs } from "../workspace/Blobs.ts";
import { bytesOf, gitBlobs, gitLine, gitText, type GitOptions } from "../workspace/Git.ts";
import { namePolicy, validPath } from "../workspace/Policy.ts";
import { headEntries } from "../workspace/Tree.ts";
import { bundleBytes, skillsDirectory } from "./Install.ts";

type Homes = ComputeSkillBundle["homes"];

const mappingPath = "orch/scripts/orch_links.py";
const indexLimit = 22_000;

/** Carries why a bundle was refused to the server log. Clients only see `skill_bundle`. */
export class SkillBundleRefused extends Schema.TaggedError<SkillBundleRefused>()(
  "SkillBundleRefused",
  {
    detail: Schema.String,
    /** The file that caused it, and a file it links to that the selection could also name. */
    path: Schema.optionalKey(Schema.String),
    companion: Schema.optionalKey(Schema.String),
  },
) {}
export const isRefused = Schema.is(SkillBundleRefused);
const refuse = (detail: string, cause: { path?: string; companion?: string } = {}) =>
  new SkillBundleRefused({ detail, ...cause });

/** Reads the vendor mapping as data. An unfamiliar shape is refused, never guessed at. */
function readSkillHomes(source: string): Homes {
  const constants = new Map<string, string>();
  for (const [, name, formatted, value] of source.matchAll(
    /^([A-Z_]+) = (f?)"([^"\\]*)"[ \t]*(?:#.*)?$/gm,
  )) {
    if (!name || value === undefined) continue;
    const text = formatted
      ? value.replace(/\{([A-Z_]+)\}/g, (_match, key: string) => {
          const known = constants.get(key);
          if (known === undefined) throw refuse(`${mappingPath}: ${name} uses unknown ${key}`);
          return known;
        })
      : value;
    constants.set(name, text);
  }
  const table = /^SKILL_HOMES = \(\n([^]*?)^\)$/m.exec(source)?.[1];
  if (!table) throw refuse(`${mappingPath}: no SKILL_HOMES table`);
  const literal = (token: string) =>
    /^"([^"\\]*)"$/.exec(token)?.[1] ?? constants.get(token) ?? token;
  const homes = new Map<string, { shape: string; where: string }>();
  for (const [, vendor = "", shape = "", where = ""] of table.matchAll(
    /^ {4}SkillHome\(([^,\n]+), ([^,\n]+), ([^,\n]+), /gm,
  ))
    homes.set(literal(vendor), { shape: literal(shape), where: literal(where) });
  const home = (vendor: string, shape: string) => {
    const found = homes.get(vendor);
    if (found?.shape !== shape || !found.where.startsWith(".") || !validPath(found.where))
      throw refuse(`${mappingPath}: unsupported home for ${vendor}`);
    return found.where;
  };
  return {
    codex: home("codex", "links"),
    claude: home("claude", "links"),
    antigravity: home("antigravity", "index"),
  };
}

/** A skill's header, or null if it has none that can be read. */
export function frontmatterOf(markdown: string): Readonly<Record<string, unknown>> | null {
  const source = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
  if (source === undefined) return null;
  try {
    const parsed: unknown = parseYaml(quoteColonPlainScalars(source));
    return Predicate.isObject(parsed) ? parsed : {};
  } catch {
    return null;
  }
}

function description(name: string, markdown: string) {
  const path = `skills/${name}/SKILL.md`;
  const header = frontmatterOf(markdown);
  if (!header) throw refuse(`${path}: no readable frontmatter`, { path });
  const text = header.description;
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}

export interface SkillEntry {
  readonly name: string;
  readonly description: string;
}

const skillLine = ({ name, description: text }: SkillEntry) =>
  text ? `- ${name}: ${text}` : `- ${name}`;

/** Antigravity loads one rules file, so it gets a listing that fits that file's budget. */
function compactIndex(skills: readonly SkillEntry[]) {
  const header = [
    "<!-- BEGIN agentic-orch-skills -->",
    "# Agentic Orchestration Skills Index",
    "",
    "Skills live at `~/skills/<name>/SKILL.md`. Whenever a skill below applies, read its `SKILL.md` before proceeding.",
    "",
  ];
  const footer = "<!-- END agentic-orch-skills -->";
  const build = (kept: number) => {
    const hidden = skills.length - kept;
    return [
      ...header,
      ...skills.slice(0, kept).map(skillLine),
      ...(hidden ? [`- ... (${hidden} more skills in \`~/skills/<name>/SKILL.md\`)`] : []),
      footer,
      "",
    ].join("\n");
  };
  let kept = skills.length;
  while (kept > 0 && Buffer.byteLength(build(kept)) > indexLimit) kept--;
  return build(kept);
}

/** Files a Markdown file links to by relative path. */
const links = (markdown: string) =>
  [...markdown.matchAll(/\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g)].flatMap(([, target]) => {
    const path = target?.replace(/[?#].*$/, "") ?? "";
    return !path || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("/") ? [] : [path];
  });

const regular = ({ mode }: { readonly mode: string }) => mode === "100644" || mode === "100755";

/**
 * Builds the bundle from Git objects at the approved commit, never from the checkout. The same
 * source and filter always give the same digest.
 */
export async function buildSkillBundle(
  cwd: string,
  source: ComputeSkillSource,
  disabledSkills: readonly string[],
  blobs: Blobs,
): Promise<ComputeSkillBundle> {
  const options: GitOptions = { cwd };
  const { repository, commit, selection } = source;
  const tree = await headEntries(commit, options);
  const mapping = await gitText(["cat-file", "blob", `${commit}:${mappingPath}`], {
    ...options,
    allow: [128],
  });
  if (mapping === null) throw refuse(`${mappingPath}: missing at ${commit}`);
  const homes = readSkillHomes(mapping);

  const selected = new Set<string>();
  for (const item of selection) {
    const path = item.includes("/") || tree.has(item) ? item : `skills/${item}`;
    if (!validPath(path)) throw refuse(`${item}: not a repository path`);
    const found = tree.has(path)
      ? [path]
      : [...tree.keys()].filter((candidate) => candidate.startsWith(`${path}/`));
    if (!found.length) throw refuse(`${item}: missing at ${commit}`);
    for (const file of found) {
      const skill = /^skills\/([^/]+)\//.exec(file)?.[1];
      if (!skill || !isSkillDisabled(disabledSkills, skill)) selected.add(file);
    }
  }
  const objects = new Map<string, string[]>();
  for (const path of selected) {
    const entry = tree.get(path);
    if (!entry || !regular(entry)) throw refuse(`${path}: not a regular file`, { path });
    if (namePolicy(path) !== "policy") throw refuse(`${path}: credential-shaped name`, { path });
    objects.set(entry.object, [...(objects.get(entry.object) ?? []), path]);
  }
  const files: Array<ComputeSkillBundle["files"][number]> = [];
  const skills: SkillEntry[] = [];
  await gitBlobs([...objects.keys()], options, async (id, sizeBytes, content) => {
    const bytes = await bytesOf(content);
    const file = await blobs.put(bytes);
    for (const path of objects.get(id) ?? []) {
      const executable = tree.get(path)?.mode === "100755";
      files.push({ path, digest: file, sizeBytes, executable });
      if (!path.endsWith(".md")) continue;
      const markdown = bytes.toString("utf8");
      const name = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1];
      if (name) skills.push({ name, description: description(name, markdown) });
      for (const link of links(markdown)) {
        const target = NodePath.posix.join(NodePath.posix.dirname(path), link).replace(/\/$/, "");
        if (target === ".." || target.startsWith("../"))
          throw refuse(`${path}: ${link} leaves the repository`, { path });
        // A link to a skill the thread does not get stays dead on purpose.
        const linked = tree.get(target);
        if (linked && !selected.has(target) && !target.startsWith("skills/"))
          throw refuse(`${path}: ${link} is not in the selection`, {
            path,
            ...(regular(linked) && namePolicy(target) === "policy" && { companion: target }),
          });
      }
    }
  });
  skills.sort((a, b) => (a.name < b.name ? -1 : 1));
  const index = Buffer.from(compactIndex(skills), "utf8");
  if (selected.has(homes.antigravity)) throw refuse(`${homes.antigravity}: taken by the index`);
  files.push({
    path: homes.antigravity,
    digest: await blobs.put(index),
    sizeBytes: index.length,
    executable: false,
  });
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const content = { repository, commit, selection, files, homes };
  return { ...content, digest: await blobs.put(bundleBytes(content)) };
}

/** What this machine runs and its remote has. Edits and commits made only here are not approved. */
async function approvedCommit(cwd: string) {
  for (const branch of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main"]) {
    const commit = await gitLine(["merge-base", "HEAD", branch], { cwd, allow: [1, 128] });
    if (commit) return commit;
  }
  return null;
}

/**
 * The bundle of the named skills as approved in a checkout, with the files they link to. A skill
 * that can't be installed is left out, so that it doesn't cost the others.
 */
export async function approvedSkills(
  cwd: string,
  repository: string,
  names: readonly string[],
  blobs: Blobs,
) {
  const commit = await approvedCommit(cwd);
  if (!commit) return null;
  const tree = await headEntries(commit, { cwd });
  const left: string[] = [];
  const files: string[] = [];
  let skills = names
    .map((name) => `skills/${name}`)
    .filter((path) => tree.has(`${path}/SKILL.md`))
    .sort();
  while (skills.length) {
    const selection = [...skills, ...files];
    try {
      return {
        bundle: await buildSkillBundle(cwd, { repository, commit, selection }, [], blobs),
        left,
      };
    } catch (error) {
      if (!isRefused(error)) throw error;
      const { path, companion } = error;
      const bad = skills.find((item) => path?.startsWith(`${item}/`));
      if (companion) files.push(companion);
      else if (bad) {
        skills = skills.filter((item) => item !== bad);
        left.push(error.detail);
      } else throw error;
    }
  }
  return null;
}

/** What a harness on main sees: names and descriptions, with bodies read through the tool. */
export async function skillIndex(
  bundle: ComputeSkillBundle,
  disabledSkills: readonly string[],
  blobs: Blobs,
) {
  const lines: string[] = [];
  for (const { path, digest: file } of bundle.files) {
    const name = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1];
    if (!name || isSkillDisabled(disabledSkills, name)) continue;
    const text = (await blobs.read(file)).toString("utf8");
    lines.push(skillLine({ name, description: description(name, text) }));
  }
  if (!lines.length) return "";
  const text = [
    "When a skill below applies, read its SKILL.md with read_compute_skill before proceeding.",
    `Each skill is installed read-only at ${skillsDirectory}/${bundle.digest}/home/skills/<name>. Run its scripts with compute_exec by their full path, and keep cwd in the workspace.`,
    ...lines,
  ].join("\n");
  if (text.length > 262_144) throw failure("invalid_request", "quota");
  return text;
}
