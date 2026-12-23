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
  const caret = ask("").caret;
  session.noteEdit({ changes: [{ range: { start: caret, end: caret }, text: "a" }] });
  expect((await show("a"))?.edits[0]?.newText).toBe("b");
  expect(signals[1]?.aborted).toBe(false);
  for (let step = 1; step <= 3; step++) {
    expect((await show("ab".repeat(step)))?.id).toBe(String(step + 1));
  }
  expect(calls).toEqual([undefined, "1", "2", "3", "4"]);
  session.dispose();
  expect(signals.at(-1)?.aborted).toBe(true);
});

it("uses an answer that arrived between a matching keystroke and the next pause", async () => {
  const pending = Promise.withResolvers<PredictOutcome>();
  let regular = 0;
  const session = new PredictionSession({
    predict: async (input) => {
      if (input.assume !== undefined || ++regular > 1) return { _tag: "interrupted" };
      return pending.promise;
    },
    now: () => 0,
    setTimer: () => undefined,
    clearTimer: () => {},
    onBroken: () => {},
  });
  const controller = new AbortController();
  const original = session.predict(ask("r"), controller.signal);
  const start = ask("r").caret;
  const range = { start, end: start };
  controller.abort();
  session.orphan();
  session.noteEdit({ changes: [{ range, text: "e" }] });
  pending.resolve({
    _tag: "ok",
    result: {
      id: "first",
      revision: "r",
      newCursor: ask("record").caret,
      edits: [{ range, newText: "ecord" }],
      timing: { contextMs: 0, totalMs: 0 },
    },
  });
  expect(await original).toBeUndefined();
  const next = await session.predict(ask("re"), new AbortController().signal);
  expect(next?.edits[0]?.newText).toBe("cord");
  expect(regular).toBe(1);
  session.dispose();
});
