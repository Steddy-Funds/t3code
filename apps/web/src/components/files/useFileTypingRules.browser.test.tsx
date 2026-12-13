import { getFiletypeFromFileName } from "@pierre/diffs";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import { EditProvider, File } from "@pierre/diffs/react";
import cases from "@t3tools/client-runtime/tsp-typing-cases";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { isMacPlatform } from "~/lib/utils";
import { useFileTypingRules } from "./useFileTypingRules";

type FileEditor = Editor<"file" | "file-diff", undefined, undefined>;

function TypingSurface(props: { name: string; contents: string; createEditor: EditorFactory }) {
  const typing = useFileTypingRules(props.name);
  return (
    <div style={typing.rules?.surfaceStyle}>
      <EditProvider createEditor={props.createEditor}>
        <File
          file={{ name: props.name, contents: props.contents }}
          edit={typing.ready}
          editorOptions={typing.rules?.editorOptions}
        />
      </EditProvider>
    </div>
  );
}

/** user-event's keyboard syntax: `{` and `[` open a key name unless doubled. */
function keyboardText(key: string): string {
  if (key === "\n") return "{Enter}";
  return key.replaceAll("{", "{{").replaceAll("[", "[[");
}

const caretOf = (editor: FileEditor) => {
  const selection = editor.getViewState().selections?.at(-1);
  return selection && { line: selection.end.line, character: selection.end.character };
};

describe("TSP typing in the file editor", () => {
  it.each(cases.map((entry, index) => [index + 1, JSON.stringify(entry.input), entry] as const))(
    "case %i: %s",
    async (_index, _label, entry) => {
      const name = entry.file.split("/").at(-1)!;
      await getSyntaxHighlighterPromise(getFiletypeFromFileName(name));
      let editor: FileEditor | undefined;
      const createEditor: EditorFactory = (...args) => (editor = new Editor(...args));
      await using screen = await render(
        <TypingSurface name={name} contents={entry.input} createEditor={createEditor} />,
      );
      await vi.waitFor(() => expect(editor).toBeDefined());
      const content = screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>("[data-content]");
      expect(content).toBeTruthy();
      const caret = entry.position;
      editor!.setSelections([{ start: caret, end: caret, direction: 0 }]);
      content!.focus();

      await userEvent.keyboard(keyboardText(entry.key));

      expect(editor!.getText()).toBe(entry.expectation.edit.text);
      expect(caretOf(editor!)).toEqual(entry.expectation.edit.position);

      const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
      await userEvent.keyboard(`{${modifier}>}z{/${modifier}}`);

      expect(editor!.getText()).toBe(entry.input);
      expect(caretOf(editor!)).toEqual(caret);
    },
  );
});
