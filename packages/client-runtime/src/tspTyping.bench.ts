// The typing path's budget is 1 ms a key at p95 (tsp-ide DESIGN.md, Latency and wire budgets).
// Run from the repository root: node packages/client-runtime/src/tspTyping.bench.ts
// It prints p50, p95 and p99 of one key through the editor hook, for every shared case and for
// keys deep in a large file.

import cases from "./tspEditing/editing.cases.json" with { type: "json" };
import { createTspTyping, tspLanguageOfPath, type TypingInput } from "./tspTyping.ts";

const ROUNDS = 1_000;

interface Key {
  readonly language: "tsp" | "tspx";
  readonly input: TypingInput;
}

function keyAt(
  language: Key["language"],
  lines: ReadonlyArray<string>,
  at: TypingInput["position"],
  name: string,
): Key {
  const key: TypingInput["key"] =
    name === "\n"
      ? { kind: "enter" }
      : name === "Backspace"
        ? { kind: "backspace" }
        : { kind: "text", text: name };
  return {
    language,
    input: {
      key,
      position: at,
      lineCount: lines.length,
      lineAt: (line) => lines[line]!,
      version: 0,
    },
  };
}

const shared = cases.map((entry) =>
  keyAt(tspLanguageOfPath(entry.file)!, entry.input.split("\n"), entry.position, entry.key),
);

// 5,000 lines, about 200 KB. The caret sits about 60 Ki units in, just inside the module's context
// limit, so each probe scans as far as it ever does.
const large = Array.from(
  { length: 5_000 },
  (_, index) => `    let value${index} = "text ${index}" |> trim;`,
);
const deep = 1_400;
const pipe = "items |> map(score) |> sum |";
const withPipe = [...large.slice(0, deep), pipe, ...large.slice(deep + 1)];
const largeKeys: ReadonlyArray<readonly [string, Key]> = [
  ["a letter", keyAt("tsp", large, { line: deep, character: 4 }, "x")],
  ["a quote", keyAt("tsp", large, { line: deep, character: 4 }, '"')],
  ["Enter", keyAt("tsp", large, { line: deep, character: large[deep]!.length }, "\n")],
  ["a pipe break", keyAt("tsp", withPipe, { line: deep, character: pipe.length }, ">")],
  ["a letter at line 5,000", keyAt("tsp", large, { line: 4_999, character: 4 }, "x")],
];

function percentiles(keys: ReadonlyArray<Key>): string {
  const samples: number[] = [];
  const typing = { tsp: createTspTyping("tsp"), tspx: createTspTyping("tspx") };
  for (let round = 0; round < ROUNDS; round++) {
    for (const { language, input } of keys) {
      const start = performance.now();
      typing[language](input);
      samples.push(performance.now() - start);
    }
  }
  samples.sort((a, b) => a - b);
  const at = (fraction: number) => samples[Math.floor(samples.length * fraction)]!.toFixed(3);
  return `p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, p99 ${at(0.99)} ms, min ${samples[0]!.toFixed(3)} ms`;
}

process.stdout.write(`43 shared cases:            ${percentiles(shared)}\n`);
for (const [label, key] of largeKeys) {
  process.stdout.write(`${`5,000-line file, ${label}:`.padEnd(28)}${percentiles([key])}\n`);
}
