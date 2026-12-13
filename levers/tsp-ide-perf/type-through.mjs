import { PredictionSession } from "../../packages/client-runtime/src/state/editPrediction.ts";
import { report } from "./common.mjs";

const waits = [];
const counts = [];
for (let i = 0; i < 20; i++) {
  let requests = 0;
  let now = 0;
  const initial = Promise.withResolvers();
  const session = new PredictionSession({
    predict: (input) => {
      if (input.assume) return Promise.resolve({ _tag: "interrupted" });
      requests++;
      if (requests === 1) return initial.promise;
      now += 100;
      return Promise.resolve({ _tag: "interrupted" });
    },
    now: () => now,
    setTimer: () => undefined,
    clearTimer: () => {},
    onBroken: () => {},
  });
  const ask = (lineText) => ({
    document: { cwd: "/work", path: "a.tsp" },
    caret: { line: 0, character: lineText.length },
    lineText,
    revision: lineText,
    history: [],
  });
  const controller = new AbortController();
  const original = session.predict(ask("r"), controller.signal);
  controller.abort();
  session.orphan();
  const start = ask("r").caret;
  const range = { start, end: start };
  session.noteEdit({ changes: [{ range, text: "e" }] });
  now = 80;
  initial.resolve({
    _tag: "ok",
    result: { id: "1", edits: [{ range, newText: "ecord" }], newCursor: ask("record").caret },
  });
  await original;
  now = 120;
  const shown = await session.predict(ask("re"), new AbortController().signal);
  if (shown?.edits[0]?.newText === "cord") waits.push(now - 120);
  counts.push(requests);
  session.dispose();
}
report("matching response during debounce", waits, "virtual ms");
report("regular prediction RPCs", counts, "calls");
