import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../test/render";

import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { loadComposerTspTyping } from "~/composer-tsp-typing";
import { isMacPlatform } from "~/lib/utils";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

function Composer({
  onCommandKeyDown,
}: {
  onCommandKeyDown: NonNullable<ComposerPromptEditorProps["onCommandKeyDown"]>;
}) {
  const [prompt, setPrompt] = useState({ value: "", cursor: 0 });
  return (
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
      onCommandKeyDown={onCommandKeyDown}
    />
  );
}

async function focusEnd(editor: Editor) {
  // ProseMirror rewrites the DOM caret 20ms after focus; run that before the first key.
  using _timers = fakeTimers();
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  vi.runOnlyPendingTimers();
}

it("types TSP with its own rules in a ```tsp block and still sends on Mod+Enter", async () => {
  // As the chat view: Mod+Enter sends, every other key is the editor's.
  const onCommandKeyDown = vi.fn<NonNullable<ComposerPromptEditorProps["onCommandKeyDown"]>>(
    (key, event) => key === "Enter" && (event.metaKey || event.ctrlKey),
  );
  await using screen = await render(<Composer onCommandKeyDown={onCommandKeyDown} />);
  const editor = screen.container.querySelector<HTMLElement & { editor: Editor }>(
    ".tiptap",
  )!.editor;
  const code = () => serializeEditorDoc(editor.state.doc).value;
  await focusEnd(editor);

  await userEvent.keyboard("```tsp{Enter}");
  await vi.waitFor(() => expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock"));
  await loadComposerTspTyping();

  // `(` and `{` close themselves, `)` types over its closer, Enter splits the braces and indents.
  await userEvent.keyboard("flow f() {{{Enter}x");
  expect(code()).toBe("```tsp\nflow f() {\n    x\n}\n```");

  // Backspace in an empty auto-closed pair takes both halves.
  await userEvent.keyboard("[[");
  expect(code()).toBe("```tsp\nflow f() {\n    x[]\n}\n```");
  await userEvent.keyboard("{Backspace}");
  expect(code()).toBe("```tsp\nflow f() {\n    x\n}\n```");

  // Shift+Enter stays the plain newline that keeps the indent, even between braces.
  await userEvent.keyboard("{{{Shift>}{Enter}{/Shift}");
  expect(code()).toBe("```tsp\nflow f() {\n    x{\n    }\n}\n```");

  const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  await userEvent.keyboard(`{${mod}>}{Enter}{/${mod}}`);
  expect(onCommandKeyDown).toHaveLastReturnedWith(true);
  expect(code()).toBe("```tsp\nflow f() {\n    x{\n    }\n}\n```");
});
