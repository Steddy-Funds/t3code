#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Local eval reads fixture files and launches its test driver.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import {
  formatCursor,
  type TspCursorContext,
  type TspFileContext,
  CONTEXT_FETCHERS,
  TSP_RULES_PLACEHOLDER,
  estimateTokens,
} from "../../apps/server/src/editPrediction/ContextFetchers.ts";
import {
  cutWindow,
  EDIT_FORMATS,
  type ParsedReply,
} from "../../apps/server/src/editPrediction/EditFormats.ts";
import { profileFor } from "../../apps/server/src/editPrediction/ModelProfiles.ts";
import { assemblePrompt, type ContextBlock } from "../../apps/server/src/editPrediction/Prompt.ts";
import { TEXT_GENERATOR_DRIVERS } from "../../apps/server/src/textGeneration/textGeneratorDrivers.ts";
import { type EditPredictionCase, editPredictionCases, FIXTURES } from "./cases.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    models: {
      type: "string",
      default: "gpt-6.3-astra,gpt-6-luna,claude-haiku-5-5,tab_jump_flash_lite_preview",
    },
    race: { type: "string", default: "gpt-6.3-astra,tab_jump_flash_lite_preview" },
    case: { type: "string", multiple: true },
    tsp: { type: "string" },
    "base-url": { type: "string", default: "http://127.0.0.1:8317/v1" },
  },
});
if (!values.out) throw new Error("Use --out <directory> [--models a,b] [--tsp <tsp binary>].");
const apiKey = process.env.CLIPROXYAPI_API_KEY ?? "";
if (apiKey === "") throw new Error("Set CLIPROXYAPI_API_KEY (the proxy's key) in the environment.");
const outDir = values.out;
NodeFS.mkdirSync(outDir, { recursive: true });
const cases = editPredictionCases.filter(
  (entry) => values.case === undefined || values.case.includes(entry.id),
);
const connection = { baseUrl: values["base-url"], apiKey, label: "The proxy" };
const driver = TEXT_GENERATOR_DRIVERS.openaiCompatible;
const format = EDIT_FORMATS.taggedLines!;
const CURSOR_DEADLINE_MS = 40;

/** A bare LSP client over stdio: enough to sync one file and ask TSP's own requests. */
class Lsp {
  readonly #child: NodeChildProcess.ChildProcessWithoutNullStreams;
  #buffer = Buffer.alloc(0);
  #next = 1;
  readonly #waiting = new Map<number, (value: unknown) => void>();
  #versions = new Map<string, number>();

  constructor(binary: string, root: string) {
    this.#child = NodeChildProcess.spawn(binary, ["lsp"], { cwd: root });
    this.#child.stdout.on("data", (chunk: Buffer) => this.#read(chunk));
    this.#child.stderr.on("data", () => {});
  }

  #read(chunk: Buffer) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const header = this.#buffer.indexOf("\r\n\r\n");
      if (header === -1) return;
      const length = Number(
        /Content-Length: (\d+)/i.exec(this.#buffer.subarray(0, header).toString())?.[1],
      );
      if (this.#buffer.length < header + 4 + length) return;
      const message = JSON.parse(this.#buffer.subarray(header + 4, header + 4 + length).toString());
      this.#buffer = this.#buffer.subarray(header + 4 + length);
      if (message.id !== undefined && this.#waiting.has(message.id)) {
        this.#waiting.get(message.id)!(message.error ? undefined : message.result);
        this.#waiting.delete(message.id);
      } else if (message.id !== undefined && message.method !== undefined) {
        this.#send({ jsonrpc: "2.0", id: message.id, result: null });
      }
    }
  }

  #send(message: object) {
    const body = JSON.stringify(message);
    this.#child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.#next++;
    return new Promise((resolve) => {
      this.#waiting.set(id, resolve);
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  async start(root: string) {
    await this.request("initialize", {
      processId: process.pid,
      rootUri: NodeURL.pathToFileURL(root).href,
      capabilities: {},
    });
    this.notify("initialized", {});
  }

  sync(uri: string, text: string) {
    const version = (this.#versions.get(uri) ?? 0) + 1;
    this.#versions.set(uri, version);
    if (version === 1) {
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: "tsp", version, text },
      });
    } else {
      this.notify("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
    }
  }

  stop() {
    this.#child.kill();
  }
}

const lsp = values.tsp === undefined ? undefined : new Lsp(values.tsp, FIXTURES);
if (lsp) await lsp.start(FIXTURES);

/** The blocks the server caches when a file opens, built the way its rows build them. */
async function openBlocks(entry: EditPredictionCase): Promise<Array<ContextBlock>> {
  const uri = NodeURL.pathToFileURL(NodePath.join(FIXTURES, entry.path)).href;
  let fileContext: TspFileContext | undefined;
  if (lsp) {
    lsp.sync(uri, entry.text);
    fileContext = (await lsp.request("tsp/fileContext", {
      textDocument: { uri },
    })) as TspFileContext;
  }
  const env = {
    document: { cwd: FIXTURES, path: entry.path },
    opened: {
      document: { cwd: FIXTURES, path: entry.path },
      firstLine: entry.text.split("\n")[0] ?? "",
      recentFiles: [],
    },
    fileContext: Effect.succeed(fileContext),
  };
  const blocks: Array<ContextBlock> = [];
  for (const row of CONTEXT_FETCHERS) {
    if (row.when !== "onOpen" || !["scopeChain", "namespace", "placement"].includes(row.id))
      continue;
    const text = await Effect.runPromise(
      row.fetch(env as never).pipe(Effect.orElseSucceed(() => "")),
    );
    blocks.push({
      fetcher: row.id,
      title: row.title,
      slot: row.slot,
      text,
      tokens: estimateTokens(text),
    });
  }
  const rules = CONTEXT_FETCHERS.find((row) => row.id === "rules")!;
  blocks.push({
    fetcher: "rules",
    title: rules.title,
    slot: rules.slot,
    text: TSP_RULES_PLACEHOLDER,
    tokens: estimateTokens(TSP_RULES_PLACEHOLDER),
  });
  return blocks;
}

/** `tsp/cursorContext` right after a change, as a keystroke would ask it: in time or left out. */
async function cursorBlock(entry: EditPredictionCase) {
  if (!lsp) return { block: undefined, ms: undefined, inTime: false };
  const uri = NodeURL.pathToFileURL(NodePath.join(FIXTURES, entry.path)).href;
  lsp.sync(uri, `${entry.text}\n`);
  lsp.sync(uri, entry.text);
  const started = performance.now();
  const answer = (await lsp.request("tsp/cursorContext", {
    textDocument: { uri },
    position: entry.caret,
    maxNames: 40,
  })) as TspCursorContext | undefined;
  const ms = performance.now() - started;
  const inTime = ms <= CURSOR_DEADLINE_MS && answer !== undefined;
  const row = CONTEXT_FETCHERS.find((candidate) => candidate.id === "cursor")!;
  const text = inTime ? formatCursor(answer) : "";
  return {
    block: {
      fetcher: "cursor",
      title: row.title,
      slot: row.slot,
      text,
      tokens: estimateTokens(text),
    },
    ms,
    inTime,
  };
}

interface Call {
  readonly model: string;
  readonly firstTokenMs?: number | undefined;
  readonly firstEditMs?: number | undefined;
  readonly totalMs: number;
  readonly reply: ParsedReply;
  readonly raw: string;
  readonly promptTokens?: number | undefined;
  readonly cachedTokens?: number | undefined;
  readonly error?: string | undefined;
}

async function ask(
  model: string,
  text: string,
  caret: EditPredictionCase["caret"],
  blocks: ReadonlyArray<ContextBlock>,
  fresh: ReadonlyArray<ContextBlock>,
  signal?: AbortSignal,
): Promise<Call> {
  const window = cutWindow(text, caret);
  const prompt = assemblePrompt(format, blocks, fresh, window);
  const profile = profileFor(model);
  const parser = format.parser(window);
  let reply: ParsedReply = { changes: [], done: false };
  let raw = "";
  let firstTokenMs: number | undefined;
  let firstEditMs: number | undefined;
  let usage: { promptTokens: number; cachedTokens: number } | undefined;
  const started = performance.now();
  const exit = await Effect.runPromiseExit(
    driver
      .stream(connection, {
        model,
        system: prompt.system,
        user: prompt.user,
        maxOutputTokens: profile.maxOutputTokens,
        params: profile.params,
      })
      .pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            if (chunk._tag === "usage") {
              usage = chunk;
              return;
            }
            firstTokenMs ??= performance.now() - started;
            raw += chunk.text;
            reply = parser.feed(chunk.text);
            if (reply.changes.length > 0) firstEditMs ??= performance.now() - started;
          }),
        ),
        Stream.takeUntil(() => reply.done),
        Stream.runDrain,
        Effect.provide(FetchHttpClient.layer),
      ),
    signal === undefined ? undefined : { signal },
  );
  if (!reply.done) reply = parser.end();
  return {
    model,
    firstTokenMs,
    firstEditMs,
    totalMs: performance.now() - started,
    reply,
    raw,
    promptTokens: usage?.promptTokens,
    cachedTokens: usage?.cachedTokens,
    error: Exit.isFailure(exit) && !signal?.aborted ? String(exit.cause) : undefined,
  };
}

function grade(entry: EditPredictionCase, call: Call) {
  const window = cutWindow(entry.text, entry.caret);
  const prediction = format.toPrediction(entry.text, window, call.reply);
  const after = prediction.textAfter.split("\n");
  const normalize = (line: string | undefined) => (line ?? "").replace(/\s+/g, " ").trim();
  const expected = normalize(entry.expectedLine);
  const exact =
    entry.kind === "line"
      ? normalize(after[entry.expectedAt]) === expected
      : after.some(
          (line, index) => Math.abs(index - entry.expectedAt) <= 1 && normalize(line) === expected,
        );
  const typed = normalize(entry.text.split("\n")[entry.caret.line]);
  const wanted = expected.slice(typed.length, typed.length + 8);
  const written = normalize(after[entry.expectedAt]).slice(typed.length, typed.length + 8);
  return {
    parsed: call.error === undefined && call.reply.malformed !== true,
    none: prediction.edits.length === 0,
    exact,
    prefix: entry.kind === "line" && wanted !== "" && written === wanted,
    prediction,
  };
}

const percentile = (values: ReadonlyArray<number>, fraction: number) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length === 0
    ? NaN
    : (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] as number);
};

const rows: Array<Record<string, unknown>> = [];
const contextFor = new Map<
  string,
  { blocks: Array<ContextBlock>; cursor: Awaited<ReturnType<typeof cursorBlock>> }
>();
for (const entry of cases) {
  contextFor.set(entry.id, { blocks: await openBlocks(entry), cursor: await cursorBlock(entry) });
}

const models = values.models.split(",").filter((model) => model !== "");
await Promise.all(
  models.map(async (model) => {
    for (const entry of cases) {
      const context = contextFor.get(entry.id)!;
      const fresh = context.cursor.block ? [context.cursor.block] : [];
      const first = await ask(model, entry.text, entry.caret, context.blocks, fresh);
      const graded = grade(entry, first);
      // The chained call: the edit after this one, asked as if it were taken (no cursor block).
      const chained =
        graded.prediction.edits.length > 0
          ? await ask(
              model,
              graded.prediction.textAfter,
              graded.prediction.newCursor,
              context.blocks,
              [],
            )
          : undefined;
      rows.push({
        arm: "single",
        model,
        case: entry.id,
        kind: entry.kind,
        cursorInTime: context.cursor.inTime,
        cursorMs: context.cursor.ms,
        firstTokenMs: first.firstTokenMs,
        firstEditMs: first.firstEditMs,
        totalMs: first.totalMs,
        promptTokens: first.promptTokens,
        cachedTokens: first.cachedTokens,
        parsed: graded.parsed,
        none: graded.none,
        exact: graded.exact,
        prefix: graded.prefix,
        chainedTotalMs: chained?.totalMs,
        chainedFirstTokenMs: chained?.firstTokenMs,
        raw: first.raw,
        error: first.error,
      });
    }
  }),
);

const race = values.race.split(",").filter((model) => model !== "");
if (race.length > 1) {
  for (const entry of cases) {
    const context = contextFor.get(entry.id)!;
    const fresh = context.cursor.block ? [context.cursor.block] : [];
    const started = performance.now();
    const controllers = race.map(() => new AbortController());
    const winner = await Promise.any(
      race.map(async (model, index) => {
        const call = await ask(
          model,
          entry.text,
          entry.caret,
          context.blocks,
          fresh,
          controllers[index]!.signal,
        );
        if (call.error !== undefined || call.reply.malformed === true)
          throw new Error(call.error ?? "malformed");
        controllers.forEach((controller, other) => other !== index && controller.abort());
        return call;
      }),
    ).catch(() => undefined);
    const graded = winner ? grade(entry, winner) : undefined;
    rows.push({
      arm: "race",
      model: winner?.model ?? "none",
      case: entry.id,
      kind: entry.kind,
      totalMs: performance.now() - started,
      firstEditMs: winner?.firstEditMs,
      parsed: graded?.parsed ?? false,
      exact: graded?.exact ?? false,
      prefix: graded?.prefix ?? false,
      none: graded?.none ?? true,
    });
  }
}
lsp?.stop();

NodeFS.writeFileSync(NodePath.join(outDir, "results.json"), JSON.stringify(rows, null, 2));
const fmt = (ms: number) => (Number.isNaN(ms) ? "–" : `${(ms / 1000).toFixed(2)} s`);
const pct = (part: number, whole: number) =>
  whole === 0 ? "–" : `${Math.round((100 * part) / whole)}%`;
const numbers = (list: ReadonlyArray<Record<string, unknown>>, key: string) =>
  list.flatMap((row) => (typeof row[key] === "number" ? [row[key] as number] : []));
const lines = [
  `# Edit prediction: ${cases.length} caret states over TSP fixtures`,
  "",
  "| Model | first token p50 / p95 | first edit p50 / p95 | total p50 / p95 | chained total p50 / p95 | parses | exact line | right next 8 chars | NONE | prompt cache hits |",
  "|---|---|---|---|---|---|---|---|---|---|",
];
for (const model of models) {
  const own = rows.filter((row) => row.arm === "single" && row.model === model);
  const withUsage = own.filter((row) => typeof row.promptTokens === "number");
  const cached = withUsage.filter((row) => (row.cachedTokens as number) > 0);
  const lineRows = own.filter((row) => row.kind === "line");
  lines.push(
    `| ${model} | ${fmt(percentile(numbers(own, "firstTokenMs"), 0.5))} / ${fmt(percentile(numbers(own, "firstTokenMs"), 0.95))} | ${fmt(percentile(numbers(own, "firstEditMs"), 0.5))} / ${fmt(percentile(numbers(own, "firstEditMs"), 0.95))} | ${fmt(percentile(numbers(own, "totalMs"), 0.5))} / ${fmt(percentile(numbers(own, "totalMs"), 0.95))} | ${fmt(percentile(numbers(own, "chainedTotalMs"), 0.5))} / ${fmt(percentile(numbers(own, "chainedTotalMs"), 0.95))} | ${pct(own.filter((row) => row.parsed).length, own.length)} | ${pct(own.filter((row) => row.exact).length, own.length)} | ${pct(lineRows.filter((row) => row.prefix).length, lineRows.length)} | ${pct(own.filter((row) => row.none).length, own.length)} | ${pct(cached.length, withUsage.length)} of ${withUsage.length} with usage |`,
  );
}
const raced = rows.filter((row) => row.arm === "race");
if (raced.length > 0) {
  const wins = new Map<string, number>();
  for (const row of raced) wins.set(row.model as string, (wins.get(row.model as string) ?? 0) + 1);
  lines.push(
    `| race (${race.join(" + ")}) | – | ${fmt(percentile(numbers(raced, "firstEditMs"), 0.5))} / ${fmt(percentile(numbers(raced, "firstEditMs"), 0.95))} | ${fmt(percentile(numbers(raced, "totalMs"), 0.5))} / ${fmt(percentile(numbers(raced, "totalMs"), 0.95))} | – | ${pct(raced.filter((row) => row.parsed).length, raced.length)} | ${pct(raced.filter((row) => row.exact).length, raced.length)} | ${pct(raced.filter((row) => row.kind === "line" && row.prefix).length, raced.filter((row) => row.kind === "line").length)} | ${pct(raced.filter((row) => row.none).length, raced.length)} | wins: ${[...wins].map(([model, count]) => `${model} ${count}`).join(", ")} |`,
  );
}
const cursorMs = [...contextFor.values()].flatMap((entry) =>
  entry.cursor.ms === undefined ? [] : [entry.cursor.ms],
);
lines.push(
  "",
  lsp
    ? `tsp/cursorContext right after a change: p50 ${cursorMs.length ? percentile(cursorMs, 0.5).toFixed(1) : "–"} ms, p95 ${cursorMs.length ? percentile(cursorMs, 0.95).toFixed(1) : "–"} ms; in time for the ${CURSOR_DEADLINE_MS} ms deadline in ${pct([...contextFor.values()].filter((entry) => entry.cursor.inTime).length, contextFor.size)} of ${contextFor.size} states.`
    : "No --tsp binary: the cursor block was left out.",
  "",
  "Chained total is the call made for the edit after an answer, as if it were taken; in the editor it starts as the answer shows, so a Tab waits only for what is left of it.",
);
NodeFS.writeFileSync(NodePath.join(outDir, "summary.md"), `${lines.join("\n")}\n`);
process.stdout.write(`${lines.join("\n")}\n`);
