import {
  type CodeBufferSync,
  type CodeDocument,
  type CodeIntelCompletionInput,
  type CodeIntelScopesInput,
  type CodeIntelSyncBufferInput,
  type CodeServerStatus,
  WS_METHODS,
} from "@t3tools/contracts";
import type { Editor } from "@tiptap/core";
import * as Effect from "effect/Effect";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { FakeEnvironmentConnection } from "../../test/FakeEnvironmentConnection";
import { answerRpc, ENVIRONMENT_ID, installFakeEnvironment } from "../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../test/render";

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

const applySync = (text: string, sync: CodeBufferSync) => {
  if (sync._tag === "open") return sync.text;
  return sync.changes.reduce((current, change) => {
    const offset = (position: { readonly line: number; readonly character: number }) =>
      current.split("\n").slice(0, position.line).join("\n").length +
      (position.line > 0 ? 1 : 0) +
      position.character;
    return (
      current.slice(0, offset(change.range.start)) +
      change.text +
      current.slice(offset(change.range.end))
    );
  }, text);
};

/** A tsp server that places every named path in `shop.payments` and knows one record there. */
function tspServer() {
  const server = {
    /** The server's copy of the block, as the syncs it was sent leave it. */
    text: "",
    documents: [] as Array<CodeDocument>,
  };
  const stack = new DisposableStack();
  const answer = <Input,>(method: string, reply: (input: Input) => unknown) =>
    stack.use(
      answerRpc(method, (input: never) => {
        const { document } = input as { readonly document?: CodeDocument };
        if (document !== undefined) server.documents.push(document);
        return Effect.sync(() => reply(input));
      }),
    );
  const revisionOf = (document: CodeDocument) => document.buffer ?? "";
  answer(WS_METHODS.codeIntelStatus, () => ({ enabled: true, servers: [TSP_SERVER] }));
  answer(WS_METHODS.codeIntelSyncBuffer, (input: CodeIntelSyncBufferInput) => {
    server.text = applySync(server.text, input.sync);
    return { revision: input.revision };
  });
  answer(WS_METHODS.codeIntelScopes, (input: CodeIntelScopesInput) => ({
    anchors: input.paths.map((path) => ({
      path,
      exists: true,
      namespace: "shop.payments",
      line: 3,
    })),
    sections: [],
    revision: revisionOf(input.document),
  }));
  // The word after `let hold: ` starts at character 10 of the block's second line.
  answer(WS_METHODS.codeIntelCompletion, ({ document, position }: CodeIntelCompletionInput) => ({
    listId: "1",
    items: [
      {
        label: "Hold",
        kind: "struct",
        detail: "record Hold(id: int)",
        edit: {
          range: { start: { line: position.line, character: 10 }, end: position },
          text: "Hold",
        },
      },
    ],
    isIncomplete: false,
    revision: revisionOf(document),
  }));
  answer(WS_METHODS.codeIntelCompletionItem, () => ({ documentation: null }));
  answer(WS_METHODS.codeIntelDiagnostics, ({ document }: { readonly document: CodeDocument }) => ({
    diagnostics: [
      {
        range: { start: { line: 1, character: 4 }, end: { line: 1, character: 8 } },
        severity: "error",
        message: "unused hold",
        source: "tsp",
      },
    ],
    truncated: false,
    revision: revisionOf(document),
  }));
  return { server, [Symbol.dispose]: () => stack.dispose() };
}

import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { loadComposerTspTyping } from "~/composer-tsp-typing";
import { ComposerContextActionsContext } from "./composerContextActions";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

const ACTIONS = {
  environmentId: ENVIRONMENT_ID,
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
  using _environment = installFakeEnvironment([]);
  using tsp = tspServer();
  await using screen = await render(
    <FakeEnvironmentConnection>
      <Composer onCommandKeyDown={onCommandKeyDown} />
    </FakeEnvironmentConnection>,
  );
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
  // A pause here gets an answer about the comment alone. The next one names the same line and
  // characters for the longer text, and has to move the mark.
  await userEvent.keyboard("// shop/payments/pay.tsp");
  await vi.waitFor(() => {
    expect(editor.view.dom.querySelector(".decoration-wavy")).not.toBeNull();
    expect(editor.view.dom.querySelector("[data-tsp-scope-chip]")?.textContent).toBe(
      "pay.tsp:3 · end of file",
    );
  });
  await userEvent.keyboard("{Enter}let hold: Ho");

  // The comment's place reaches the server as TSP's marker on the same line; the user's text keeps
  // their words.
  await vi.waitFor(() =>
    expect(tsp.server.text).toBe(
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
  expect(tsp.server.documents.length).toBeGreaterThan(0);
  expect(tsp.server.documents.every((document) => document.scratch === true)).toBe(true);
});
