// oxlint-disable effecttsgo/node-builtin-import -- the binary under test is named by an environment variable.
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import { describe, expect, it } from "@effect/vitest";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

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
