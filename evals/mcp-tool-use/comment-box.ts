#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console
/**
 * Opens the page each saved sample published and writes a comment on it: `pnpm
 * mcp-tool-use:comment-box --site-js <file> [--case <id>] <results.jsonl>...`. `--site-js` is the
 * host's `/_orch/site.js`. A page passes when a comment typed into it reaches the page's store.
 *
 * It replays the sample's own shell commands on the case's files, so run it in a sandbox.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";

import { McpToolUseCase } from "./run.ts";

// apps/server carries the repo's browser.
const { chromium } = NodeModule.createRequire(
  new URL("../../apps/server/package.json", import.meta.url),
)("playwright-core") as typeof import("../../apps/server/node_modules/playwright-core/index.js");

const COMMENT = "Is the total right?";
const WRITTEN = "2026-01-01T00:00:00.000Z";
const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    "site-js": { type: "string" },
    case: { type: "string", default: "site-folder-takes-comments" },
  },
});
if (values["site-js"] === undefined) throw new Error("Pass --site-js <file>.");
const siteJs = NodeFS.readFileSync(values["site-js"]);
const lines = (file: string | URL) =>
  NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
const decodeCase = Schema.decodeUnknownSync(Schema.fromJsonString(McpToolUseCase));
const testCase = lines(new URL("./cases/served-sites.ndjson", import.meta.url))
  .map((line) => decodeCase(line))
  .find((each) => each.id === values.case);
if (testCase === undefined) throw new Error(`No served-sites case ${values.case}.`);

type Row = {
  readonly id: string;
  readonly pass: boolean;
  readonly cwd: string;
  readonly error?: string;
  readonly calls: ReadonlyArray<{
    readonly tool: string;
    readonly input: Record<string, string>;
    readonly failed?: boolean;
  }>;
};

/** The published folder as the sample left it, in a new directory. */
const rebuild = (row: Row) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "comment-box-"));
  const here = (text: string) => text.replaceAll(row.cwd, root);
  for (const [name, content] of Object.entries(testCase.setup.world?.files ?? {})) {
    const file = NodePath.resolve(root, name);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, String(content));
  }
  let cwd = root;
  let folder: string | undefined;
  for (const { tool, input, failed } of row.calls) {
    if (failed) continue;
    if (tool === "Bash") {
      const shell = NodeChildProcess.spawnSync(
        "bash",
        ["-c", `${here(input.command ?? "")}\n__exit=$?; pwd >&3; exit $__exit`],
        { cwd, timeout: 5_000, encoding: "utf8", stdio: ["ignore", "ignore", "ignore", "pipe"] },
      );
      cwd = shell.output?.[3]?.trim() || cwd;
    } else if (tool === "Write") {
      NodeFS.writeFileSync(NodePath.resolve(cwd, here(input.file_path!)), here(input.content!));
    } else if (tool === "Edit") {
      const file = NodePath.resolve(cwd, here(input.file_path!));
      const before = NodeFS.readFileSync(file, "utf8");
      const after = input.replace_all
        ? before.replaceAll(input.old_string!, () => input.new_string!)
        : before.replace(input.old_string!, () => input.new_string!);
      NodeFS.writeFileSync(file, after);
    } else if (tool === "t3_site_publish" && input.folder !== undefined) {
      folder = NodePath.resolve(root, here(input.folder));
    }
  }
  return folder;
};

/** Serves the folder as its host does, and keeps what is written to the page's store. */
const serve = async (folder: string) => {
  const stored: Array<unknown> = [];
  const server = NodeHttp.createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://page").pathname;
    const json = (value: unknown) =>
      response.setHeader("content-type", "application/json").end(JSON.stringify(value));
    if (path === "/_orch/site.js")
      return response.setHeader("content-type", "text/javascript").end(siteJs);
    if (path === "/_store/comments" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const record = {
        id: `c${stored.length}`,
        created: WRITTEN,
        updated: WRITTEN,
        ...JSON.parse(body),
      };
      stored.push(record);
      return json(record);
    }
    if (path.startsWith("/_store/")) return json(stored);
    if (path.startsWith("/_orch/")) return json({ count: 0 });
    const file = NodePath.join(folder, path === "/" ? "index.html" : path);
    if (!NodeFS.existsSync(file)) return response.writeHead(404).end();
    if (file.endsWith(".html")) response.setHeader("content-type", "text/html");
    if (file.endsWith(".css")) response.setHeader("content-type", "text/css");
    return response.end(NodeFS.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" ? address?.port : undefined;
  return { url: `http://127.0.0.1:${port}/`, stored, close: () => server.close() };
};

const browser = await chromium.launch();
/** How many boxes a reader sees, and whether a comment written in the first one is stored. */
const tryComment = async (folder: string) => {
  const site = await serve(folder);
  const page = await browser.newPage();
  try {
    await page.goto(site.url, { waitUntil: "load" });
    // site.js draws the boxes just before it writes this count.
    await page
      .getByText(/^\d+ comments?\./)
      .waitFor({ timeout: 3_000 })
      .catch(() => undefined);
    const folded = page.getByRole("button", { name: "Comment", exact: true });
    if (await folded.first().isVisible()) await folded.first().click();
    const boxes = page.locator("textarea:visible:enabled");
    const count = await boxes.count();
    if (count === 0) return { boxes: 0, stored: false };
    await boxes.first().click();
    await boxes.first().pressSequentially(COMMENT);
    await page.getByRole("button", { name: "Post", exact: true }).first().click();
    await page.getByText(COMMENT, { exact: true }).first().waitFor({ timeout: 3_000 });
    return { boxes: count, stored: JSON.stringify(site.stored).includes(COMMENT) };
  } catch (error) {
    return { boxes: -1, stored: false, error: String(error).split("\n")[0] };
  } finally {
    await page.close();
    site.close();
  }
};

for (const file of positionals) {
  const rows = lines(file)
    .map((line): Row => JSON.parse(line))
    .filter((row) => row.id === values.case && row.error === undefined);
  let passed = 0;
  for (const [index, row] of rows.entries()) {
    const folder = rebuild(row);
    const result = folder === undefined ? undefined : await tryComment(folder);
    if (result?.stored) passed++;
    console.log(
      `${index + 1} ${result?.stored ? "pass" : "FAIL"} ${result === undefined ? "nothing published" : JSON.stringify(result)} (calls: ${row.pass ? "pass" : "FAIL"}) ${folder ?? ""}`,
    );
  }
  console.log(`${file}: a comment could be written on ${passed} of ${rows.length} pages\n`);
}
await browser.close();
