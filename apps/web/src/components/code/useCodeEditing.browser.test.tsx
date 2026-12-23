import {
  type CodeCompletionItem,
  type CodeIntelCompletionResult,
  type CodeIntelSignatureHelpResult,
  type CodeServerFeatures,
  type CodeServerState,
  type CodeServerStatus,
  EnvironmentId,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

// Each command waits until the test settles it, so answers can land in any order.
const mocks = vi.hoisted(() => ({
  calls: [] as Array<{
    command: string;
    input: Record<string, unknown>;
    resolved: boolean;
    settle: (result: unknown) => void;
  }>,
  scopes: [] as Array<Record<string, (event: KeyboardEvent) => boolean>>,
  keysSeenByEditor: [] as string[],
  /** Which file's editor the viewer hands out: a new key is another editor instance. */
  editorKey: "a",
  applyEdits: vi.fn<(edits: unknown) => void>(),
  setSelections: vi.fn<(selections: unknown) => void>(),
}));

function setup() {
  mocks.calls.length = 0;
  mocks.scopes.length = 0;
  mocks.keysSeenByEditor.length = 0;
  mocks.editorKey = "a";
  mocks.applyEdits.mockReset();
  mocks.setSelections.mockReset();
}

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, command: { name: string }, request: never) =>
    new Promise((resolve) => {
      const call = {
        command: command.name,
        input: (request as { input: Record<string, unknown> }).input,
        resolved: false,
        settle: (result: unknown) => {
          call.resolved = true;
          resolve(result);
        },
      };
      mocks.calls.push(call);
    })) as never,
}));
vi.mock(import("~/state/codeIntel"), () => ({
  codeIntelEnvironment: {
    completion: { name: "completion" },
    completionItem: { name: "completionItem" },
    signatureHelp: { name: "signatureHelp" },
    onTypeFormatting: { name: "onTypeFormatting" },
    format: { name: "format" },
  } as never,
}));
vi.mock(import("~/shortcuts/dispatcher"), async (original) => ({
  ...(await original()),
  registerCommands: ((commands: Record<string, (event: KeyboardEvent) => boolean>) => {
    mocks.scopes.push(commands);
    return () => {};
  }) as never,
}));
vi.mock(import("~/keybindings"), async (original) => ({
  ...(await original()),
  provideShortcutCapability: (() => () => {}) as never,
}));

import { type CodeView, useCodeEditing } from "./useCodeEditing";
import type { CodeBuffer } from "./useCodeBuffer";

const environmentId = EnvironmentId.make("env-editing");
const PATH = "invoices.tsp";
const rev = fileContentRevision;

const features = (over: Partial<CodeServerFeatures> = {}): CodeServerFeatures => ({
  completion: { triggerCharacters: ["."] },
  signatureHelp: { triggerCharacters: ["("], retriggerCharacters: [","] },
  diagnostics: false,
  semanticTokens: false,
  onTypeFormatting: null,
  ...over,
});

const tspServer = (
  state: CodeServerState = "ready",
  served: CodeServerFeatures | null = features(),
): CodeServerStatus => ({
  languageId: "tsp",
  name: "tsp",
  state,
  libraryRoots: [],
  ...(served === null ? {} : { features: served }),
});

const item = (label: string, range = word(0, 1), detail?: string): CodeCompletionItem => ({
  label,
  kind: "function",
  ...(detail === undefined ? {} : { detail }),
  edit: { range, text: label },
});

function word(from: number, to: number) {
  return { start: { line: 0, character: from }, end: { line: 0, character: to } };
}

const completionAnswer = (
  text: string,
  items: ReadonlyArray<CodeCompletionItem>,
  isIncomplete = false,
): CodeIntelCompletionResult => ({ listId: "list-1", items, isIncomplete, revision: rev(text) });

const callsOf = (command: string) => mocks.calls.filter((call) => call.command === command);

/** Settles the newest unanswered request of `command`. */
async function answer(command: string, value: unknown) {
  const call = callsOf(command).findLast((candidate) => !candidate.resolved);
  if (call === undefined) throw new Error(`no ${command} request is waiting`);
  await act(async () => call.settle({ _tag: "Success", value }));
}

const noBuffer: CodeBuffer = {
  onEdit: () => {},
  live: () => false,
  document: (text) => ({ cwd: "/repo", path: PATH, ifRevision: rev(text) }),
};

// One line of text in a textarea; its caret is the textarea's. An editor handle is stable per
// `mocks.editorKey`, as a real editor instance is, and reads the textarea as its text.
function Viewer(props: {
  readonly server: CodeServerStatus | null;
  readonly predictionShowing?: () => boolean;
  readonly preferredLabels?: () => ReadonlyArray<string>;
  /** Clips the editor's pane to this width, as a narrow split would. */
  readonly paneWidth?: number;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [hint, setHint] = useState("");
  const handles = useRef(new Map<string, NonNullable<ReturnType<CodeView["editor"]>>>());
  const text = () => field.current?.value ?? "";
  const view: CodeView = {
    surface: () => surface.current,
    editor: () => {
      const known = handles.current.get(mocks.editorKey);
      if (known !== undefined) return known;
      const handle = {
        getViewState: () => ({}),
        focus: () => {},
        getText: text,
        applyEdits: mocks.applyEdits,
        setSelections: mocks.setSelections,
      } as never;
      handles.current.set(mocks.editorKey, handle);
      return handle;
    },
    anchorAt: () => ({ getBoundingClientRect: () => new DOMRect(40, 40, 0, 16) }),
    caret: () => ({ line: 0, character: field.current?.selectionStart ?? 0 }),
    hint: (_position, message) => setHint(message),
  };
  const editing = useCodeEditing({
    environmentId,
    path: PATH,
    active: true,
    intel: {
      supported: true,
      servers: props.server === null ? [] : [props.server],
      turnedOff: false,
      server: props.server,
      libraryRoot: null,
      libraryCode: false,
      refreshStatus: () => {},
    },
    buffer: noBuffer,
    view,
    text,
    ...(props.predictionShowing === undefined
      ? {}
      : { predictionShowing: props.predictionShowing }),
    ...(props.preferredLabels === undefined ? {} : { preferredLabels: props.preferredLabels }),
  });
  const before = useRef("");
  return (
    <div
      ref={surface}
      tabIndex={-1}
      data-testid="pane"
      style={
        props.paneWidth === undefined ? undefined : { width: props.paneWidth, overflow: "hidden" }
      }
    >
      <textarea
        aria-label="Editor"
        ref={field}
        onKeyDown={(event) => {
          mocks.keysSeenByEditor.push(event.key);
          // The editor takes Tab itself (a prediction, an indent): focus never moves away.
          if (event.key === "Tab") event.preventDefault();
        }}
        onInput={(event) => {
          const next = event.currentTarget.value;
          const previous = before.current;
          before.current = next;
          // The one change that turns the old text into the new: what lies between the common ends.
          let from = 0;
          while (from < previous.length && from < next.length && previous[from] === next[from])
            from += 1;
          let kept = 0;
          const room = Math.min(previous.length, next.length) - from;
          while (kept < room && previous.at(-1 - kept) === next.at(-1 - kept)) kept += 1;
          const to = previous.length - kept;
          editing.onEdit({
            text: next,
            changes: [
              { start: from, range: word(from, to), text: next.slice(from, next.length - kept) },
            ],
          });
        }}
      />
      <div role="status">{hint}</div>
      {editing.popups}
    </div>
  );
}

const editor = () => page.getByRole("textbox", { name: "Editor" });

/** The text the editor holds after an edit, whole, with the caret after it unless given: a letter typed, a paste, a deletion. */
async function setText(text: string, caret = text.length) {
  const field = editor().element() as HTMLTextAreaElement;
  await act(async () => {
    field.value = text;
    field.setSelectionRange(caret, caret);
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
}

/** Answers every request of `completionItem` still waiting: accepting a row resolves it first. */
async function answerItems(value: unknown = { documentation: null }) {
  const waiting = callsOf("completionItem").filter((call) => !call.resolved);
  expect(waiting.length).toBeGreaterThan(0);
  await act(async () => waiting.forEach((call) => call.settle({ _tag: "Success", value })));
}

// A wide window: the list then shows its rows' signatures and its doc beside it.
async function mount(
  server: CodeServerStatus | null,
  props: Partial<Parameters<typeof Viewer>[0]> = {},
) {
  setup();
  await page.viewport(1280, 720);
  await vi.waitFor(() => expect(window.innerWidth).toBe(1280));
  const screen = await render(<Viewer server={server} {...props} />);
  (editor().element() as HTMLTextAreaElement).focus();
  return screen;
}

const options = () => page.getByRole("option").elements();
/** A row's label alone: its text also holds the kind icon's name and the signature. */
const labelOf = (row: Element) => row.querySelector(":scope > span")?.textContent;
const labels = () => options().map(labelOf);
const listOpen = () => page.getByRole("listbox", { name: "Completions" }).elements().length > 0;
const signatureText = () => document.querySelector("[data-code-signature]")?.textContent ?? null;

describe("completion list", () => {
  it("asks once for a typed word character and opens the list with its first row selected", async () => {
    await using _screen = await mount(tspServer());

    await setText("c");
    expect(callsOf("completion")).toHaveLength(1);
    expect(callsOf("completion")[0]!.input).toMatchObject({
      document: { path: PATH, ifRevision: rev("c") },
      position: { line: 0, character: 1 },
    });

    await answer(
      "completion",
      completionAnswer("c", [item("console", word(0, 1), "(x: any) => void"), item("check")]),
    );

    await vi.waitFor(() => expect(options()).toHaveLength(2));
    const first = page.getByRole("option").first();
    await expect.element(first).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "false");
    expect(labelOf(first.element() as HTMLElement)).toBe("console");
    expect(first.element().textContent).toContain("(x: any) => void");
    const row = options()[0]!;
    expect(row.querySelector("svg")).not.toBeNull();
    expect(row.querySelector("strong")?.textContent).toBe("c");
    expect(callsOf("completion")).toHaveLength(1);
  });

  it("narrows a complete list for the next letter of the same word without asking again", async () => {
    await using _screen = await mount(tspServer());
    await setText("c");
    await answer(
      "completion",
      completionAnswer("c", [item("console"), item("check"), item("charAt")]),
    );
    await vi.waitFor(() => expect(options()).toHaveLength(3));

    await setText("ch");

    await vi.waitFor(() => expect(options()).toHaveLength(2));
    expect(labels()).toEqual(["check", "charAt"]);
    expect(callsOf("completion")).toHaveLength(1);
  });

  it("moves the selection with ArrowDown and applies the selected item on Enter", async () => {
    await using _screen = await mount(tspServer());
    await setText("c");
    await answer("completion", completionAnswer("c", [item("console"), item("check")]));
    await vi.waitFor(() => expect(options()).toHaveLength(2));

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{Enter}");
    await answerItems();

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([
      { range: word(0, 1), newText: "check" },
    ]);
    expect(mocks.setSelections).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(listOpen()).toBe(false));
    expect(mocks.keysSeenByEditor).toEqual([]);
  });

  it("applies the selected item on Tab too", async () => {
    await using _screen = await mount(tspServer());
    await setText("c");
    await answer("completion", completionAnswer("c", [item("console"), item("check")]));
    await vi.waitFor(() => expect(options()).toHaveLength(2));

    await userEvent.keyboard("{Tab}");
    await answerItems();

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([
      { range: word(0, 1), newText: "console" },
    ]);
    await vi.waitFor(() => expect(listOpen()).toBe(false));
    expect(mocks.keysSeenByEditor).toEqual([]);
  });

  it("closes on Escape without applying anything, keeps the editor focused, and hands the keys back after", async () => {
    await using _screen = await mount(tspServer());
    await setText("c");
    await answer("completion", completionAnswer("c", [item("console")]));
    await vi.waitFor(() => expect(options()).toHaveLength(1));

    await userEvent.keyboard("{Escape}");

    await vi.waitFor(() => expect(listOpen()).toBe(false));
    expect(mocks.applyEdits).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(editor().element());
    expect(mocks.keysSeenByEditor).toEqual([]);

    await userEvent.keyboard("{Enter}");
    expect(mocks.keysSeenByEditor).toEqual(["Enter"]);
  });

  it.each([
    { isIncomplete: true, shown: false },
    { isIncomplete: false, shown: true },
  ])(
    "an answer for older text (isIncomplete $isIncomplete) shows the list: $shown",
    async ({ isIncomplete, shown }) => {
      await using _screen = await mount(tspServer());
      await setText("c");
      // A paste changes the text while the answer is out, and asks nothing new.
      await setText("chx");
      expect(callsOf("completion")).toHaveLength(1);

      await answer("completion", completionAnswer("c", [item("chxFoo")], isIncomplete));

      if (shown) {
        await vi.waitFor(() => expect(options()).toHaveLength(1));
      } else {
        await act(async () => {});
        expect(listOpen()).toBe(false);
        expect(page.getByRole("status").element().textContent).toBe("");
      }
    },
  );

  it.each([
    { name: "a server with no features", server: tspServer("ready", null) },
    {
      name: "a server with no completion",
      server: tspServer("ready", features({ completion: null })),
    },
    { name: "no server", server: null },
  ])("asks nothing and shows no list for $name", async ({ server }) => {
    await using _screen = await mount(server);

    await setText("c");
    await act(async () => {});

    expect(callsOf("completion")).toHaveLength(0);
    expect(listOpen()).toBe(false);
  });
});

describe("which key accepts", () => {
  it("lets Tab through to a showing prediction, leaving the list open, while Enter still accepts", async () => {
    await using _screen = await mount(tspServer(), { predictionShowing: () => true });
    await setText("c");
    await answer("completion", completionAnswer("c", [item("console"), item("check")]));
    await vi.waitFor(() => expect(options()).toHaveLength(2));
    // The editor's own listener runs after the hook's capture listener, so it sees what the hook did.
    const tabsPrevented: boolean[] = [];
    (editor().element() as HTMLTextAreaElement).addEventListener("keydown", (event) => {
      if (event.key === "Tab") tabsPrevented.push(event.defaultPrevented);
    });

    await userEvent.keyboard("{Tab}");

    expect(mocks.applyEdits).not.toHaveBeenCalled();
    expect(listOpen()).toBe(true);
    expect(mocks.keysSeenByEditor).toEqual(["Tab"]);
    expect(tabsPrevented).toEqual([false]);

    await userEvent.keyboard("{Enter}");
    await answerItems();

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([
      { range: word(0, 1), newText: "console" },
    ]);
    await vi.waitFor(() => expect(listOpen()).toBe(false));
    expect(mocks.keysSeenByEditor).toEqual(["Tab"]);
  });

  it("takes Tab again once the prediction is gone", async () => {
    let prediction = true;
    await using _screen = await mount(tspServer(), { predictionShowing: () => prediction });
    await setText("c");
    await answer("completion", completionAnswer("c", [item("console")]));
    await vi.waitFor(() => expect(options()).toHaveLength(1));
    await userEvent.keyboard("{Tab}");
    expect(mocks.applyEdits).not.toHaveBeenCalled();

    prediction = false;
    await userEvent.keyboard("{Tab}");
    await answerItems();

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([
      { range: word(0, 1), newText: "console" },
    ]);
  });
});

describe("accepting a row", () => {
  it("resolves the row first: Enter applies nothing until completionItem answers, then its additional edits with it", async () => {
    await using _screen = await mount(tspServer());
    await setText("c");
    await answer("completion", completionAnswer("c", [item("console")]));
    await vi.waitFor(() => expect(options()).toHaveLength(1));

    await userEvent.keyboard("{Enter}");

    expect(callsOf("completionItem").length).toBeGreaterThan(0);
    expect(mocks.applyEdits).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(listOpen()).toBe(false));
    expect(mocks.applyEdits).not.toHaveBeenCalled();

    const importLine = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      text: "import x;\n",
    };
    await answerItems({ documentation: null, additionalEdits: [importLine] });

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([
      { range: word(0, 1), newText: "console" },
      { range: importLine.range, newText: importLine.text },
    ]);
    // The caret lands after the word, one line lower for the line the import added.
    expect(mocks.setSelections).toHaveBeenCalledExactlyOnceWith([
      { start: { line: 1, character: 7 }, end: { line: 1, character: 7 }, direction: "none" },
    ]);
  });

  it("applies nothing when the text changed while the row was resolving", async () => {
    await using _screen = await mount(tspServer());
    await setText("c");
    await answer("completion", completionAnswer("c", [item("console")]));
    await vi.waitFor(() => expect(options()).toHaveLength(1));
    await userEvent.keyboard("{Enter}");

    await setText("cx");
    await answerItems();

    expect(mocks.applyEdits).not.toHaveBeenCalled();
  });

  it("inserts the row that was clicked, and the editor keeps focus", async () => {
    await using _screen = await mount(tspServer());
    await setText("c");
    await answer("completion", completionAnswer("c", [item("console"), item("check")]));
    await vi.waitFor(() => expect(options()).toHaveLength(2));

    await userEvent.click(page.getByRole("option").nth(1));
    await answerItems();

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([
      { range: word(0, 1), newText: "check" },
    ]);
    expect(document.activeElement).toBe(editor().element());
    await vi.waitFor(() => expect(listOpen()).toBe(false));
  });
});

describe("a word edited after the list was asked for", () => {
  /** `;` follows the caret, as in `g|;`: `g` is typed, the list answered for `g;`, then `re` typed. */
  async function openOnWordBeforeSemicolon() {
    await setText(";", 0);
    await setText("g;", 1);
    await answer(
      "completion",
      completionAnswer("g;", [item("greet", word(0, 1)), item("grow", word(0, 1))]),
    );
    await vi.waitFor(() => expect(options()).toHaveLength(2));
    await setText("gr;", 2);
    await setText("gre;", 3);
    await vi.waitFor(() => expect(labels()).toEqual(["greet"]));
  }

  it("replaces only what is typed up to the caret after a backspace, so the ; survives", async () => {
    await using _screen = await mount(tspServer());
    await openOnWordBeforeSemicolon();

    await setText("gr;", 2);
    await vi.waitFor(() => expect(labels()).toEqual(["greet", "grow"]));
    await userEvent.keyboard("{Enter}");
    await answerItems();

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([
      { range: word(0, 2), newText: "greet" },
    ]);
  });

  it("replaces the word as answered when the text is still the one asked for", async () => {
    await using _screen = await mount(tspServer());
    await setText(";", 0);
    await setText("g;", 1);
    await answer("completion", completionAnswer("g;", [item("greet", word(0, 1))]));
    await vi.waitFor(() => expect(options()).toHaveLength(1));

    await userEvent.keyboard("{Enter}");
    await answerItems();

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([
      { range: word(0, 1), newText: "greet" },
    ]);
  });

  it.each(["ArrowLeft", "ArrowRight", "Home", "End"])(
    "%s closes the list and still reaches the editor",
    async (key) => {
      await using _screen = await mount(tspServer());
      await openOnWordBeforeSemicolon();
      const prevented: boolean[] = [];
      editor()
        .element()
        .addEventListener("keydown", (event) => prevented.push(event.defaultPrevented));
      mocks.keysSeenByEditor.length = 0;

      await userEvent.keyboard(`{${key}}`);

      await vi.waitFor(() => expect(listOpen()).toBe(false));
      expect(mocks.keysSeenByEditor).toEqual([key]);
      expect(prevented).toEqual([false]);
      expect(mocks.applyEdits).not.toHaveBeenCalled();
    },
  );
});

describe("Format Document", () => {
  const formatting = () => tspServer("ready", features({ completion: null, formatting: true }));
  const formatDocument = () => {
    const handler = mocks.scopes.at(-1)?.["code.formatDocument"];
    if (handler === undefined) throw new Error("code.formatDocument is not registered");
    return act(async () => void handler(new KeyboardEvent("keydown", { cancelable: true })));
  };
  const edits = [{ range: word(0, 1), text: "y" }];

  it("applies its answer to the editor and text it was asked for", async () => {
    await using _screen = await mount(formatting());
    await setText("x");

    await formatDocument();
    expect(callsOf("format")[0]!.input).toMatchObject({ document: { ifRevision: rev("x") } });
    await answer("format", { revision: rev("x"), edits });

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([{ range: word(0, 1), newText: "y" }]);
  });

  it("drops its answer once the editor is another file's", async () => {
    await using _screen = await mount(formatting());
    await setText("x");
    await formatDocument();

    mocks.editorKey = "b";
    await answer("format", { revision: rev("x"), edits });
    await act(async () => {});

    expect(mocks.applyEdits).not.toHaveBeenCalled();
  });

  it("drops its answer once the text changed", async () => {
    await using _screen = await mount(formatting());
    await setText("x");
    await formatDocument();

    await setText("xz");
    await answer("format", { revision: rev("x"), edits });
    await act(async () => {});

    expect(mocks.applyEdits).not.toHaveBeenCalled();
  });
});

describe("preferred labels", () => {
  it("rank first when the list is built", async () => {
    await using _screen = await mount(tspServer(), { preferredLabels: () => ["check"] });
    await setText("c");

    await answer(
      "completion",
      completionAnswer("c", [item("console"), item("check"), item("cache")]),
    );

    await vi.waitFor(() => expect(options()).toHaveLength(3));
    expect(labels()).toEqual(["check", "console", "cache"]);
  });

  it("are read when typing narrows the list, and never while arrowing", async () => {
    let preferred: ReadonlyArray<string> = ["check"];
    const reads = vi.fn(() => preferred);
    await using _screen = await mount(tspServer(), { preferredLabels: reads });
    await setText("c");
    await answer(
      "completion",
      completionAnswer("c", [item("console"), item("check"), item("cache")]),
    );
    await vi.waitFor(() => expect(options()).toHaveLength(3));
    const order = () => labels();
    expect(order()).toEqual(["check", "console", "cache"]);
    const readsWhenBuilt = reads.mock.calls.length;

    preferred = ["cache"];
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{ArrowUp}");

    expect(order()).toEqual(["check", "console", "cache"]);
    expect(reads.mock.calls.length).toBe(readsWhenBuilt);
    await expect.element(page.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");

    await setText("ca");

    await vi.waitFor(() => expect(order()).toEqual(["cache"]));
    expect(reads.mock.calls.length).toBeGreaterThan(readsWhenBuilt);
  });
});

describe("window space", () => {
  it("lets the list reach past a narrow pane, inside the window", async () => {
    await using _screen = await mount(tspServer(), { paneWidth: 300 });
    await setText("c");
    await answer(
      "completion",
      completionAnswer("c", [item("console", word(0, 1), "(x: any) => void"), item("check")]),
    );
    await vi.waitFor(() => expect(options()).toHaveLength(2));

    const list = document.querySelector("[data-code-completion]")!;
    const box = list.getBoundingClientRect();
    const pane = page.getByTestId("pane").element().getBoundingClientRect();

    expect(pane.width).toBe(300);
    expect(box.right).toBeGreaterThan(pane.right);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(window.innerWidth);
    expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
    // Its own width, not the pane's.
    expect(
      page.getByRole("listbox", { name: "Completions" }).element().getBoundingClientRect().width,
    ).toBe(360);
  });

  it("puts the doc beside the list when the window has room to the right, else under", async () => {
    await using _screen = await mount(tspServer(), { paneWidth: 300 });
    await setText("c");
    await answer(
      "completion",
      completionAnswer("c", [item("console", word(0, 1), "(x: any) => void")]),
    );
    await vi.waitFor(() => expect(options()).toHaveLength(1));
    // The harness loads no stylesheet, so the product's choice shows in its classes and inline
    // size, not in where the boxes land.
    const layout = () =>
      page.getByRole("listbox", { name: "Completions" }).element().parentElement!;
    const doc = () =>
      document.querySelector<HTMLElement>("[data-code-completion] code")!.parentElement!;

    expect(window.innerWidth).toBe(1280);
    expect(layout().className).toContain("flex-row");
    expect(doc().style.width).toBe("240px");

    await page.viewport(600, 720);
    await setText("co");
    await vi.waitFor(() => expect(layout().className).toContain("flex-col"));
    expect(doc().style.width).toBe("");
    expect(doc().style.maxHeight).toBe("200px");
  });

  it("drops the rows' signatures and takes the window's width only in a window under 420px", async () => {
    await using _screen = await mount(tspServer());
    await page.viewport(380, 720);
    await setText("c");
    await answer(
      "completion",
      completionAnswer("c", [item("console", word(0, 1), "(x: any) => void")]),
    );
    await vi.waitFor(() => expect(options()).toHaveLength(1));

    const row = options()[0]!;
    expect(labelOf(row)).toBe("console");
    expect(row.textContent).not.toContain("(x: any)");
    expect(
      page.getByRole("listbox", { name: "Completions" }).element().getBoundingClientRect().width,
    ).toBe(380 - 16);
    expect(
      document.querySelector("[data-code-completion]")!.getBoundingClientRect().right,
    ).toBeLessThanOrEqual(380);
  });
});

describe("a long list", () => {
  const names = Array.from({ length: 40 }, (_, n) => `fn${String(n).padStart(2, "0")}`);
  const listbox = () => page.getByRole("listbox", { name: "Completions" }).element();
  const selectedRow = () => options().find((row) => row.getAttribute("aria-selected") === "true");
  const inView = (row: Element | undefined) => {
    if (row === undefined) return false;
    const box = row.getBoundingClientRect();
    const list = listbox().getBoundingClientRect();
    return box.top >= list.top - 0.5 && box.bottom <= list.bottom + 0.5;
  };
  const open = async () => {
    const screen = await mount(tspServer());
    await setText("f");
    await answer(
      "completion",
      completionAnswer(
        "f",
        names.map((name) => item(name)),
      ),
    );
    await vi.waitFor(() => expect(options().length).toBeGreaterThan(0));
    return screen;
  };
  const press = (key: string, times: number) => userEvent.keyboard(`{${key}}`.repeat(times));
  const showsSelected = (index: number) =>
    vi.waitFor(() => {
      expect(labelOf(selectedRow()!)).toBe(names[index]);
      expect(inView(selectedRow())).toBe(true);
    });

  it("mounts only the rows around the visible ones, and keeps the room of the rest", async () => {
    await using _screen = await open();

    expect(labels()).toEqual(names.slice(0, 10));
    expect(options()[0]!.getAttribute("aria-posinset")).toBe("1");
    expect(options()[0]!.getAttribute("aria-setsize")).toBe("40");
    expect(listbox().scrollHeight).toBeGreaterThanOrEqual(40 * 22);
    expect(inView(selectedRow())).toBe(true);
  });

  it("keeps the selected row mounted and in view as ArrowDown walks past the visible rows", async () => {
    await using _screen = await open();

    await press("ArrowDown", 7);
    await showsSelected(7);
    await press("ArrowDown", 13);
    await showsSelected(20);

    expect(options().length).toBeLessThanOrEqual(12);
    expect(labels()).not.toContain("fn00");
    expect(
      options()
        .find((row) => labelOf(row) === "fn20")
        ?.getAttribute("aria-posinset"),
    ).toBe("21");
  });

  it("brings the selection back into view when ArrowUp walks to the top", async () => {
    await using _screen = await open();

    await press("ArrowDown", 20);
    await showsSelected(20);
    await press("ArrowUp", 20);
    await showsSelected(0);

    expect(labels().slice(0, 3)).toEqual(names.slice(0, 3));
  });

  it("keeps the selected row in view with PageDown, and stops on the last row", async () => {
    await using _screen = await open();

    await press("PageDown", 2);
    await showsSelected(16);
    await press("PageDown", 10);
    await showsSelected(39);

    expect(labels().at(-1)).toBe("fn39");
    await press("PageUp", 1);
    await showsSelected(31);
  });

  it("mounts the rows scrolled to, and a click on one of them inserts it", async () => {
    await using _screen = await open();

    listbox().scrollTop = 25 * 22;
    await vi.waitFor(() => expect(labels()).toContain("fn25"));

    expect(labels()).not.toContain("fn00");
    expect(options().length).toBeLessThanOrEqual(12);
    const row = options().findIndex((candidate) => labelOf(candidate) === "fn27");
    expect(row).toBeGreaterThanOrEqual(0);
    await page.getByRole("option").nth(row).click();
    await answerItems();

    expect(mocks.applyEdits).toHaveBeenCalledExactlyOnceWith([
      { range: word(0, 1), newText: "fn27" },
    ]);
    expect(mocks.setSelections).toHaveBeenCalledOnce();
  });

  it("keeps a selected row in view when typing narrows a scrolled list, down to fewer rows than a screenful", async () => {
    await using _screen = await open();

    await press("ArrowDown", 20);
    await showsSelected(20);
    await setText("fn");
    await setText("fn0");

    // "fn0" also matches fn10, fn20 and fn30: 13 rows, more than the 8 that show.
    await vi.waitFor(() => expect(options()[0]!.getAttribute("aria-setsize")).toBe("13"));
    await vi.waitFor(() => expect(inView(selectedRow())).toBe(true));
    expect(options().length).toBeLessThanOrEqual(12);

    await setText("fn00");

    await vi.waitFor(() => expect(labels()).toEqual(["fn00"]));
    expect(inView(selectedRow())).toBe(true);
  });
});

describe("asking by key", () => {
  const trigger = () => {
    const handler = mocks.scopes.at(-1)?.["code.triggerCompletion"];
    if (handler === undefined) throw new Error("code.triggerCompletion is not registered");
    return act(async () => void handler(new KeyboardEvent("keydown", { cancelable: true })));
  };

  it("says there are no suggestions when the answer is empty", async () => {
    await using _screen = await mount(tspServer());

    await trigger();
    expect(callsOf("completion")).toHaveLength(1);
    await answer("completion", completionAnswer("", []));

    await expect.element(page.getByRole("status")).toHaveTextContent("No suggestions");
    expect(listOpen()).toBe(false);
  });

  it("says the server is still indexing when it is", async () => {
    await using _screen = await mount(tspServer("indexing"));

    await trigger();
    await answer("completion", completionAnswer("", []));

    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Waiting for tsp to finish indexing…");
  });
});

describe("signature help", () => {
  const help = (text: string): CodeIntelSignatureHelpResult => ({
    signatures: [
      {
        label: "add(left: int, right: int)",
        parameters: [
          { start: 4, end: 13 },
          { start: 15, end: 25 },
        ],
      },
      { label: "add(left: int)", parameters: [{ start: 4, end: 13 }] },
    ],
    activeSignature: 0,
    activeParameter: 0,
    revision: rev(text),
  });

  it("asks on a trigger character and shows the label with the active parameter bold", async () => {
    await using _screen = await mount(tspServer());

    await setText("(");
    expect(callsOf("signatureHelp")).toHaveLength(1);
    expect(callsOf("signatureHelp")[0]!.input).toMatchObject({
      position: { line: 0, character: 1 },
      triggerCharacter: "(",
      isRetrigger: false,
    });
    await answer("signatureHelp", help("("));

    await vi.waitFor(() => expect(signatureText()).not.toBeNull());
    expect(document.querySelector("[data-code-signature] strong")?.textContent).toBe("left: int");
    expect(signatureText()).toContain("add(left: int, right: int)");
    expect(signatureText()).toContain("1 of 2");
  });

  it("closes the list first on Escape, then the box", async () => {
    await using _screen = await mount(tspServer());
    await setText("(");
    await answer("signatureHelp", help("("));
    await vi.waitFor(() => expect(signatureText()).not.toBeNull());

    // A word typed inside the call opens the list, and asks the box again.
    await setText("(a");
    await answer("completion", completionAnswer("(a", [item("abs", word(1, 2))]));
    await answer("signatureHelp", help("(a"));
    await vi.waitFor(() => expect(options()).toHaveLength(1));
    expect(signatureText()).not.toBeNull();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(listOpen()).toBe(false));
    expect(signatureText()).not.toBeNull();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(signatureText()).toBeNull());
    expect(mocks.keysSeenByEditor).toEqual([]);
  });
});
