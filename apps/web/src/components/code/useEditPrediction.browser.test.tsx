/* oxlint-disable t3code/no-wall-clock-in-tests -- the latency cases measure time between a key and the ghost; the rest compare a fake model's call times with the debounce */
import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import {
  Editor,
  type EditorFactory,
  type EditorOptions,
  type EditPredictRequest,
} from "@pierre/diffs/edit";
import { EditProvider, File } from "@pierre/diffs/react";
import {
  type PredictionAsk,
  PredictionSession,
  type PredictOutcome,
} from "@t3tools/client-runtime/state/edit-prediction";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const DEBOUNCE_MS = 120;
/** One frame at 60 Hz: the user's bar for a guess that needs no model. */
const FRAME_MS = 16;

type EditPredictionOption = NonNullable<
  EditorOptions<"file", undefined, undefined>["editPrediction"]
>;
type Provider = EditPredictionOption["provider"];
type Answer = Awaited<ReturnType<Provider["predict"]>>;
interface Position {
  readonly line: number;
  readonly character: number;
}

const at = (line: number, character: number): Position => ({ line, character });
const insertion = (position: Position, newText: string) => ({
  range: { start: position, end: position },
  newText,
});

/** The caret as the request's excerpt places it (LF files only). */
function caretIn(request: EditPredictRequest): Position {
  const before = request.excerptText.slice(0, request.cursorOffsetInExcerpt);
  return at(
    request.excerptStartLine + (before.match(/\n/g)?.length ?? 0),
    request.cursorOffsetInExcerpt - (before.lastIndexOf("\n") + 1),
  );
}

interface ModelCall {
  readonly caret: Position;
  readonly at: number;
}

/** A fake model: the Nth ask gets the Nth answer, and every ask after the script gets nothing. */
function scriptedModel(answers: ReadonlyArray<(caret: Position) => Answer>) {
  const calls: Array<ModelCall> = [];
  const provider: Provider = {
    predict: async (request) => {
      const caret = caretIn(request);
      calls.push({ caret, at: performance.now() });
      return answers[calls.length - 1]?.(caret) ?? { edits: [], newCursor: caret };
    },
  };
  return { provider, calls };
}

async function mount(contents: string, provider: Provider, session?: PredictionSession) {
  await using stack = new AsyncDisposableStack();
  let editor: Editor<"file" | "file-diff", undefined, undefined> | undefined;
  const createEditor: EditorFactory<undefined, undefined> = (...args) =>
    (editor = new Editor(...args));
  await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
  const screen = stack.use(
    await render(
      <EditProvider createEditor={createEditor}>
        <File
          file={{ name: "app.ts", contents }}
          edit
          onEditChange={({ changes }) => session?.noteEdit({ changes })}
          editorOptions={{
            editPrediction: {
              provider,
              debounceMs: DEBOUNCE_MS,
              jumps: true,
              jumpLabel: (line) => `line ${line}`,
            },
          }}
        />
      </EditProvider>,
    ),
  );
  const shadow = screen.container.querySelector("diffs-container")!.shadowRoot!;
  const content = shadow.querySelector<HTMLElement>("[data-content]")!;
  expect(content).toBeTruthy();
  const owned = stack.move();
  const view = editor!;
  return {
    editor: view,
    shadow,
    /** Moves the caret, as a click does: the pause before the first guess starts here. */
    placeCaret: (position: Position) =>
      view.setSelections([{ start: position, end: position, direction: "none" }]),
    caret: () => view.getViewState()?.selections?.[0]?.start as Position,
    type: (text: string) => {
      for (const character of text) {
        content.dispatchEvent(
          new InputEvent("beforeinput", {
            inputType: "insertText",
            data: character,
            bubbles: true,
            composed: true,
            cancelable: true,
          }),
        );
      }
    },
    press: (key: string) =>
      content.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, composed: true, cancelable: true }),
      ),
    ghost: () => shadow.querySelector<HTMLElement>("[data-edit-prediction]"),
    /** The ghost's own words, without the rest of the line it carries after them. */
    ghostText: () => {
      const line = shadow.querySelector("[data-edit-prediction] [data-edit-prediction-line]");
      if (line === null) return null;
      return Array.from(line.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent)
        .join("")
        .replaceAll("​", "");
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}
type Mounted = Awaited<ReturnType<typeof mount>>;

/** When the DOM first satisfies `ready` after `act`, as a `performance.now()` stamp. */
function stampWhen(mounted: Mounted, act: () => void, ready: () => boolean): Promise<number> {
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (!ready()) return;
      observer.disconnect();
      resolve(performance.now());
    });
    observer.observe(mounted.shadow, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    act();
    if (ready()) {
      observer.disconnect();
      resolve(performance.now());
    }
  });
}

/**
 * The fastest of up to five tries. A busy machine stretches one try past a frame (a fixed CPU loop
 * in this page ran 5 to 36 ms beside other suites); a delay in the code is in every try.
 */
async function fastest(measure: () => Promise<number>): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let tries = 0; tries < 5 && best > FRAME_MS; tries += 1) {
    best = Math.min(best, await measure());
  }
  return best;
}

/** The real session in front of a fake server, as the editor's provider uses it. */
function sessionModel(
  getText: () => string,
  server: (
    input: { readonly assume?: string | undefined; readonly caret: Position },
    n: number,
  ) => PredictOutcome,
) {
  const serverCalls: Array<{ readonly assume?: string | undefined; readonly caret: Position }> = [];
  const providerCalls: Array<ModelCall> = [];
  const session = new PredictionSession({
    predict: async (input) => {
      serverCalls.push({ assume: input.assume, caret: input.caret });
      return server({ assume: input.assume, caret: input.caret }, serverCalls.length);
    },
    // A fixed clock: the session's own limits never run out in these cases.
    now: () => 0,
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    onBroken: () => {},
  });
  const provider: Provider = {
    predict: async (request, context) => {
      const caret = caretIn(request);
      providerCalls.push({ caret, at: performance.now() });
      const text = getText();
      const ask: PredictionAsk = {
        document: { cwd: "/repo", path: "app.ts" },
        caret,
        lineText: text.split("\n")[caret.line] ?? "",
        revision: text,
        history: [],
      };
      context.signal.addEventListener("abort", () => session.orphan(), { once: true });
      const shown = await session.predict(ask, context.signal);
      return shown ?? { edits: [], newCursor: caret };
    },
  };
  return {
    provider,
    session,
    serverCalls,
    providerCalls,
  };
}

const ok = (
  id: string,
  edits: ReadonlyArray<ReturnType<typeof insertion>>,
  newCursor: Position,
  revision: string,
): PredictOutcome => ({
  _tag: "ok",
  result: { id, edits, newCursor, revision, timing: { contextMs: 0, totalMs: 0 } },
});

describe("tab completion in the file editor", () => {
  it("shows the ghost text once the user pauses after typing", async () => {
    const model = scriptedModel([
      () => ({ edits: [insertion(at(0, 13), " 1;")], newCursor: at(0, 16) }),
    ]);
    await using editor = await mount("const total\n", model.provider);
    editor.placeCaret(at(0, 11));

    editor.type(" =");
    expect(editor.ghost()).toBeNull();
    await vi.waitFor(() => expect(editor.ghostText()).toBe(" 1;"));

    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]!.caret).toEqual(at(0, 13));
    expect(editor.editor.getText()).toBe("const total =\n");
  });

  it("writes the ghost text on Tab, asks nothing until the text is in, then asks at once for the next", async () => {
    const model = scriptedModel([
      () => ({ edits: [insertion(at(0, 9), " = 1;")], newCursor: at(0, 14) }),
    ]);
    await using editor = await mount("let tota\n", model.provider);
    editor.placeCaret(at(0, 8));
    editor.type("l");
    await vi.waitFor(() => expect(editor.ghostText()).toBe(" = 1;"));
    expect(model.calls).toHaveLength(1);

    const pressedAt = performance.now();
    editor.press("Tab");

    expect(editor.editor.getText()).toBe("let total = 1;\n");
    expect(editor.caret()).toEqual(at(0, 14));
    expect(editor.ghost()).toBeNull();
    expect(model.calls).toHaveLength(1);

    await vi.waitFor(() => expect(model.calls).toHaveLength(2));
    expect(model.calls[1]!.caret).toEqual(at(0, 14));
    expect(model.calls[1]!.at - pressedAt).toBeLessThan(DEBOUNCE_MS);
  });

  it("removes the ghost on Esc and leaves the text as it was", async () => {
    const model = scriptedModel([
      () => ({ edits: [insertion(at(0, 9), " = 1;")], newCursor: at(0, 14) }),
    ]);
    await using editor = await mount("let total\n", model.provider);
    editor.placeCaret(at(0, 9));
    await vi.waitFor(() => expect(editor.ghostText()).toBe(" = 1;"));

    editor.press("Escape");

    expect(editor.ghost()).toBeNull();
    expect(editor.editor.getText()).toBe("let total\n");
    expect(editor.caret()).toEqual(at(0, 9));
    expect(model.calls).toHaveLength(1);
  });

  it("keeps the ghost while the user types what it says, without asking the model", async () => {
    const model = scriptedModel([
      () => ({ edits: [insertion(at(1, 2), "return x;")], newCursor: at(1, 11) }),
    ]);
    await using editor = await mount("function f() {\n  \n}\n", model.provider);
    editor.placeCaret(at(1, 2));
    await vi.waitFor(() => expect(editor.ghostText()).toBe("return x;"));

    editor.type("r");
    expect(editor.ghostText()).toBe("eturn x;");
    editor.type("e");
    expect(editor.ghostText()).toBe("turn x;");
    expect(model.calls).toHaveLength(1);
    expect(editor.editor.getText()).toBe("function f() {\n  re\n}\n");

    editor.type("z");
    expect(editor.ghost()).toBeNull();
    // Another pause follows the stray key; let it end before the editor goes.
    await vi.waitFor(() => expect(model.calls).toHaveLength(2));
  });

  it("shows a jump chip when the only edit is far from the caret, and Tab goes there before it writes", async () => {
    const text = "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\n";
    const model = scriptedModel([
      () => ({ edits: [insertion(at(5, 11), " // two")], newCursor: at(5, 18) }),
    ]);
    await using editor = await mount(text, model.provider);
    editor.placeCaret(at(1, 11));
    const chip = await vi.waitFor(() => {
      const found = editor.shadow.querySelector<HTMLElement>("[data-edit-prediction-jump]");
      expect(found).toBeTruthy();
      return found!;
    });

    expect(chip.textContent).toContain("Tab");
    expect(chip.textContent).toContain("line 6");
    const chipBox = chip.getBoundingClientRect();
    const caretBox = editor.shadow.querySelector("[data-caret]")!.getBoundingClientRect();
    expect(chipBox.top).toBeLessThan(caretBox.bottom);
    expect(chipBox.bottom).toBeGreaterThan(caretBox.top);

    editor.press("Tab");
    expect(editor.caret()).toEqual(at(5, 11));
    expect(editor.editor.getText()).toBe(text);
    expect(editor.shadow.querySelector("[data-edit-prediction-jump]")).toBeNull();
    expect(editor.ghostText()).toBe(" // two");

    editor.press("Tab");
    expect(editor.editor.getText()).toBe(text.replace("return 2;", "return 2; // two"));
    expect(editor.caret()).toEqual(at(5, 18));
    expect(model.calls[0]!.caret).toEqual(at(1, 11));
  });

  it("underlines the words a replacement overwrites, shows the new ones after them, and Tab swaps them", async () => {
    const model = scriptedModel([
      () => ({
        edits: [{ range: { start: at(0, 6), end: at(0, 12) }, newText: "total" }],
        newCursor: at(0, 11),
      }),
    ]);
    await using editor = await mount("const amount = 5;\n", model.provider);
    editor.placeCaret(at(0, 17));
    await vi.waitFor(() => expect(editor.ghostText()).toBe("total"));

    const replaced = editor.shadow.querySelector<HTMLElement>(
      "[data-edit-prediction-replaced-range]",
    );
    expect(replaced).toBeTruthy();
    expect(replaced!.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(editor.shadow.querySelector("[data-edit-prediction-deletion-range]")).toBeNull();

    editor.press("Tab");
    expect(editor.editor.getText()).toBe("const total = 5;\n");
    expect(editor.caret()).toEqual(at(0, 11));
  });

  it("strikes through the words an edit only removes, with no ghost, and Tab removes them", async () => {
    const model = scriptedModel([
      () => ({
        edits: [{ range: { start: at(2, 0), end: at(3, 0) }, newText: "" }],
        newCursor: at(2, 4),
      }),
    ]);
    await using editor = await mount("enum Kind {\n  A,\n  B,\n  C,\n}\n", model.provider);
    editor.placeCaret(at(2, 4));
    await vi.waitFor(() =>
      expect(editor.shadow.querySelector("[data-edit-prediction-deletion-range]")).toBeTruthy(),
    );

    expect(editor.shadow.querySelector("[data-edit-prediction-replaced-range]")).toBeNull();
    expect(editor.ghost()).toBeNull();

    editor.press("Tab");
    expect(editor.editor.getText()).toBe("enum Kind {\n  A,\n  C,\n}\n");
    expect(editor.caret()).toEqual(at(2, 4));
  });

  describe("latency of a guess that needs no model", () => {
    it("shows the rest of the ghost within a frame of a key that types it through", async () => {
      const best = await fastest(async () => {
        const model = scriptedModel([
          () => ({ edits: [insertion(at(1, 2), "return x;")], newCursor: at(1, 11) }),
        ]);
        await using editor = await mount("function f() {\n  \n}\n", model.provider);
        editor.placeCaret(at(1, 2));
        await vi.waitFor(() => expect(editor.ghostText()).toBe("return x;"));

        const startedAt = performance.now();
        const shownAt = await stampWhen(
          editor,
          () => editor.type("r"),
          () => editor.ghostText() === "eturn x;",
        );

        const took = shownAt - startedAt;
        console.info(
          `[tab-completion latency] editor type-through, key to ghost: ${took.toFixed(2)} ms`,
        );
        expect(model.calls).toHaveLength(1);
        return took;
      });
      expect(best).toBeLessThanOrEqual(FRAME_MS);
    });

    it("shows the guess after Tab within a frame when the chained request is already in", async () => {
      const best = await fastest(async () => {
        let text = () => "";
        const server = sessionModel(
          () => text(),
          (input, n) =>
            n === 1
              ? ok("p1", [insertion(at(0, 9), " = 1;")], at(0, 14), "let total\n")
              : ok("p2", [insertion(at(0, 14), " // done")], at(0, 22), "let total = 1;\n"),
        );
        await using editor = await mount("let tota\n", server.provider, server.session);
        text = () => editor.editor.getText();
        editor.placeCaret(at(0, 8));
        editor.type("l");
        await vi.waitFor(() => expect(editor.ghostText()).toBe(" = 1;"));

        // The chained ask goes out as soon as the guess shows, so it is in before the user presses Tab.
        await vi.waitFor(() => expect(server.serverCalls).toHaveLength(2));
        expect(server.serverCalls[1]).toEqual({ assume: "p1", caret: at(0, 14) });

        const startedAt = performance.now();
        const shownAt = await stampWhen(
          editor,
          () => editor.press("Tab"),
          () => editor.ghostText() === " // done",
        );

        const took = shownAt - startedAt;
        console.info(`[tab-completion latency] chained, Tab to next ghost: ${took.toFixed(2)} ms`);
        expect(editor.editor.getText()).toBe("let total = 1;\n");
        expect(server.serverCalls).toHaveLength(2);
        expect(server.providerCalls).toHaveLength(2);
        return took;
      });
      expect(best).toBeLessThanOrEqual(FRAME_MS);
    });

    it("answers the pause after a key the editor could not type through from the session, within a frame", async () => {
      const best = await fastest(async () => {
        let text = () => "";
        const server = sessionModel(
          () => text(),
          () => ok("p1", [insertion(at(1, 2), "return x;")], at(1, 11), "function f() {\n  \n}\n"),
        );
        await using editor = await mount(
          "function f() {\n  \n}\n",
          server.provider,
          server.session,
        );
        text = () => editor.editor.getText();
        editor.placeCaret(at(1, 2));
        await vi.waitFor(() => expect(editor.ghostText()).toBe("return x;"));

        // The editor stops typing through 2.5 s after a guess appears; the session counts from its own clock.
        const realNow = Date.now.bind(Date);
        using _late = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 2_600);
        const startedAt = performance.now();
        const shownAt = await stampWhen(
          editor,
          () => editor.type("r"),
          () => editor.ghostText() === "eturn x;",
        );

        const fromKey = shownAt - startedAt;
        const afterPause = shownAt - server.providerCalls[1]!.at;
        console.info(
          `[tab-completion latency] session type-through, key to ghost: ${fromKey.toFixed(2)} ms (the ${DEBOUNCE_MS} ms pause, then ${afterPause.toFixed(2)} ms)`,
        );
        // The session also prefetches the next edit. Typing through must not ask again for this one.
        expect(server.serverCalls.filter((call) => call.assume === undefined)).toHaveLength(1);
        expect(server.providerCalls).toHaveLength(2);
        return afterPause;
      });
      expect(best).toBeLessThanOrEqual(FRAME_MS);
    });
  });
});
