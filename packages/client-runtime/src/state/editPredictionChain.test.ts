import { expect, it } from "vite-plus/test";
import { PredictionSession, type PredictionAsk, type PredictOutcome } from "./editPrediction.ts";

const ask = (lineText: string): PredictionAsk => ({
  document: { cwd: "/work", path: "example.tsp", buffer: lineText },
  caret: { line: 0, character: lineText.length },
  lineText,
  revision: lineText,
  history: [],
});

it("prefetches through three Tabs and keeps the same next edit while typing through a ghost", async () => {
  const calls: Array<string | undefined> = [];
  const signals: AbortSignal[] = [];
  const timers = new Set<() => void>();
  const session = new PredictionSession({
    predict: async (input, signal): Promise<PredictOutcome> => {
      calls.push(input.assume);
      signals.push(signal);
      const start = input.caret;
      const revision = "ab".repeat(start.character / 2);
      return {
        _tag: "ok",
        result: {
          id: String(calls.length),
          revision,
          edits: [{ range: { start, end: start }, newText: "ab" }],
          newCursor: { line: 0, character: start.character + 2 },
          timing: { contextMs: 0, totalMs: 0 },
        },
      };
    },
    now: () => 0,
    setTimer: (run, ms) => {
      if (ms === 0) timers.add(run);
      return run;
    },
    clearTimer: (timer) => timers.delete(timer as () => void),
    onBroken: () => {},
  });
  const show = async (text: string) => {
    const shown = await session.predict(ask(text), new AbortController().signal);
    for (const run of timers) run();
    timers.clear();
    return shown;
  };
  expect((await show(""))?.id).toBe("1");
  expect(calls).toEqual([undefined, "1"]);
  expect((await show("a"))?.edits[0]?.newText).toBe("b");
  expect(signals[1]?.aborted).toBe(false);
  for (let step = 1; step <= 3; step++) {
    expect((await show("ab".repeat(step)))?.id).toBe(String(step + 1));
  }
  expect(calls).toEqual([undefined, "1", "2", "3", "4"]);
  session.dispose();
  expect(signals.at(-1)?.aborted).toBe(true);
});
