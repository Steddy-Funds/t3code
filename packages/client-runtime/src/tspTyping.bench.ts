import { bench, describe } from "vite-plus/test";

import { resolveTyping } from "./editing/typingRules";
import { caseInput } from "./tspEditing/caseInput";
import cases from "./tspEditing/editing.cases.json";
import { tspLanguageOfPath, tspTypingRules } from "./tspTyping";

// The typing path's budget is 1 ms a key at p95 (DESIGN.md, Latency and wire budgets).
// Run with `vp test bench --run src/tspTyping.bench.ts` from this package.

const shared = cases.map((entry) => ({
  rules: tspTypingRules(tspLanguageOfPath(entry.file)!),
  input: caseInput(entry.input, entry.position, entry.key),
}));

// The longest scan the rules allow: Enter after a list item, looking back over 63 comma-ended items.
const items = Array.from({ length: 62 }, (_, index) => `    item${index},`);
const list = ["score(", ...items, "    last", ")"].join("\n");
const longestList = {
  rules: tspTypingRules("tsp"),
  input: caseInput(list, { line: items.length + 1, character: 8 }, "\n"),
};

describe("TSP typing, one key", () => {
  for (const [index, { rules, input }] of shared.entries()) {
    bench(`shared case ${index + 1}`, () => {
      resolveTyping(rules, input);
    });
  }
  bench("Enter after 63 list items", () => {
    resolveTyping(longestList.rules, longestList.input);
  });
});
