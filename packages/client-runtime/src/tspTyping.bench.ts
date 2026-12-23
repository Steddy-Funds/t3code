// The typing path's budget is 1 ms a key at p95 (tsp-ide DESIGN.md, Latency and wire budgets).
// Run from the repository root: node packages/client-runtime/src/tspTyping.bench.ts
// It prints the time of one key through the editor hook: every shared case, and keys at the end
// of large files, where the module reads the most it ever does.

import cases from "./tspEditing/editing.cases.json" with { type: "json" };
import { createTspTyping, tspLanguageOfPath, type TypingInput } from "./tspTyping.ts";

const ROUNDS = 500;

/** A document with the editor's own offset lookups: line starts and a binary search. */
function documentOf(lines: ReadonlyArray<string>) {
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1)! + line.length + 1);
  return {
    lineCount: lines.length,
    lineAt: (line: number) => lines[line]!,
    offsetAt: (position: { line: number; character: number }) =>
      starts[position.line]! + position.character,
    positionAt: (offset: number) => {
      let low = 0;
      let high = lines.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (starts[middle]! <= offset) low = middle;
        else high = middle - 1;
      }
      return { line: low, character: offset - starts[low]! };
    },
  };
}

function keyOf(name: string): TypingInput["key"] {
  if (name === "\n") return { kind: "enter" };
  if (name === "Backspace") return { kind: "backspace" };
  return { kind: "text", text: name };
}

interface Key {
  readonly language: "tsp" | "tspx";
  readonly input: TypingInput;
}

function keyAt(lines: ReadonlyArray<string>, line: number, character: number, name: string): Key {
  return {
    language: "tsp",
    input: { ...documentOf(lines), key: keyOf(name), position: { line, character } },
  };
}

function report(label: string, keys: ReadonlyArray<Key>) {
  const samples: number[] = [];
  const sessions = { tsp: createTspTyping("tsp"), tspx: createTspTyping("tspx") };
  for (let round = 0; round < ROUNDS; round++) {
    for (const { language, input } of keys) {
      const start = performance.now();
      sessions[language].typing(input);
      samples.push(performance.now() - start);
    }
  }
  samples.sort((a, b) => a - b);
  const at = (fraction: number) => samples[Math.floor(samples.length * fraction)]!.toFixed(3);
  process.stdout.write(
    `${label.padEnd(44)} p50 ${at(0.5)}  p95 ${at(0.95)}  p99 ${at(0.99)}  min ${samples[0]!.toFixed(3)} ms\n`,
  );
}

report(
  `${cases.length} shared cases`,
  cases.map((entry) => ({
    language: tspLanguageOfPath(entry.file)!,
    input: {
      ...documentOf(entry.input.split("\n")),
      key: keyOf(entry.key),
      position: entry.position,
    },
  })),
);

// 20,000 short lines (120 KB), the caret on the last: the most lines a probe ever joins.
const short = [...Array.from({ length: 20_000 }, () => "/*x*/"), "let total = items"];
const last = short.length - 1;
report("120 KB of short lines: a letter", [keyAt(short, last, 17, "a")]);
report("120 KB of short lines: Enter", [keyAt(short, last, 17, "\n")]);
report("120 KB of short lines: a quote", [keyAt(short, last, 12, '"')]);
const pipe = [...short.slice(0, -1), "items |> map(score) |> sum |"];
report("120 KB of short lines: a pipe break", [keyAt(pipe, last, 28, ">")]);

// 5,000 long lines (200 KB).
const long = Array.from(
  { length: 5_000 },
  (_, index) => `    let value${index} = "text ${index}" |> trim;`,
);
report("200 KB of long lines: a letter", [keyAt(long, 4_999, 4, "x")]);
report("200 KB of long lines: Enter", [keyAt(long, 4_999, long[4_999]!.length, "\n")]);
