import { large, report } from "./common.mjs";
import { createTspTyping } from "../../packages/client-runtime/src/tspTyping.ts";

for (const [label, text] of [
  ["5k", large],
  ["20k", "/*x*/\n".repeat(19999)],
]) {
  const lines = text.split("\n");
  const line = lines.length - 1;
  lines[line] = "items |> map(score) |> sum |";
  const starts = [0];
  for (const value of lines) starts.push(starts.at(-1) + value.length + 1);
  for (const key of [
    { kind: "enter" },
    { kind: "text", text: ">" },
    { kind: "text", text: '"' },
    { kind: "text", text: "a" },
  ]) {
    const { typing } = createTspTyping("tsp");
    let reads = 0;
    const input = {
      key,
      position: { line, character: lines[line].length },
      lineCount: lines.length,
      lineAt: (i) => {
        reads++;
        return lines[i];
      },
      offsetAt: (p) => starts[p.line] + p.character,
      positionAt: (offset) => {
        let low = 0,
          high = line;
        while (low < high) {
          const mid = (low + high + 1) >> 1;
          if (starts[mid] <= offset) low = mid;
          else high = mid - 1;
        }
        return { line: low, character: offset - starts[low] };
      },
    };
    const samples = [];
    for (let i = 0; i < 60; i++) {
      const start = process.threadCpuUsage();
      for (let n = 0; n < 5; n++) typing(input);
      const elapsed = process.threadCpuUsage(start);
      if (i >= 10) samples.push((elapsed.user + elapsed.system) / 5000);
    }
    report(
      label + " " + (key.text ?? key.kind) + " reads=" + reads / 300,
      samples,
      "ms thread CPU",
    );
  }
}
