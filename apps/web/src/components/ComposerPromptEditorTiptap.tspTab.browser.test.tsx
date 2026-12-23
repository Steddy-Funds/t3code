import type { CodeServerStatus, EnvironmentId } from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../test/render";

const LOWERED_AFTER_TAB =
  "/* shop/payments/pay.tsp: namespace shop.payments; shop/payments/pay.tsp */\nlet total = price + fee;";

const mocks = vi.hoisted(() => ({
  /** The server's copy of the block, as the syncs it was sent leave it. */
  server: "",
  /** Every prediction asked, in order: where the caret was and whether it chained. */
  predictions: [] as Array<{ caret: { line: number; character: number }; assume?: string }>,
}));

const TSP_SERVER: CodeServerStatus = {
  languageId: "tsp",
  name: "tsp",
  state: "ready",
  libraryRoots: [],
  features: {
    completion: { triggerCharacters: ["."] },
    signatureHelp: null,
    diagnostics: true,
    semanticTokens: false,
    onTypeFormatting: null,
  },
};

vi.mock(import("./code/useCodeIntelFile"), () => ({
  useCodeIntelFile: (() => ({
    supported: true,
    servers: [TSP_SERVER],
    turnedOff: false,
    server: TSP_SERVER,
    libraryRoot: null,
    libraryCode: false,
    refreshStatus: () => {},
  })) as never,
}));

vi.mock(import("~/state/codeIntel"), () => ({
  codeIntelEnvironment: {
    syncBuffer: { name: "syncBuffer" },
    scopes: { name: "scopes" },
    completion: { name: "completion" },
    completionItem: { name: "completionItem" },
    signatureHelp: { name: "signatureHelp" },
    diagnostics: { name: "diagnostics" },
    hover: () => ({ name: "hover" }),
    scopePeek: () => null,
  } as never,
}));

vi.mock(import("~/state/editPrediction"), async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const status = Atom.make(AsyncResult.initial());
  return {
    editPredictionEnvironment: {
      predict: { name: "predict", permissionAtom: () => allowed },
      prepare: { name: "prepare" },
      status: () => status,
    } as never,
  };
});

vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const settings = Atom.make({
    tabCompletion: {
      enabled: true,
      generatorId: "",
      model: "gpt-6.3-astra",
      include: ["**/*.tsp"],
      raceWith: "",
    },
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: (() => settings) as never,
    },
  };
});

const insertion = (line: number, character: number, newText: string) => ({
  range: { start: { line, character }, end: { line, character } },
  newText,
});
const timing = { contextMs: 0, totalMs: 1 };

/**
 * A tsp server that places every named path in `shop.payments`, offers no completions, and a
 * scripted model: the first pause guesses the rest of the line, and the chained ask after it
 * guesses the next line.
 */
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: (async (_registry: unknown, command: { name: string }, request: never) => {
    const input = (request as { input: Record<string, any> }).input;
    const revision = input.document?.buffer;
    switch (command.name) {
      case "syncBuffer":
        if (input.sync._tag === "open") mocks.server = input.sync.text;
        else {
          for (const change of input.sync.changes) {
            const offset = (position: { line: number; character: number }) =>
              mocks.server.split("\n").slice(0, position.line).join("\n").length +
              (position.line > 0 ? 1 : 0) +
              position.character;
            mocks.server =
              mocks.server.slice(0, offset(change.range.start)) +
              change.text +
              mocks.server.slice(offset(change.range.end));
          }
        }
        return { _tag: "Success", value: { revision: input.revision } };
      case "scopes":
        return {
          _tag: "Success",
          value: {
            anchors: input.paths.map((path: string) => ({
              path,
              exists: true,
              namespace: "shop.payments",
              line: 3,
            })),
            sections: [],
            revision,
          },
        };
      case "completion":
        return {
          _tag: "Success",
          value: { listId: "1", items: [], isIncomplete: false, revision },
        };
      case "diagnostics":
        return { _tag: "Success", value: { diagnostics: [], truncated: false, revision } };
      case "prepare":
        return { _tag: "Success", value: { blocks: [] } };
      case "predict": {
        mocks.predictions.push({ caret: input.caret, assume: input.assume });
        if (input.assume === undefined) {
          return {
            _tag: "Success",
            value: {
              id: "p1",
              edits: [insertion(1, 12, "price + fee;")],
              newCursor: { line: 1, character: 24 },
              revision,
              timing,
            },
          };
        }
        return {
          _tag: "Success",
          value: {
            id: "p2",
            edits: [insertion(1, 24, "\nlet paid = true;")],
            newCursor: { line: 2, character: 16 },
            revision: fileContentRevision(LOWERED_AFTER_TAB),
            timing,
          },
        };
      }
      default:
        return { _tag: "Success", value: { signatures: [], activeSignature: 0, revision } };
    }
  }) as never,
}));

import { draftHistoryByKey } from "@t3tools/client-runtime/composer-editor/draft-history-cache";
import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { composerTspGhostOf } from "~/composer-tsp-ghost";
import { loadComposerTspTyping } from "~/composer-tsp-typing";
import { ComposerContextActionsContext } from "./composerContextActions";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

const ACTIONS = {
  environmentId: "env-1" as EnvironmentId,
  cwd: "/repo",
  expandImage: () => {},
  expandVideo: () => {},
  openFile: () => {},
  openMention: () => {},
  openPullRequest: () => {},
};

function Composer({ draftKey = "" }: { draftKey?: string }) {
  const [prompts, setPrompts] = useState<Record<string, { value: string; cursor: number }>>({});
  const prompt = prompts[draftKey] ?? { value: "", cursor: 0 };
  return (
    <ComposerContextActionsContext value={ACTIONS}>
      <div style={{ height: "70vh" }} />
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        draftKey={draftKey}
        value={prompt.value}
        cursor={prompt.cursor}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(value, cursor) =>
          setPrompts((current) => ({ ...current, [draftKey]: { value, cursor } }))
        }
        onPaste={() => {}}
        onCommandKeyDown={() => false}
      />
    </ComposerContextActionsContext>
  );
}

it("shows a guess as ghost text in a ```tsp block, types through it, and Tab, Tab writes it", async () => {
  await using screen = await render(<Composer />);
  const editor = screen.container.querySelector<HTMLElement & { editor: Editor }>(
    ".tiptap",
  )!.editor;
  const code = () => serializeEditorDoc(editor.state.doc).value;
  const ghost = () =>
    Array.from(editor.view.dom.querySelectorAll("[data-tsp-ghost='insert']"))
      .map((element) => element.textContent)
      .join("");
  const asked = () => mocks.predictions.filter((call) => call.assume === undefined).length;
  {
    // ProseMirror rewrites the DOM caret 20ms after focus; run that before the first key.
    using _timers = fakeTimers();
    await act(async () => {
      editor.commands.focus("end");
    });
    vi.runOnlyPendingTimers();
  }

  await userEvent.keyboard("```tsp{Enter}");
  await vi.waitFor(() => expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock"));
  await loadComposerTspTyping();
  await userEvent.keyboard("// shop/payments/pay.tsp{Enter}");
  // The comment's place is resolved first: a new lowered text is a new question to the model.
  await vi.waitFor(() => expect(mocks.server).toContain("namespace shop.payments"));
  await userEvent.keyboard("let total = ");

  // A pause asks the model; its guess shows after the caret and is not in the text.
  await vi.waitFor(() => expect(ghost()).toBe("price + fee;"));
  expect(mocks.predictions.findLast((call) => call.assume === undefined)?.caret).toEqual({
    line: 1,
    character: 12,
  });
  const before = asked();
  expect(code()).toBe("```tsp\n// shop/payments/pay.tsp\nlet total = \n```");

  // Typing what the guess says keeps it, shorter, with no new question to the model.
  await userEvent.keyboard("pr");
  await vi.waitFor(() => expect(ghost()).toBe("ice + fee;"));
  expect(asked()).toBe(before);

  // Tab writes the rest as one step, and the guess after it was already asked for.
  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() =>
    expect(code()).toBe("```tsp\n// shop/payments/pay.tsp\nlet total = price + fee;\n```"),
  );
  await vi.waitFor(() => expect(ghost()).toBe("\nlet paid = true;"));
  expect(asked()).toBe(before);
  expect(mocks.predictions.filter((call) => call.assume === "p1")).toHaveLength(1);

  // The next Tab takes the chained guess.
  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() =>
    expect(code()).toBe(
      "```tsp\n// shop/payments/pay.tsp\nlet total = price + fee;\nlet paid = true;\n```",
    ),
  );
  // The server held the lowered text the whole time; the user's comment kept their words.
  await vi.waitFor(() => expect(mocks.server).toBe(`${LOWERED_AFTER_TAB}\nlet paid = true;`));
});

it("keeps a draft without the ghost it was left with", async () => {
  await using screen = await render(<Composer draftKey="thread-a" />);
  const editor = () =>
    screen.container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
  {
    using _timers = fakeTimers();
    await act(async () => {
      editor().commands.focus("end");
    });
    vi.runOnlyPendingTimers();
  }
  await userEvent.keyboard("```tsp{Enter}");
  await loadComposerTspTyping();
  await userEvent.keyboard("// shop/payments/pay.tsp{Enter}");
  await userEvent.keyboard("let total = ");
  await vi.waitFor(() => expect(composerTspGhostOf(editor().state)).not.toBeNull());

  await screen.rerender(<Composer draftKey="thread-b" />);

  // Read from the cache: a live session clears a restored ghost too, but only after a flash.
  const kept = draftHistoryByKey.get("thread-a")!.editorState!;
  expect(serializeEditorDoc(kept.doc).value).toContain("let total = ");
  expect(composerTspGhostOf(kept)).toBeNull();
});
