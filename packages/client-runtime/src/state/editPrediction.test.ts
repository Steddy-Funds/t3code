import { describe, expect, it } from "@effect/vitest";
import type {
  CodePosition,
  EditPredictionEdit,
  EditPredictionErrorReason,
  EditPredictionPredictInput,
  EditPredictionPredictResult,
} from "@t3tools/contracts";

import {
  CHAIN_AFTER_MS,
  type PredictionAsk,
  PredictionSession,
  type PredictionShown,
  type PredictOutcome,
  TYPE_THROUGH_MAX_CHARS,
  TYPE_THROUGH_MAX_MS,
  trimTyped,
  typedSince,
} from "./editPrediction.ts";

const pos = (line: number, character: number): CodePosition => ({ line, character });
const insertion = (at: CodePosition, newText: string): EditPredictionEdit => ({
  range: { start: at, end: at },
  newText,
});
const shown = (
  edits: ReadonlyArray<EditPredictionEdit>,
  newCursor: CodePosition = pos(0, 0),
): PredictionShown => ({ id: "p", edits, newCursor });

const document = { cwd: "/repo", path: "src/a.tsp", buffer: "rev" };
const ask = (caret: CodePosition, lineText: string, revision = "rev"): PredictionAsk => ({
  document,
  caret,
  lineText,
  revision,
  history: [],
});
const result = (
  id: string,
  edits: ReadonlyArray<EditPredictionEdit>,
  newCursor: CodePosition,
  revision = "rev",
): EditPredictionPredictResult => ({
  id,
  edits,
  newCursor,
  revision,
  timing: { contextMs: 0, totalMs: 0 },
});
const okOutcome = (value: EditPredictionPredictResult): PredictOutcome => ({
  _tag: "ok",
  result: value,
});
const typing = (at: CodePosition, text: string) => ({
  changes: [{ range: { start: at, end: at }, text }],
});

/** A manual clock and timer queue, and an RPC whose answers the test hands out. */
function harness(options: { readonly holdWhile?: () => boolean } = {}) {
  let clock = 0;
  let nextTimer = 1;
  const timers = new Map<number, { readonly at: number; readonly run: () => void }>();
  const calls: Array<{
    readonly input: EditPredictionPredictInput;
    readonly signal: AbortSignal;
    readonly resolve: (outcome: PredictOutcome) => void;
    settled: boolean;
  }> = [];
  const broken: Array<{ readonly reason: EditPredictionErrorReason } | null> = [];
  let inFlight = 0;
  let peakInFlight = 0;
  const waiters = new Set<{ readonly count: number; readonly resolve: () => void }>();

  const session = new PredictionSession({
    predict: (input, signal) =>
      new Promise<PredictOutcome>((resolvePromise) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        const call = {
          input,
          signal,
          settled: false,
          resolve: (outcome: PredictOutcome) => {
            if (call.settled) return;
            call.settled = true;
            inFlight -= 1;
            resolvePromise(outcome);
          },
        };
        // The web wrapper turns an aborted command into this.
        signal.addEventListener("abort", () => call.resolve({ _tag: "interrupted" }), {
          once: true,
        });
        calls.push(call);
        for (const waiter of waiters) {
          if (calls.length < waiter.count) continue;
          waiters.delete(waiter);
          waiter.resolve();
        }
      }),
    now: () => clock,
    setTimer: (run, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: clock + ms, run });
      return id;
    },
    clearTimer: (timer) => {
      timers.delete(timer as number);
    },
    onBroken: (state) => {
      broken.push(state);
    },
    ...(options.holdWhile === undefined ? {} : { holdWhile: options.holdWhile }),
  });

  /** Moves the clock, firing every timer that falls due on the way, in order. */
  const advance = (ms: number) => {
    const target = clock + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .toSorted(([, left], [, right]) => left.at - right.at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      clock = Math.max(clock, due[1].at);
      due[1].run();
    }
    clock = target;
  };

  return {
    session,
    calls,
    broken,
    advance,
    /** Resolves once the model has been asked `count` times in all. */
    callsReached: (count: number) =>
      calls.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.add({ count, resolve })),
    pendingTimers: () => timers.size,
    peakInFlight: () => peakInFlight,
  };
}

describe("typedSince", () => {
  const earlier = ask(pos(2, 3), "foo()");

  it("returns the text typed at the caret when the rest of the line is unchanged", () => {
    expect(typedSince(earlier, ask(pos(2, 6), "foobar()"))).toBe("bar");
    expect(typedSince(earlier, ask(pos(2, 3), "foo()"))).toBe("");
  });

  it.each([
    ["the caret moved left", ask(pos(2, 2), "foo()")],
    ["the caret is on another line", ask(pos(3, 6), "foobar()")],
    ["a character changed elsewhere on the line", ask(pos(2, 6), "fxobar()")],
    ["text was typed and also removed", ask(pos(2, 5), "foob")],
  ])("returns nothing when %s", (_name, now) => {
    expect(typedSince(earlier, now)).toBeUndefined();
  });
});

describe("trimTyped", () => {
  const caret = pos(5, 4);
  const prediction = shown(
    [
      insertion(caret, "return x;"),
      { range: { start: pos(5, 12), end: pos(5, 14) }, newText: "Z" },
      insertion(pos(9, 0), "other"),
    ],
    pos(5, 13),
  );

  it("drops the typed head of the first edit and shifts what follows on that line", () => {
    expect(trimTyped(prediction, caret, "ret")).toEqual({
      id: "p",
      edits: [
        insertion(pos(5, 7), "urn x;"),
        { range: { start: pos(5, 15), end: pos(5, 17) }, newText: "Z" },
        insertion(pos(9, 0), "other"),
      ],
      newCursor: pos(5, 13),
    });
  });

  it("returns the prediction itself when nothing was typed", () => {
    expect(trimTyped(prediction, caret, "")).toBe(prediction);
  });

  it("keeps the later edits when the first one is typed in full", () => {
    expect(trimTyped(prediction, caret, "return x;")?.edits).toEqual([
      { range: { start: pos(5, 21), end: pos(5, 23) }, newText: "Z" },
      insertion(pos(9, 0), "other"),
    ]);
  });

  it("returns nothing when typing consumed the only edit", () => {
    expect(trimTyped(shown([insertion(caret, "return x;")]), caret, "return x;")).toBeUndefined();
  });

  it.each([
    ["the typed text is not a prefix", "rex"],
    ["the typed text has a line break", "r\n"],
  ])("returns nothing when %s", (_name, typed) => {
    expect(trimTyped(prediction, caret, typed)).toBeUndefined();
  });

  it("returns nothing when the first edit is not an insertion at the caret", () => {
    expect(trimTyped(prediction, pos(5, 3), "r")).toBeUndefined();
    const replacement = shown([{ range: { start: caret, end: pos(5, 6) }, newText: "return" }]);
    expect(trimTyped(replacement, caret, "r")).toBeUndefined();
  });
});

describe("PredictionSession", () => {
  describe("a first prediction", () => {
    it("asks the server once and returns its edits", async () => {
      const { session, calls } = harness();
      const editor = new AbortController();
      const edits = [insertion(pos(5, 4), "abc")];

      const answer = session.predict(ask(pos(5, 4), "let "), editor.signal);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toEqual({ document, caret: pos(5, 4), history: [] });
      calls[0]!.resolve(okOutcome(result("p1", edits, pos(5, 7))));

      await expect(answer).resolves.toEqual({ id: "p1", edits, newCursor: pos(5, 7) });
      expect(calls).toHaveLength(1);
    });

    it("returns nothing when the editor gave up before the answer", async () => {
      const { session, calls } = harness();
      const editor = new AbortController();

      const answer = session.predict(ask(pos(5, 4), "let "), editor.signal);
      editor.abort();
      calls[0]!.resolve(okOutcome(result("p1", [insertion(pos(5, 4), "abc")], pos(5, 7))));

      await expect(answer).resolves.toBeUndefined();
    });

    it("returns nothing when the model saw nothing to do", async () => {
      const { session, calls } = harness();
      const answer = session.predict(ask(pos(5, 4), "let "), new AbortController().signal);
      calls[0]!.resolve(okOutcome(result("p1", [], pos(5, 4))));
      await expect(answer).resolves.toBeUndefined();
    });
  });

  describe("typing through a shown prediction", () => {
    async function showAbc(h: ReturnType<typeof harness>, text = "abc") {
      const first = new AbortController();
      const answer = h.session.predict(ask(pos(5, 4), "let "), first.signal);
      h.calls[0]!.resolve(
        okOutcome(result("p1", [insertion(pos(5, 4), text)], pos(5, 4 + text.length))),
      );
      await answer;
      // The editor aborts the signal of a pause once the user types.
      first.abort();
    }

    it("answers from what is left of the guess, with no request", async () => {
      const h = harness();
      await showAbc(h);
      // The editor reports each key it applies; the session only reuses a guess they all match.
      h.session.noteEdit(typing(pos(5, 4), "ab"));

      const answer = await h.session.predict(
        ask(pos(5, 6), "let ab"),
        new AbortController().signal,
      );

      expect(answer).toEqual({
        id: "p1",
        edits: [insertion(pos(5, 6), "c")],
        newCursor: pos(5, 7),
      });
      expect(h.calls).toHaveLength(1);
    });

    // Each answer from type-through becomes the guess on screen, so the limits are measured
    // from the last one shown: every case below starts from a fresh session.
    it("answers at 24 typed characters", async () => {
      const h = harness();
      await showAbc(h, "x".repeat(40));
      h.session.noteEdit(typing(pos(5, 4), "x".repeat(TYPE_THROUGH_MAX_CHARS)));
      const answer = await h.session.predict(
        ask(pos(5, 4 + TYPE_THROUGH_MAX_CHARS), `let ${"x".repeat(TYPE_THROUGH_MAX_CHARS)}`),
        new AbortController().signal,
      );
      expect(answer?.edits).toEqual([
        insertion(pos(5, 4 + TYPE_THROUGH_MAX_CHARS), "x".repeat(16)),
      ]);
      expect(h.calls).toHaveLength(1);
    });

    it("asks again once more than 24 characters were typed", async () => {
      const h = harness();
      await showAbc(h, "x".repeat(40));
      void h.session.predict(
        ask(
          pos(5, 4 + TYPE_THROUGH_MAX_CHARS + 1),
          `let ${"x".repeat(TYPE_THROUGH_MAX_CHARS + 1)}`,
        ),
        new AbortController().signal,
      );
      expect(h.calls).toHaveLength(2);
    });

    it("answers at 2.5 seconds and asks again after", async () => {
      const typedAb = ask(pos(5, 6), "let ab");

      const atLimit = harness();
      await showAbc(atLimit);
      atLimit.session.noteEdit(typing(pos(5, 4), "ab"));
      atLimit.advance(TYPE_THROUGH_MAX_MS);
      await atLimit.session.predict(typedAb, new AbortController().signal);
      expect(atLimit.calls).toHaveLength(1);

      const past = harness();
      await showAbc(past);
      past.session.noteEdit(typing(pos(5, 4), "ab"));
      past.advance(TYPE_THROUGH_MAX_MS + 1);
      void past.session.predict(typedAb, new AbortController().signal);
      expect(past.calls).toHaveLength(2);
    });

    it("asks again when the typed text leaves the guess", async () => {
      const h = harness();
      await showAbc(h);
      void h.session.predict(ask(pos(5, 6), "let ax"), new AbortController().signal);
      expect(h.calls).toHaveLength(2);
    });
  });

  describe("joining a request the editor gave up on", () => {
    const start = pos(3, 0);
    const request = () => ask(start, "");

    /** The editor's own order: abort the signal, tell the session, then report the edit. */
    function giveUp(h: ReturnType<typeof harness>) {
      const editor = new AbortController();
      const first = h.session.predict(request(), editor.signal);
      editor.abort();
      h.session.orphan();
      return first;
    }

    it("joins the request when the next key matched, and returns the trimmed answer", async () => {
      const h = harness();
      const first = giveUp(h);
      h.session.noteEdit(typing(start, "a"));
      h.advance(0);
      expect(h.calls[0]!.signal.aborted).toBe(false);

      const joined = h.session.predict(ask(pos(3, 1), "a"), new AbortController().signal);
      expect(h.calls).toHaveLength(1);
      h.calls[0]!.resolve(okOutcome(result("p1", [insertion(start, "abc")], pos(3, 3))));

      await expect(joined).resolves.toEqual({
        id: "p1",
        edits: [insertion(pos(3, 1), "bc")],
        newCursor: pos(3, 3),
      });
      await expect(first).resolves.toBeUndefined();
      expect(h.calls).toHaveLength(1);
    });

    it("joins across several keys, each at the caret where the last one left it", async () => {
      const h = harness();
      void giveUp(h);
      h.session.noteEdit(typing(pos(3, 0), "a"));
      h.session.noteEdit(typing(pos(3, 1), "b"));
      h.advance(0);

      const joined = h.session.predict(ask(pos(3, 2), "ab"), new AbortController().signal);
      h.calls[0]!.resolve(okOutcome(result("p1", [insertion(start, "abc")], pos(3, 3))));

      await expect(joined).resolves.toMatchObject({ edits: [insertion(pos(3, 2), "c")] });
      expect(h.calls).toHaveLength(1);
    });

    it.each([
      ["another position", typing(pos(3, 4), "a")],
      ["a line break", typing(start, "\n")],
      ["a deletion", { changes: [{ range: { start, end: pos(3, 1) }, text: "" }] }],
      [
        "two changes at once",
        {
          changes: [
            { range: { start, end: start }, text: "a" },
            { range: { start: pos(4, 0), end: pos(4, 0) }, text: "b" },
          ],
        },
      ],
    ])("ends the request at once on an edit at %s", (_name, edit) => {
      const h = harness();
      void giveUp(h);
      h.session.noteEdit(edit);
      expect(h.calls[0]!.signal.aborted).toBe(true);
    });

    it("ends the request at once when the typing goes past 24 characters", () => {
      const h = harness();
      void giveUp(h);
      h.session.noteEdit(typing(start, "x".repeat(TYPE_THROUGH_MAX_CHARS)));
      expect(h.calls[0]!.signal.aborted).toBe(false);
      h.session.noteEdit(typing(pos(3, TYPE_THROUGH_MAX_CHARS), "y"));
      expect(h.calls[0]!.signal.aborted).toBe(true);
    });

    it("ends the request at once when the key comes after 2.5 seconds", () => {
      const h = harness();
      void giveUp(h);
      h.advance(TYPE_THROUGH_MAX_MS + 1);
      h.session.noteEdit(typing(start, "a"));
      expect(h.calls[0]!.signal.aborted).toBe(true);
    });

    it("starts a new request when the text typed is not what the edit reported", async () => {
      const h = harness();
      void giveUp(h);
      h.session.noteEdit(typing(start, "a"));
      h.advance(0);

      void h.session.predict(ask(pos(3, 1), "b"), new AbortController().signal);

      expect(h.calls[0]!.signal.aborted).toBe(true);
      expect(h.calls).toHaveLength(2);
    });

    it("ends an orphan that no edit followed when the 0 ms timer fires", () => {
      const h = harness();
      void giveUp(h);
      expect(h.calls[0]!.signal.aborted).toBe(false);
      h.advance(0);
      expect(h.calls[0]!.signal.aborted).toBe(true);
    });

    it("leaves a request the editor still waits on alone when an edit comes", () => {
      const h = harness();
      void h.session.predict(request(), new AbortController().signal);
      h.session.noteEdit(typing(start, "a"));
      // keeps it only so the next pause can join: the same key aborts nothing it did not match
      expect(h.calls[0]!.signal.aborted).toBe(false);
    });
  });

  describe("a pause somewhere else", () => {
    it("ends the running request and starts a new one", async () => {
      const h = harness();
      const first = h.session.predict(ask(pos(1, 0), "a"), new AbortController().signal);

      void h.session.predict(ask(pos(7, 2), "b"), new AbortController().signal);

      expect(h.calls[0]!.signal.aborted).toBe(true);
      expect(h.calls).toHaveLength(2);
      expect(h.calls[1]!.input.caret).toEqual(pos(7, 2));
      await expect(first).resolves.toBeUndefined();
    });

    it("never has more than two requests in flight", async () => {
      const h = harness();
      const open = () => new AbortController().signal;

      const first = h.session.predict(ask(pos(1, 0), "a"), open());
      h.calls[0]!.resolve(okOutcome(result("p1", [insertion(pos(1, 0), "x")], pos(1, 1))));
      await first;
      h.advance(CHAIN_AFTER_MS);
      expect(h.calls).toHaveLength(2);

      // The chained one is awaited at its caret; a pause elsewhere meanwhile starts a regular one.
      void h.session.predict(ask(pos(1, 1), "x", "r2"), open());
      void h.session.predict(ask(pos(8, 0), "c"), open());
      expect(h.calls).toHaveLength(3);
      for (const line of [9, 10, 11]) {
        void h.session.predict(ask(pos(line, 0), "c"), open());
      }

      expect(h.calls).toHaveLength(6);
      expect(h.peakInFlight()).toBeLessThanOrEqual(2);
    });
  });

  describe("a chained prediction", () => {
    const open = () => new AbortController().signal;
    const first = result("p1", [insertion(pos(5, 4), "abc")], pos(5, 7), "r1");
    const second = result("p2", [insertion(pos(5, 7), "def")], pos(5, 10), "r2");

    async function showFirst(h: ReturnType<typeof harness>, signal: AbortSignal) {
      const answer = h.session.predict(ask(pos(5, 4), "let ", "r1"), signal);
      h.calls[0]!.resolve(okOutcome(first));
      await answer;
    }

    it("goes out 300 ms after a guess is shown, assuming it was taken", async () => {
      const h = harness();
      await showFirst(h, open());

      h.advance(CHAIN_AFTER_MS - 1);
      expect(h.calls).toHaveLength(1);
      h.advance(1);

      expect(h.calls).toHaveLength(2);
      expect(h.calls[1]!.input).toMatchObject({ assume: "p1", caret: pos(5, 7) });
    });

    it("does not go out when the editor gave up on the guess first", async () => {
      const h = harness();
      const editor = new AbortController();
      await showFirst(h, editor.signal);

      h.advance(CHAIN_AFTER_MS - 1);
      editor.abort();
      h.advance(1000);

      expect(h.calls).toHaveLength(1);
    });

    it("answers a pause at its caret, for its own text, with no request", async () => {
      const h = harness();
      await showFirst(h, open());
      h.advance(CHAIN_AFTER_MS);
      h.calls[1]!.resolve(okOutcome(second));

      const answer = await h.session.predict(ask(pos(5, 7), "let abc", "r2"), open());

      expect(answer).toEqual({ id: "p2", edits: second.edits, newCursor: pos(5, 10) });
      expect(h.calls).toHaveLength(2);
    });

    it("waits for a chained request still running instead of asking again", async () => {
      const h = harness();
      await showFirst(h, open());
      h.advance(CHAIN_AFTER_MS);

      const answer = h.session.predict(ask(pos(5, 7), "let abc", "r2"), open());
      expect(h.calls).toHaveLength(2);
      h.calls[1]!.resolve(okOutcome(second));

      await expect(answer).resolves.toMatchObject({ id: "p2" });
      expect(h.calls).toHaveLength(2);
    });

    it("chains again from the guess it answered with", async () => {
      const h = harness();
      await showFirst(h, open());
      h.advance(CHAIN_AFTER_MS);
      h.calls[1]!.resolve(okOutcome(second));
      await h.session.predict(ask(pos(5, 7), "let abc", "r2"), open());

      h.advance(CHAIN_AFTER_MS);

      expect(h.calls).toHaveLength(3);
      expect(h.calls[2]!.input).toMatchObject({ assume: "p2", caret: pos(5, 10) });
    });

    it("answers nothing, with no request, when the chained guess has no edits", async () => {
      const h = harness();
      await showFirst(h, open());
      h.advance(CHAIN_AFTER_MS);
      h.calls[1]!.resolve(okOutcome(result("p2", [], pos(5, 7), "r2")));

      await expect(
        h.session.predict(ask(pos(5, 7), "let abc", "r2"), open()),
      ).resolves.toBeUndefined();
      expect(h.calls).toHaveLength(2);
    });

    it("asks again at its caret when the text is not the one it was for", async () => {
      const h = harness();
      await showFirst(h, open());
      h.advance(CHAIN_AFTER_MS);
      h.calls[1]!.resolve(okOutcome(second));

      const answer = h.session.predict(ask(pos(5, 7), "let abX", "other"), open());
      // It reads the chained answer first, so its own request goes out a few microtasks later.
      await h.callsReached(3);

      expect(h.calls).toHaveLength(3);
      expect(h.calls[2]!.input).not.toHaveProperty("assume");
      h.calls[2]!.resolve(okOutcome(result("p3", [insertion(pos(5, 7), "!")], pos(5, 8), "other")));
      await expect(answer).resolves.toMatchObject({ id: "p3" });
    });

    it("ends when a pause comes anywhere else", async () => {
      const h = harness();
      await showFirst(h, open());
      h.advance(CHAIN_AFTER_MS);

      void h.session.predict(ask(pos(12, 0), "other"), open());

      expect(h.calls[1]!.signal.aborted).toBe(true);
      expect(h.calls).toHaveLength(3);
      expect(h.calls[2]!.input.caret).toEqual(pos(12, 0));
    });

    it("ends after 10 seconds unused", async () => {
      const h = harness();
      await showFirst(h, open());
      h.advance(CHAIN_AFTER_MS);

      h.advance(9_999);
      expect(h.calls[1]!.signal.aborted).toBe(false);
      h.advance(1);
      expect(h.calls[1]!.signal.aborted).toBe(true);
    });
  });

  describe("failures", () => {
    it.each(["unreachable", "key_refused", "rate_limited", "model_gone", "no_model_api"] as const)(
      "reports %s as a broken model API, and a later answer as working again",
      async (reason) => {
        const h = harness();
        const failed = h.session.predict(ask(pos(0, 0), ""), new AbortController().signal);
        h.calls[0]!.resolve({ _tag: "failed", reason });
        await expect(failed).resolves.toBeUndefined();
        expect(h.broken).toEqual([{ reason }]);

        const works = h.session.predict(ask(pos(0, 0), ""), new AbortController().signal);
        h.calls[1]!.resolve(okOutcome(result("p1", [insertion(pos(0, 0), "x")], pos(0, 1))));
        await works;
        expect(h.broken).toEqual([{ reason }, null]);
      },
    );

    it.each(["busy", "stale_document", "off", "failed"] as const)(
      "does not report %s as a broken model API",
      async (reason) => {
        const h = harness();
        const answer = h.session.predict(ask(pos(0, 0), ""), new AbortController().signal);
        h.calls[0]!.resolve({ _tag: "failed", reason });
        await answer;
        expect(h.broken).toEqual([]);
      },
    );

    it("reports nothing for an interrupted request", async () => {
      const h = harness();
      const answer = h.session.predict(ask(pos(0, 0), ""), new AbortController().signal);
      h.calls[0]!.resolve({ _tag: "interrupted" });
      await answer;
      expect(h.broken).toEqual([]);
    });

    it("makes no request before the retry time, and one at it", async () => {
      const h = harness();
      const failed = h.session.predict(ask(pos(0, 0), ""), new AbortController().signal);
      h.calls[0]!.resolve({ _tag: "failed", reason: "rate_limited", retryAt: 5_000 });
      await failed;

      h.advance(4_999);
      await expect(
        h.session.predict(ask(pos(0, 0), ""), new AbortController().signal),
      ).resolves.toBeUndefined();
      expect(h.calls).toHaveLength(1);

      h.advance(1);
      void h.session.predict(ask(pos(0, 0), ""), new AbortController().signal);
      expect(h.calls).toHaveLength(2);
    });
  });

  describe("dispose", () => {
    it("ends a regular request still running", async () => {
      const h = harness();
      const answer = h.session.predict(ask(pos(0, 0), ""), new AbortController().signal);

      h.session.dispose();

      expect(h.calls[0]!.signal.aborted).toBe(true);
      await expect(answer).resolves.toBeUndefined();
    });

    it("ends a chained request still running", async () => {
      const h = harness();
      const answer = h.session.predict(ask(pos(5, 4), "let "), new AbortController().signal);
      h.calls[0]!.resolve(okOutcome(result("p1", [insertion(pos(5, 4), "abc")], pos(5, 7))));
      await answer;
      h.advance(CHAIN_AFTER_MS);
      expect(h.calls[1]!.signal.aborted).toBe(false);

      h.session.dispose();

      expect(h.calls[1]!.signal.aborted).toBe(true);
    });

    it("sends no chained request after it, and leaves no timer behind", async () => {
      const h = harness();
      const answer = h.session.predict(ask(pos(5, 4), "let "), new AbortController().signal);
      h.calls[0]!.resolve(okOutcome(result("p1", [insertion(pos(5, 4), "abc")], pos(5, 7))));
      await answer;

      h.session.dispose();
      h.advance(CHAIN_AFTER_MS * 10);

      expect(h.calls).toHaveLength(1);
      expect(h.pendingTimers()).toBe(0);
    });

    it("answers nothing for a request that finishes after it", async () => {
      const h = harness();
      const answer = h.session.predict(ask(pos(0, 0), ""), new AbortController().signal);
      h.session.dispose();
      h.calls[0]!.resolve(okOutcome(result("p1", [insertion(pos(0, 0), "x")], pos(0, 1))));
      await expect(answer).resolves.toBeUndefined();
    });
  });
});

describe("PredictionSession after review", () => {
  it("asks again at once after Try now, though the old backoff has not run out", async () => {
    const h = harness();
    const first = h.session.predict(ask(pos(0, 3), "abc"), new AbortController().signal);
    await h.callsReached(1);
    h.calls[0]!.resolve({ _tag: "failed", reason: "unreachable", retryAt: 40_000 });
    expect(await first).toBeUndefined();
    h.session.retryNow();
    const second = h.session.predict(ask(pos(0, 3), "abc"), new AbortController().signal);
    await h.callsReached(2);
    h.calls[1]!.resolve(okOutcome(result("2", [insertion(pos(0, 3), "d")], pos(0, 4))));
    expect((await second)?.edits).toEqual([insertion(pos(0, 3), "d")]);
  });

  it("never reuses a guess after an edit elsewhere, even back at the same caret", async () => {
    const h = harness();
    const at = pos(0, 3);
    const first = h.session.predict(ask(at, "abc", "r1"), new AbortController().signal);
    await h.callsReached(1);
    h.calls[0]!.resolve(okOutcome(result("1", [insertion(pos(4, 0), "x")], at)));
    expect(await first).toBeDefined();
    // The user changes line 4, then comes back: the old guess would overwrite that change.
    h.session.noteEdit(typing(pos(4, 0), "y"));
    void h.session.predict(ask(at, "abc", "r2"), new AbortController().signal);
    await h.callsReached(2);
    expect(h.calls).toHaveLength(2);
  });

  it("does not reuse a guess for different text when nothing was typed", async () => {
    const h = harness();
    const at = pos(0, 3);
    const first = h.session.predict(ask(at, "abc", "r1"), new AbortController().signal);
    await h.callsReached(1);
    h.calls[0]!.resolve(okOutcome(result("1", [insertion(at, "d")], pos(0, 4))));
    await first;
    void h.session.predict(ask(at, "abc", "r2"), new AbortController().signal);
    await h.callsReached(2);
    expect(h.calls).toHaveLength(2);
  });

  it("shows a guess held under the completion list at the next pause, list or no list", async () => {
    const h = harness({ holdWhile: () => true });
    const at = pos(0, 3);
    const held = h.session.predict(ask(at, "abc"), new AbortController().signal);
    await h.callsReached(1);
    h.calls[0]!.resolve(okOutcome(result("1", [insertion(at, "def")], pos(0, 6))));
    expect(await held).toBeUndefined();
    expect(h.session.predictedIdentifiers()).toEqual([]);
    h.session.noteEdit(typing(at, "d"));
    const next = await h.session.predict(ask(pos(0, 4), "abcd"), new AbortController().signal);
    expect(next?.edits).toEqual([insertion(pos(0, 4), "ef")]);
    expect(h.calls).toHaveLength(1);
  });

  it("asks afresh when the joined request guessed something other than was typed", async () => {
    const h = harness();
    const at = pos(0, 3);
    const signal = new AbortController();
    void h.session.predict(ask(at, "abc"), signal.signal);
    await h.callsReached(1);
    signal.abort();
    h.session.orphan();
    h.session.noteEdit(typing(at, "f"));
    h.advance(0);
    const second = h.session.predict(ask(pos(0, 4), "abcf"), new AbortController().signal);
    h.calls[0]!.resolve(okOutcome(result("1", [insertion(at, "bar(")], pos(0, 7))));
    await h.callsReached(2);
    expect(h.calls[1]!.input.caret).toEqual(pos(0, 4));
    h.calls[1]!.resolve(okOutcome(result("2", [insertion(pos(0, 4), "oo")], pos(0, 6))));
    expect((await second)?.edits).toEqual([insertion(pos(0, 4), "oo")]);
  });

  it("sends nothing once disposed", async () => {
    const h = harness();
    h.session.dispose();
    expect(
      await h.session.predict(ask(pos(0, 3), "abc"), new AbortController().signal),
    ).toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });
});
