import type { CodeServerStatus, EnvironmentId } from "@t3tools/contracts";
import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  /** The server's copy of the block, as the syncs it was sent leave it. */
  server: "",
  asked: [] as Array<{ command: string; input: Record<string, any> }>,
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

/** A tsp server that places every named path in `shop.payments` and knows one record there. */
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: (async (_registry: unknown, command: { name: string }, request: never) => {
    const input = (request as { input: Record<string, any> }).input;
    mocks.asked.push({ command: command.name, input });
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
      case "completion": {
        // The word after `let hold: ` starts at character 10 of the block's second line.
        const { line } = input.position;
        return {
          _tag: "Success",
          value: {
            listId: "1",
            items: [
              {
                label: "Hold",
                kind: "struct",
                detail: "record Hold(id: int)",
                edit: {
                  range: { start: { line, character: 10 }, end: input.position },
                  text: "Hold",
                },
              },
            ],
            isIncomplete: false,
            revision,
          },
        };
      }
      case "completionItem":
        return { _tag: "Success", value: { documentation: null } };
      case "diagnostics":
        return {
          _tag: "Success",
          value: {
            diagnostics: [
              {
                range: { start: { line: 1, character: 4 }, end: { line: 1, character: 8 } },
                severity: "error",
                message: "unused hold",
                source: "tsp",
              },
            ],
            truncated: false,
            revision,
          },
        };
      default:
        return { _tag: "Success", value: { signatures: [], activeSignature: 0, revision } };
    }
  }) as never,
}));

import { serializeEditorDoc } from "~/composer-rich-text-doc";
import { loadComposerTspTyping } from "~/composer-tsp-typing";
import { ComposerContextActionsContext } from "./composerContextActions";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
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

function Composer(props: {
  onCommandKeyDown: NonNullable<ComposerPromptEditorProps["onCommandKeyDown"]>;
}) {
  const [prompt, setPrompt] = useState({ value: "", cursor: 0 });
  return (
    <ComposerContextActionsContext value={ACTIONS}>
      {/* The chat composer sits at the window's foot. */}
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
        onCommandKeyDown={props.onCommandKeyDown}
      />
    </ComposerContextActionsContext>
  );
}

it("completes and checks a ```tsp block at the place its path comment names", async () => {
  const onCommandKeyDown = vi.fn<NonNullable<ComposerPromptEditorProps["onCommandKeyDown"]>>(
    () => false,
  );
  await using screen = await render(<Composer onCommandKeyDown={onCommandKeyDown} />);
  const editor = screen.container.querySelector<HTMLElement & { editor: Editor }>(
    ".tiptap",
  )!.editor;
  const code = () => serializeEditorDoc(editor.state.doc).value;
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
  await userEvent.keyboard("// shop/payments/pay.tsp{Enter}let hold: Ho");

  // The comment's place reaches the server as TSP's marker on the same line; the user's text keeps
  // their words.
  await vi.waitFor(() =>
    expect(mocks.server).toBe(
      "/* shop/payments/pay.tsp: namespace shop.payments; shop/payments/pay.tsp */\nlet hold: Ho",
    ),
  );
  expect(code()).toBe("```tsp\n// shop/payments/pay.tsp\nlet hold: Ho\n```");
  // The chip sits after the comment, solid while the caret is in its section.
  const chip = await vi.waitFor(() => {
    const element = editor.view.dom.querySelector("[data-tsp-scope-chip]");
    expect(element?.textContent).toBe("pay.tsp:3 · end of file");
    return element!;
  });
  expect(chip.className).toContain("bg-foreground");

  // The list opens from what the place offers, above the caret's line.
  const list = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>("[data-code-completion]");
    expect(element?.textContent).toContain("Hold");
    return element!;
  });
  const caretTop = editor.view.coordsAtPos(editor.state.selection.head).top;
  expect(list.getBoundingClientRect().bottom).toBeLessThanOrEqual(caretTop + 1);

  // Enter inserts the row and never sends.
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(code()).toBe("```tsp\n// shop/payments/pay.tsp\nlet hold: Hold\n```"),
  );
  expect(onCommandKeyDown).not.toHaveBeenCalledWith("Enter", expect.anything(), expect.anything());

  // The server's problem is drawn on the word in the block.
  const mark = await vi.waitFor(() => {
    const element = editor.view.dom.querySelector(".decoration-wavy");
    expect(element?.textContent).toBe("hold");
    return element!;
  });
  expect(mark.className).toContain("decoration-destructive");
  // Every request named the block as a scratch document, never a file.
  expect(
    mocks.asked
      .filter((call) => call.input.document !== undefined)
      .every((call) => call.input.document.scratch === true),
  ).toBe(true);
});
