import type { CodeServerStatus, EnvironmentId } from "@t3tools/contracts";
import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../test/render";

const REFUNDS = { path: "src/shop/refunds.tsp", namespace: "shop.refunds" };
const RETURNS = { path: "src/shop/returns.tsp", namespace: "shop.returns" };

const mocks = vi.hoisted(() => ({
  /** The server's copy of the block, as the syncs it was sent leave it. */
  server: "",
  asks: [] as Array<Record<string, any>>,
  /** The scripted model: its answer waits until the test gives it. */
  answer: null as ((value: unknown) => void) | null,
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
      resolveScope: { name: "resolveScope" },
      status: () => status,
    } as never,
  };
});

/** Tab completion on in Labs: the toggle that lets a comment's words go to the model. */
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

/**
 * A tsp server whose evidence ties the code under the comment between refunds and returns, until a
 * marker places it, and a model that answers when the test says so.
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
      case "scopes": {
        const marked = mocks.server.startsWith("/* src/shop/refunds.tsp:");
        const lineCount = mocks.server.split("\n").length;
        return {
          _tag: "Success",
          value: {
            anchors: input.paths.map((path: string) => ({
              path,
              exists: true,
              namespace: "shop",
              line: 14,
            })),
            sections: [
              {
                range: {
                  start: { line: marked ? 0 : 1, character: 0 },
                  end: { line: lineCount - 1, character: 18 },
                },
                source: marked ? "marker" : "none",
                placement: marked ? REFUNDS : { namespace: "shop" },
                candidates: marked ? [] : [REFUNDS, RETURNS],
              },
            ],
            revision,
          },
        };
      }
      case "resolveScope":
        mocks.asks.push(input);
        return new Promise((resolve) => {
          mocks.answer = resolve;
        });
      case "completion":
        return {
          _tag: "Success",
          value: { listId: "1", items: [], isIncomplete: false, revision },
        };
      case "diagnostics":
        return { _tag: "Success", value: { diagnostics: [], truncated: false, revision } };
      case "prepare":
        return { _tag: "Success", value: { blocks: [] } };
      case "predict":
        return {
          _tag: "Success",
          value: {
            id: "p",
            edits: [],
            newCursor: input.caret,
            revision,
            timing: { contextMs: 0, totalMs: 1 },
          },
        };
      default:
        return { _tag: "Success", value: { signatures: [], activeSignature: 0, revision } };
    }
  }) as never,
}));

import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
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

function Composer() {
  const [prompt, setPrompt] = useState({ value: "", cursor: 0 });
  return (
    <ComposerContextActionsContext value={ACTIONS}>
      <div style={{ height: "70vh" }} />
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        value={prompt.value}
        cursor={prompt.cursor}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(value, cursor) => setPrompt({ value, cursor })}
        onPaste={() => {}}
        onCommandKeyDown={() => false}
      />
    </ComposerContextActionsContext>
  );
}

it("places a free-form scope comment by the model: a dashed chip, then the place it chose", async () => {
  await using screen = await render(<Composer />);
  const editor = screen.container.querySelector<HTMLElement & { editor: Editor }>(
    ".tiptap",
  )!.editor;
  const code = () => serializeEditorDoc(editor.state.doc).value;
  const chip = () => editor.view.dom.querySelector<HTMLElement>("[data-tsp-scope-chip]");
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
  await userEvent.keyboard("/* where refunds are handled */{Enter}let r = refund(1);");

  // The model is asked with the comment's words and the server's tied places, and the chip waits
  // empty and dashed; nothing is written for the server meanwhile.
  await vi.waitFor(() => expect(mocks.asks).toHaveLength(1));
  expect(mocks.asks[0]).toEqual({
    cwd: "/repo",
    comment: "where refunds are handled",
    candidates: [REFUNDS, RETURNS],
  });
  await vi.waitFor(() => expect(chip()?.className).toContain("border-dashed"));
  expect(chip()?.textContent).toBe("");
  expect(mocks.server.split("\n")[0]).toBe("/* where refunds are handled */");

  // Typing on while it runs asks nothing again.
  await userEvent.keyboard(" ");
  await act(async () => {
    mocks.answer?.({ _tag: "Success", value: { chosen: REFUNDS } });
  });

  // The chip names the place it chose and that there were two; the server's copy is checked there,
  // the user's text keeps their words.
  await vi.waitFor(() => expect(chip()?.textContent).toBe("refunds.tsp:14 · end of file1 of 2"));
  expect(chip()?.className).not.toContain("border-dashed");
  await vi.waitFor(() =>
    expect(mocks.server.split("\n")[0]).toBe(
      "/* src/shop/refunds.tsp: namespace shop.refunds; where refunds are handled */",
    ),
  );
  expect(code()).toBe("```tsp\n/* where refunds are handled */\nlet r = refund(1); \n```");
  expect(mocks.asks).toHaveLength(1);
});
