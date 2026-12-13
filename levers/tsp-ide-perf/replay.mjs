import * as NodeAssert from "node:assert/strict";
import { fixture, large, bytes, report } from "./common.mjs";
import {
  BufferSync,
  matchCompletions,
} from "../../packages/client-runtime/src/state/codeIntelEditing.ts";
import { PredictionSession } from "../../packages/client-runtime/src/state/editPrediction.ts";
import { applyTextChanges } from "../../apps/server/src/codeIntel/BufferStore.ts";
import { cutWindow, EDIT_FORMATS } from "../../apps/server/src/editPrediction/EditFormats.ts";
import { fileContentRevision } from "../../packages/shared/src/fileContentRevision.ts";

function cpu(name, action) {
  const samples = [];
  for (let i = 0; i < 70; i++) {
    const start = process.threadCpuUsage();
    for (let repeat = 0; repeat < 10; repeat++) action(i);
    const elapsed = process.threadCpuUsage(start);
    if (i >= 20) samples.push((elapsed.user + elapsed.system) / 10000);
  }
  report(name, samples, "ms thread CPU");
}

const caret = { line: 4999, character: 0 };
const range = { start: caret, end: caret };
const changes = [{ range, text: "a" }];
const names = fixture.match(/[a-zA-Z]+/g);
const items = Array.from({ length: 200 }, (_, i) => ({
  label: names[i % names.length] + i,
  kind: "variable",
  edit: { range, text: names[i % names.length] + i },
}));
const list = { items, listId: "1", revision: fileContentRevision(large), isIncomplete: false };
const wire = JSON.stringify(list);
console.log("200 items", bytes(list), "B");
cpu("list decode + first filter", () => matchCompletions(JSON.parse(wire).items, ""));
cpu("filter 200 (0 requests)", (i) => matchCompletions(items, ["r", "re", "rec", "reco"][i % 4]));
cpu("apply key at EOF", () => applyTextChanges(large, changes));
const format = EDIT_FORMATS.taggedLines;
const window = cutWindow(large, caret);
const reply = format.parser(window).feed("=5000│abc\n");
cpu("cut window", () => cutWindow(large, caret));
cpu("prediction to edits", () => format.toPrediction(large, window, reply));
cpu("single revision", () => fileContentRevision(large));
const file = { cwd: "/workspace", path: "records.tsp" };
const sizes = [];
let last;
const sync = new BufferSync(large, async (payload, revision) => {
  last = payload._tag === "open" ? payload.text : applyTextChanges(last, payload.changes);
  NodeAssert.equal(fileContentRevision(last), revision);
  sizes.push(bytes({ ...file, sync: payload, revision }));
  return "synced";
});
let text = large;
for (const letter of "records".repeat(10)) {
  text = applyTextChanges(text, [{ range, text: letter }]);
  sync.change(text, [{ range, text: letter }]);
  await sync.settled();
}
NodeAssert.equal(last, text);
console.log("first sync", sizes.shift(), "B");
report("incremental sync", sizes, "B");

// Replay deterministic RPC arrivals with a virtual clock so host contention cannot stretch a timer.
for (const dwell of [150, 500]) {
  const starts = [],
    lags = [],
    requests = [],
    responses = [];
  for (let i = 0; i < 20; i++) {
    let now = 0,
      id = 0;
    const timers = new Set();
    const setTimer = (run, ms) => {
      const t = { run, at: now + ms };
      timers.add(t);
      return t;
    };
    const advance = (ms) => {
      const end = now + ms;
      for (;;) {
        const t = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!t || t.at > end) break;
        now = t.at;
        timers.delete(t);
        t.run();
      }
      now = end;
    };
    const arrivals = [];
    const session = new PredictionSession({
      now: () => now,
      setTimer,
      clearTimer: (t) => timers.delete(t),
      onBroken: () => {},
      async predict(input) {
        const start = input.caret;
        const revision = fileContentRevision("a".repeat(start.character));
        const result = {
          id: String(++id),
          revision,
          newCursor: { ...start, character: start.character + 1 },
          edits: [{ range: { start, end: start }, newText: "a" }],
          timing: { contextMs: 0, totalMs: 100 },
        };
        arrivals[start.character] = { start: now, ready: now + 100, assume: input.assume };
        if (input.assume === undefined) advance(100);
        requests.push(bytes(input));
        responses.push(bytes(result));
        return { _tag: "ok", result };
      },
    });
    let shownAt;
    for (let step = 0; step <= 3; step++) {
      const lineText = "a".repeat(step),
        revision = fileContentRevision(lineText);
      const ask = {
        document: { ...file, buffer: revision },
        caret: { line: 0, character: step },
        lineText,
        revision,
        history: [],
      };
      const previous = now;
      const answer = await session.predict(ask, new AbortController().signal);
      NodeAssert.equal(answer.newCursor.character, step + 1);
      const arrival = arrivals[step];
      if (step) {
        starts.push(arrival.start - shownAt);
        lags.push(Math.max(0, arrival.ready - previous));
      }
      advance(Math.max(0, arrival.ready - now));
      shownAt = now;
      advance(dwell);
    }
    session.dispose();
  }
  report("Tab every " + dwell + " ms: lead request delay", starts, "virtual ms");
  report("remaining wait, 100 ms RPC", lags, "virtual ms");
  report("predict input", requests, "B");
  report("predict output", responses, "B");
}
