import * as NodePath from "node:path";
import { fixture, bytes, report } from "./common.mjs";
import * as Effect from "../../apps/server/node_modules/effect/dist/Effect.js";
import * as Layer from "../../apps/server/node_modules/effect/dist/Layer.js";
import * as Tracer from "../../apps/server/node_modules/effect/dist/Tracer.js";
import * as NodeServices from "../../apps/server/node_modules/@effect/platform-node/dist/NodeServices.js";
import { fileContentRevision } from "../../packages/shared/src/fileContentRevision.ts";
import { makeWorkspace } from "../../apps/server/src/codeIntel/testing/harness.ts";
import * as CodeIntel from "../../apps/server/src/codeIntel/CodeIntel.ts";
import * as Pool from "../../apps/server/src/codeIntel/LanguageServerPool.ts";
import * as Watcher from "../../apps/server/src/codeIntel/WorkspaceWatcher.ts";
import { LanguageServerBinaries } from "../../apps/server/src/codeIntel/LanguageServerBinaries.ts";
import { PythonEnvironment } from "../../apps/server/src/codeIntel/PythonEnvironment.ts";
import { ServerConfig } from "../../apps/server/src/config.ts";
import { ServerSettingsService } from "../../apps/server/src/serverSettings.ts";
import * as Files from "../../apps/server/src/workspace/WorkspaceFileSystem.ts";
import * as Paths from "../../apps/server/src/workspace/WorkspacePaths.ts";
import { KnownWorkspaces } from "../../apps/server/src/workspace/KnownWorkspaces.ts";
import { WorkspaceEntries } from "../../apps/server/src/workspace/WorkspaceEntries.ts";
import {
  EditPrediction,
  make as makePrediction,
} from "../../apps/server/src/editPrediction/EditPrediction.ts";
import { TextGenerators } from "../../apps/server/src/textGeneration/TextGenerators.ts";
import { RecentChat } from "../../apps/server/src/editPrediction/RecentChat.ts";
if (!process.argv[2]) throw Error("Pass the path to a trusted TSP binary");
const layer = Layer.effect(EditPrediction, makePrediction).pipe(
  Layer.provide(Layer.mock(TextGenerators)({})),
  Layer.provide(Layer.mock(RecentChat)({})),
  Layer.provideMerge(CodeIntel.layer),
  Layer.provide(Pool.layer),
  Layer.provide(Watcher.layer),
  Layer.provide(
    Layer.mock(LanguageServerBinaries)({
      resolve: (languageId) =>
        Effect.succeed({
          _tag: "LaunchSpec",
          languageId,
          name: "TSP",
          version: "local",
          source: "external",
          command: NodePath.resolve(process.argv[2]),
          args: ["lsp"],
        }),
    }),
  ),
  Layer.provide(Layer.mock(PythonEnvironment)({})),
  Layer.provide(ServerSettingsService.layerTest({ tabCompletion: { enabled: true } })),
  Layer.provide(Files.layer),
  Layer.provide(Paths.layer),
  Layer.provide(Layer.mock(WorkspaceEntries)({})),
  Layer.provide(Layer.mock(KnownWorkspaces)({ assertContains: () => Effect.void })),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "perf-tsp-" })),
  Layer.provideMerge(NodeServices.layer),
);
const spans = [];
const tracer = Tracer.make({
  span(options) {
    const span = Tracer.nativeTracer.span(options);
    const cpu = process.threadCpuUsage();
    const end = span.end.bind(span);
    span.end = (...args) => {
      const elapsed = process.threadCpuUsage(cpu);
      span.cpu = (elapsed.user + elapsed.system) / 1000;
      return end(...args);
    };
    spans.push(span);
    return span;
  },
});
const metrics = new Map();
const pairs = new Map();
function measurePipe(name, method) {
  const outer = spans.find((s) => s.name === name && s.status._tag === "Ended");
  if (!outer) return;
  const total = Number(outer.status.endTime - outer.status.startTime) / 1e6;
  const calls = spans.filter(
    (s) => s.status._tag === "Ended" && s.attributes.get("rpc.method") === method,
  );
  if (!calls.length) return;
  const lsp = calls.reduce(
    (sum, s) => sum + Number(s.status.endTime - s.status.startTime) / 1e6,
    0,
  );
  sample(name + " outside pipe", total - lsp);
  if (!pairs.has(name)) pairs.set(name, []);
  pairs.get(name).push({ total, lsp });
}
function sample(name, value) {
  if (!metrics.has(name)) metrics.set(name, []);
  metrics.get(name).push(value);
}
const program = Effect.gen(function* () {
  const intel = yield* CodeIntel.CodeIntel;
  const service = yield* EditPrediction;
  const path = "records.tsp";
  const cwd = yield* makeWorkspace({ [path]: fixture, "scope.tsp": "" });
  const client = yield* intel.connect;
  const pos = fixture.indexOf("let defaults");
  const before = fixture.slice(0, pos).split("\n");
  const position = { line: before.length - 1, character: before.at(-1).length };
  let base;
  for (let i = -1; i < Number(process.argv[3] ?? 20); i++) {
    const text = fixture + "\n" + " ".repeat(i + 1);
    const revision = fileContentRevision(text);
    const eof = { line: fixture.split("\n").length, character: i };
    const sync = base
      ? { _tag: "change", base, changes: [{ range: { start: eof, end: eof }, text: " " }] }
      : { _tag: "open", text };
    base = revision;
    const document = { cwd, path, buffer: revision };
    const session = yield* service.connect(client);
    spans.length = 0;
    const list = yield* Effect.all(
      [
        intel.syncBuffer({ cwd, path, sync, revision }, client),
        intel.completion({ document, position }, client),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map((x) => x[1]));
    if (!list.items.length) throw Error("Empty list");
    const help = yield* intel.signatureHelp(
      {
        document,
        position: { line: position.line, character: "    let defaults = Settings(".length },
        triggerCharacter: "(",
        isRetrigger: false,
      },
      client,
    );
    const prepared = yield* service.prepare(
      { document, firstLine: before[0], recentFiles: ["scope.tsp"] },
      session,
    );
    const semantic = yield* intel.semanticTokens({ document }, client);
    const diagnostics = yield* intel.diagnostics({ document }, client).pipe(Effect.result);
    if (i === -1) {
      console.log(
        "warmup",
        list.items.length,
        "items",
        help.signatures.length,
        "signatures",
        prepared.blocks,
        semantic.data?.length,
        "semantic integers",
        diagnostics._tag,
      );
      continue;
    }

    for (const span of spans) {
      if (span.status._tag !== "Ended") continue;
      const ms = Number(span.status.endTime - span.status.startTime) / 1e6;
      const method = span.attributes.get("rpc.method");

      if (
        (method || /^(EditPrediction|CodeIntel)\./.test(span.name)) &&
        span.status.exit._tag === "Success"
      ) {
        sample(method || span.name, ms);
        sample((method || span.name) + " CPU", span.cpu);
      }
    }
    measurePipe("CodeIntel.completion", "textDocument/completion");
    measurePipe("CodeIntel.signatureHelp", "textDocument/signatureHelp");
    measurePipe("CodeIntel.semanticTokens", "textDocument/semanticTokens/full");
    measurePipe("CodeIntel.documentSymbols", "textDocument/documentSymbol");
    sample("list bytes", bytes(list));
    if (diagnostics._tag === "Failure")
      console.log("diagnostics failure", diagnostics.failure.reason);
  }
});
await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(layer), Effect.withTracer(tracer)),
);
for (const [name, samples] of metrics)
  report(
    name,
    samples,
    name === "list bytes" ? "B" : name.endsWith("CPU") ? "ms thread CPU" : "ms wall",
  );
for (const [name, rows] of pairs) {
  const sorted = rows.toSorted((a, b) => a.total - b.total);
  console.log(name, "p95 request wall ms", sorted[Math.ceil(rows.length * 0.95) - 1]);
}
