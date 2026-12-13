// oxlint-disable effecttsgo/node-builtin-import -- the binary under test is named by an environment variable.
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import { describe, expect, it } from "@effect/vitest";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { formatSection, type TspFileContext } from "../editPrediction/ContextFetchers.ts";
import * as CodeIntel from "./CodeIntel.ts";
import { inScenario, makeWorkspace, type Scenario } from "./testing/harness.ts";

/**
 * Against a real `tsp lsp`, run only when `T3_TSP_BIN` names the executable:
 *   T3_TSP_BIN=/path/to/tsp vp test run src/codeIntel/CodeIntel.tsp.test.ts
 */
const tspBinary = NodeProcess.env.T3_TSP_BIN;
const isExecutable = (file: string | undefined) => {
  if (file === undefined || file.length === 0) return false;
  try {
    NodeFS.accessSync(file, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const PAY =
  "record Order(total: int, paid: bool);\nfunction charge(o: Order): int {\n    return o\n}\n";
/** The end of `return o`. */
const AFTER_O = { line: 2, character: 12 } as const;
const TIMED_CALLS = 20;

const at = (line: number, character: number) => ({ line, character });

const withRealTsp = <A, E, R>(body: (scenario: Scenario) => Effect.Effect<A, E, R>) =>
  inScenario({}, (scenario) => {
    scenario.commandByLanguage.set("tsp", { command: tspBinary ?? "", args: ["lsp"] });
    return body(scenario);
  });

const syncOpen = (cwd: string, text: string, client: CodeIntel.CodeIntelClient, path = "pay.tsp") =>
  Effect.flatMap(CodeIntel.CodeIntel, (codeIntel) =>
    codeIntel.syncBuffer(
      { cwd, path, sync: { _tag: "open", text }, revision: fileContentRevision(text) },
      client,
    ),
  );

/** Types one character at the end of the text, as the editor does, and asks for a completion. */
const timedCompletions = (cwd: string, client: CodeIntel.CodeIntelClient, first: string) =>
  Effect.gen(function* () {
    const codeIntel = yield* CodeIntel.CodeIntel;
    let text = first;
    yield* syncOpen(cwd, text, client);
    const ask = () =>
      codeIntel.completion(
        {
          document: { cwd, path: "pay.tsp", buffer: fileContentRevision(text) },
          position: AFTER_O,
        },
        client,
      );
    // The first call starts the server and loads the project: only warm calls are measured.
    yield* ask();

    const milliseconds: Array<number> = [];
    for (let index = 0; index < TIMED_CALLS; index += 1) {
      const lastLine = text.split("\n").length - 1;
      const next = `${text}x`;
      yield* codeIntel.syncBuffer(
        {
          cwd,
          path: "pay.tsp",
          sync: {
            _tag: "change",
            base: fileContentRevision(text),
            changes: [
              {
                range: {
                  start: at(lastLine, text.length - text.lastIndexOf("\n") - 1),
                  end: at(lastLine, text.length - text.lastIndexOf("\n") - 1),
                },
                text: "x",
              },
            ],
          },
          revision: fileContentRevision(next),
        },
        client,
      );
      text = next;
      const [elapsed] = yield* Effect.timed(ask());
      milliseconds.push(Duration.toMillis(elapsed));
    }
    return milliseconds;
  });

const percentile = (sorted: ReadonlyArray<number>, fraction: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? Number.NaN;

const summary = (label: string, milliseconds: ReadonlyArray<number>) => {
  const sorted = milliseconds.toSorted((left, right) => left - right);
  return `[tsp completion timing] ${label}: n=${sorted.length} p50=${percentile(sorted, 0.5).toFixed(1)}ms p95=${percentile(sorted, 0.95).toFixed(1)}ms`;
};

/** The numbers are this test's output: they go to the run's log, not to an assertion. */
function printTiming(line: string) {
  NodeProcess.stdout.write(`${line}\n`);
}

describe.skipIf(!isExecutable(tspBinary))("CodeIntel against a real tsp server", () => {
  it.live("offers its features once it has started", () =>
    withRealTsp(() =>
      Effect.gen(function* () {
        const codeIntel = yield* CodeIntel.CodeIntel;
        const cwd = yield* makeWorkspace({ "pay.tsp": PAY });

        yield* codeIntel.hover({ document: { cwd, path: "pay.tsp" }, position: at(0, 8) });
        const status = yield* codeIntel.status({ cwd });

        const features = status.servers.find((server) => server.languageId === "tsp")?.features;
        expect(features?.completion?.triggerCharacters).toContain(".");
        expect(features?.signatureHelp?.triggerCharacters).toContain("(");
        expect(features?.diagnostics).toBe(true);
        // The server also lists `>`: the editor types that for itself.
        expect(features?.onTypeFormatting).toEqual({ triggerCharacters: [";"] });
      }),
    ),
  );

  it.live("answers markdown for a hover on a name it declares", () =>
    withRealTsp(() =>
      Effect.gen(function* () {
        const codeIntel = yield* CodeIntel.CodeIntel;
        const cwd = yield* makeWorkspace({ "pay.tsp": PAY });

        const hover = yield* codeIntel.hover({
          document: { cwd, path: "pay.tsp" },
          position: at(0, 8),
        });

        expect(hover.markdown).toEqual(expect.stringContaining("Order"));
      }),
    ),
  );

  it.live("completes the text of an unsaved buffer, at the buffer's revision", () =>
    withRealTsp(() =>
      Effect.gen(function* () {
        const codeIntel = yield* CodeIntel.CodeIntel;
        const client = yield* codeIntel.connect;
        const cwd = yield* makeWorkspace({ "pay.tsp": PAY });
        const edited = `${PAY}// edited\n`;
        yield* syncOpen(cwd, edited, client);

        const result = yield* codeIntel.completion(
          {
            document: { cwd, path: "pay.tsp", buffer: fileContentRevision(edited) },
            position: AFTER_O,
          },
          client,
        );

        expect(result.revision).toBe(fileContentRevision(edited));
        const own = result.items.find((item) => item.label === "o");
        expect(own?.edit.range).toEqual({ start: at(2, 11), end: at(2, 12) });
      }),
    ),
  );

  it.live("reports a syntax error in an unsaved buffer", () =>
    withRealTsp(() =>
      Effect.gen(function* () {
        const codeIntel = yield* CodeIntel.CodeIntel;
        const client = yield* codeIntel.connect;
        const cwd = yield* makeWorkspace({ "pay.tsp": PAY });
        const broken = "record Order(total: int, paid: bool\nfunction (\n";
        yield* syncOpen(cwd, broken, client);

        const result = yield* codeIntel.diagnostics(
          { document: { cwd, path: "pay.tsp", buffer: fileContentRevision(broken) } },
          client,
        );

        expect(result.diagnostics.map((diagnostic) => diagnostic.severity)).toContain("error");
        expect(result.revision).toBe(fileContentRevision(broken));
      }),
    ),
  );

  describe("a composer block as a scratch document", () => {
    const FILES = {
      "src/shop/payments/pay.tsp": "record Hold(id: int);\n",
      "src/shop/contracts/fees.tsp": "record Fee(amount: int);\n",
    };
    // Two sections, each placed by a marker at its own file, as `lowerBlock` writes them.
    const BLOCK = [
      "/* src/shop/payments/pay.tsp: namespace shop.payments */",
      "let hold: Ho",
      "/* src/shop/contracts/fees.tsp: namespace shop.contracts */",
      "let fee: Fe",
      "let broken: Nowhere = 1;",
    ].join("\n");

    const syncBlock = (cwd: string, text: string, client: CodeIntel.CodeIntelClient) =>
      Effect.flatMap(CodeIntel.CodeIntel, (codeIntel) =>
        codeIntel.syncBuffer(
          {
            cwd,
            path: "block.tsp",
            scratch: true,
            sync: { _tag: "open", text },
            revision: fileContentRevision(text),
          },
          client,
        ),
      );
    const document = (cwd: string, text: string) => ({
      cwd,
      path: "block.tsp",
      scratch: true,
      buffer: fileContentRevision(text),
    });

    it.live("completes each section from its own place's names", () =>
      withRealTsp(() =>
        Effect.gen(function* () {
          const codeIntel = yield* CodeIntel.CodeIntel;
          const client = yield* codeIntel.connect;
          const cwd = yield* makeWorkspace(FILES);
          yield* syncBlock(cwd, BLOCK, client);
          const labelsAt = (line: number, character: number) =>
            codeIntel
              .completion({ document: document(cwd, BLOCK), position: at(line, character) }, client)
              .pipe(Effect.map((result) => result.items.map((item) => item.label)));

          const payments = yield* labelsAt(1, 12);
          const contracts = yield* labelsAt(3, 11);

          expect(payments).toContain("Hold");
          expect(payments).not.toContain("Fee");
          expect(contracts).toContain("Fee");
          expect(contracts).not.toContain("Hold");
        }),
      ),
    );

    it.live("reports problems in block positions, and sections from its markers", () =>
      withRealTsp(() =>
        Effect.gen(function* () {
          const codeIntel = yield* CodeIntel.CodeIntel;
          const client = yield* codeIntel.connect;
          const cwd = yield* makeWorkspace(FILES);
          yield* syncBlock(cwd, BLOCK, client);

          const problems = yield* codeIntel.diagnostics({ document: document(cwd, BLOCK) }, client);
          const scopes = yield* codeIntel.scopes(
            {
              document: document(cwd, BLOCK),
              paths: ["src/shop/payments/pay.tsp", "src/shop/payments/fees.tsp"],
            },
            client,
          );

          expect(problems.revision).toBe(fileContentRevision(BLOCK));
          expect(
            problems.diagnostics.some(
              (diagnostic) =>
                diagnostic.range.start.line === 4 && diagnostic.message.includes("Nowhere"),
            ),
          ).toBe(true);
          expect(scopes.anchors).toEqual([
            {
              path: "src/shop/payments/pay.tsp",
              exists: true,
              namespace: "shop.payments",
              line: 1,
            },
            { path: "src/shop/payments/fees.tsp", exists: false, namespace: "shop.payments" },
          ]);
          expect(
            scopes.sections.map((section) => [section.source, section.placement.namespace]),
          ).toEqual([
            ["marker", "shop.payments"],
            ["marker", "shop.contracts"],
          ]);
        }),
      ),
    );

    it.live("describes the caret's section to tab completion, not the block's first", () =>
      withRealTsp(() =>
        Effect.gen(function* () {
          const codeIntel = yield* CodeIntel.CodeIntel;
          const client = yield* codeIntel.connect;
          const cwd = yield* makeWorkspace(FILES);
          yield* syncBlock(cwd, BLOCK, client);
          const sectionAt = (position: { line: number; character: number }) =>
            codeIntel
              .languageRequest(
                {
                  document: document(cwd, BLOCK),
                  languageId: "tsp",
                  method: "tsp/fileContext",
                  params: { position },
                  deadline: Duration.seconds(5),
                },
                client,
              )
              .pipe(Effect.map((answer) => formatSection(answer as TspFileContext, position)));

          const contracts = yield* sectionAt(at(3, 11));
          const payments = yield* sectionAt(at(1, 12));

          expect(contracts).toContain("src/shop/contracts/fees.tsp");
          expect(contracts).toContain("namespace shop.contracts");
          expect(contracts).toContain("Fee");
          expect(contracts).not.toContain("Hold");
          expect(payments).toContain("namespace shop.payments");
          expect(payments).toContain("Hold");
        }),
      ),
    );

    it.live("ties a free-form comment's code between places, and a lowered choice places it", () =>
      withRealTsp(() =>
        Effect.gen(function* () {
          const codeIntel = yield* CodeIntel.CodeIntel;
          const client = yield* codeIntel.connect;
          const cwd = yield* makeWorkspace({
            "src/shop/refunds/refunds.tsp": "function settle(id: int): int { id }\n",
            "src/shop/returns/returns.tsp": "function settle(id: int): int { id }\n",
          });
          const free = "/* where refunds are handled */\nlet r = settle(1);";
          yield* syncBlock(cwd, free, client);
          const tied = yield* codeIntel.scopes(
            { document: document(cwd, free), paths: [] },
            client,
          );
          const candidates = tied.sections.flatMap((section) => section.candidates);

          expect(candidates.map(({ path }) => path).toSorted()).toEqual([
            "src/shop/refunds/refunds.tsp",
            "src/shop/returns/returns.tsp",
          ]);
          const chosen = candidates.find(({ path }) => path?.includes("refunds"))!;
          const lowered = `/* ${chosen.path}: namespace ${chosen.namespace}; where refunds are handled */\nlet r = settle(1);`;
          yield* codeIntel.syncBuffer(
            {
              cwd,
              path: "block.tsp",
              scratch: true,
              sync: {
                _tag: "change",
                base: fileContentRevision(free),
                changes: [
                  {
                    range: { start: at(0, 0), end: at(0, 31) },
                    text: lowered.split("\n")[0]!,
                  },
                ],
              },
              revision: fileContentRevision(lowered),
            },
            client,
          );
          const placed = yield* codeIntel.scopes(
            { document: document(cwd, lowered), paths: [] },
            client,
          );

          expect(placed.sections.map((section) => [section.source, section.placement])).toEqual([
            ["marker", { path: chosen.path, namespace: chosen.namespace }],
          ]);
          expect(placed.sections[0]!.candidates).toEqual([]);
        }),
      ),
    );

    it.live("never lets a block's declarations reach a real file", () =>
      withRealTsp(() =>
        Effect.gen(function* () {
          const codeIntel = yield* CodeIntel.CodeIntel;
          const client = yield* codeIntel.connect;
          const cwd = yield* makeWorkspace({
            ...FILES,
            "src/shop/payments/use.tsp": "let seen: BlockOnly = 1;\n",
          });
          const block =
            "/* src/shop/payments/pay.tsp: namespace shop.payments */\nrecord BlockOnly(id: int);";
          yield* syncBlock(cwd, block, client);
          yield* codeIntel.diagnostics({ document: document(cwd, block) }, client);

          const hover = yield* codeIntel.hover({
            document: { cwd, path: "src/shop/payments/use.tsp" },
            position: at(0, 12),
          });
          const problems = yield* codeIntel.diagnostics({
            document: { cwd, path: "src/shop/payments/use.tsp" },
          });

          expect(hover.markdown ?? "").not.toContain("record BlockOnly");
          expect(
            problems.diagnostics.some((diagnostic) => diagnostic.message.includes("BlockOnly")),
          ).toBe(true);
        }),
      ),
    );
  });

  it.live("times a completion after each keystroke, against the same call to a fake server", () =>
    Effect.gen(function* () {
      const real = yield* withRealTsp(() =>
        Effect.gen(function* () {
          const codeIntel = yield* CodeIntel.CodeIntel;
          const client = yield* codeIntel.connect;
          const cwd = yield* makeWorkspace({ "pay.tsp": PAY });
          return yield* timedCompletions(cwd, client, PAY);
        }),
      );
      const fake = yield* inScenario({ flags: ["--completion"] }, () =>
        Effect.gen(function* () {
          const codeIntel = yield* CodeIntel.CodeIntel;
          const client = yield* codeIntel.connect;
          const cwd = yield* makeWorkspace({ "pay.tsp": PAY });
          return yield* timedCompletions(cwd, client, PAY);
        }),
      );

      printTiming(summary("real tsp", real));
      printTiming(summary("fake fixture, instant answer", fake));
      expect(real).toHaveLength(TIMED_CALLS);
      expect(fake).toHaveLength(TIMED_CALLS);
    }),
  );
});
