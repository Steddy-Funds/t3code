import type { ComputeProjectTools, ComputeSessionContext } from "@t3tools/contracts";
import { satisfiesSemverRange } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Worker paths are POSIX whatever the controller runs on.
import * as NodePath from "node:path";

import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";

// These go into the agent's instructions, so only what can be a version does.
const VERSION = /^[~^<>=v\d.x*| -]*\d[~^<>=v\d.x*| -]*$/i;
const MANAGER = /^(npm|pnpm|yarn|bun)@(\d+\.\d+\.\d+(?:-[\w.]+)?)(?:\+|$)/;

const decodePackage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      packageManager: Schema.optionalKey(Schema.Unknown),
      engines: Schema.optionalKey(Schema.Unknown),
      dependencies: Schema.optionalKey(Schema.Unknown),
      devDependencies: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const versionIn = (value: unknown, file: string) => {
  const version = typeof value === "string" ? value.trim() : "";
  return version.length <= 64 && VERSION.test(version) ? { version, file } : undefined;
};

/** What each root's own files name. One that can't be read names nothing. */
export const readProjectTools = Effect.fn("ComputeWorkspaces.readProjectTools")(function* (
  access: ComputeWorkspaceAccess,
) {
  const read = (root: string, file: string) =>
    access
      .request({
        kind: "dispatch",
        operation: { kind: "read", path: NodePath.posix.join(root, file), offset: 0 },
      })
      .pipe(
        Effect.map((result) =>
          result.kind === "content" && result.encoding === "utf8" && !result.truncated
            ? result.content
            : "",
        ),
        Effect.orElseSucceed(() => ""),
      );
  const projects = yield* Effect.forEach(
    access.roots,
    (root) =>
      Effect.gen(function* () {
        const [nodeVersion, nvmrc, manifest] = yield* Effect.all(
          [read(root, ".node-version"), read(root, ".nvmrc"), read(root, "package.json")],
          { concurrency: "unbounded" },
        );
        const { packageManager, engines, dependencies, devDependencies } = Option.getOrElse(
          decodePackage(manifest),
          () => ({}) as Option.Option.Value<ReturnType<typeof decodePackage>>,
        );
        const node =
          versionIn(nodeVersion, ".node-version") ??
          versionIn(nvmrc, ".nvmrc") ??
          versionIn(field(engines, "node"), "package.json");
        const [, name, version] =
          (typeof packageManager === "string" && MANAGER.exec(packageManager)) || [];
        const vitePlus = [dependencies, devDependencies].some((all) => field(all, "vite-plus"));
        return {
          root,
          ...(node && { node }),
          ...(name && version && { packageManager: { name, version } }),
          ...(vitePlus && { vitePlus: true as const }),
        } satisfies ComputeProjectTools;
      }),
    { concurrency: "unbounded" },
  );
  return projects.filter(
    ({ node, packageManager, vitePlus }) => node || packageManager || vitePlus,
  );
});

function hasNode(here: string, asked: string) {
  const parts = asked.replace(/^[v=]+/i, "").split(".");
  if (!parts.every((part) => /^(\d+|[x*])$/i.test(part))) return satisfiesSemverRange(here, asked);
  const own = here.split(".");
  return parts.every((part, index) => /^[x*]$/i.test(part) || part === own[index]);
}

const packageOf = ({ name, version }: { readonly name: string; readonly version: string }) =>
  name === "yarn" && !version.startsWith("1.")
    ? `@yarnpkg/cli-dist@${version}`
    : `${name}@${version}`;

const quoted = (word: string) => (/^[\w@./-]+$/.test(word) ? word : `'${word}'`);

/** How to get the versions a project names, where the sandbox came with another Node. */
export function projectToolsText(tools: ComputeSessionContext["tools"]) {
  if (!tools) return "";
  return tools.projects
    .flatMap(({ root, node, packageManager, vitePlus }) => {
      const project = tools.projects.length > 1 ? `The project in ${root}` : "This project";
      const otherNode = node && !hasNode(tools.node, node.version) ? node : undefined;
      const asked = [
        ...(otherNode ? [`Node ${otherNode.version} (${otherNode.file})`] : []),
        ...(packageManager ? [`${packageManager.name} ${packageManager.version}`] : []),
      ];
      const packages = [
        ...(otherNode ? [quoted(`node@${otherNode.version}`)] : []),
        ...(packageManager ? [quoted(packageOf(packageManager))] : []),
      ];
      return [
        asked.length
          ? `${project} asks for ${asked.join(" and ")}. The sandbox came with Node ${tools.node}. Before you install or run anything of the project, run \`npm install -g --prefix ~/.local ${packages.join(" ")}\` once: \`~/.local/bin\` comes first on the PATH of every later command.${otherNode ? " If that Node doesn't start, delete `~/.local/bin/node`, go on with the one that was there and say so in your reply." : ""}`
          : "",
        vitePlus
          ? `${project} uses Vite+. Run its \`vp\` as \`${packageManager?.name === "bun" ? "bunx" : `${packageManager?.name ?? "npm"} exec`} vp\` once its packages are installed, not a global one.`
          : "",
      ];
    })
    .filter(Boolean)
    .join("\n");
}
