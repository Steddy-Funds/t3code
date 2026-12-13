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

function TypingSurface(props: {
  name: string;
  contents: string;
  createEditor: EditorFactory<undefined, undefined>;
}) {
  const typing = useFileTypingRules(props.name);
  return (
    <div style={typing.rules?.surfaceStyle}>
      <EditProvider createEditor={props.createEditor}>
        <File
          file={{ name: props.name, contents: props.contents }}
          edit={typing.ready}
          {...(typing.rules ? { editorOptions: typing.rules.editorOptions } : {})}
        />
      </EditProvider>
    </div>
  );
}

/** user-event's keyboard syntax: `{` and `[` open a key name unless doubled. */
function keyboardText(key: string): string {
  if (key === "\n") return "{Enter}";
  if (key === "Backspace") return "{Backspace}";
  return key.replaceAll("{", "{{").replaceAll("[", "[[");
}

const caretOf = (editor: FileEditor) => {
  const selection = editor.getViewState().selections?.at(-1);
  return selection && { line: selection.end.line, character: selection.end.character };
};

describe("TSP typing in the file editor", () => {
  it.each(cases.map((entry) => [entry.id, entry] as const))("%s", async (_id, entry) => {
    const name = entry.file.split("/").at(-1)!;
    await getSyntaxHighlighterPromise(getFiletypeFromFileName(name));
    let editor: FileEditor | undefined;
    const createEditor: EditorFactory<undefined, undefined> = (...args) =>
      (editor = new Editor(...args));
    await using screen = await render(
      <TypingSurface name={name} contents={entry.input} createEditor={createEditor} />,
    );
    await vi.waitFor(() => expect(editor).toBeDefined());
    const content = screen.container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLElement>("[data-content]");
    expect(content).toBeTruthy();
    editor!.setSelections([{ start: entry.position, end: entry.position, direction: "none" }]);
    content!.focus();
    for (const key of entry.setupKeys ?? []) await userEvent.keyboard(keyboardText(key));
    const textBefore = editor!.getText();
    const caretBefore = caretOf(editor!);

    await userEvent.keyboard(keyboardText(entry.key));

    expect(editor!.getText()).toBe(entry.expectation.edit.text);
    expect(caretOf(editor!)).toEqual(entry.expectation.edit.position);
    if (textBefore === entry.expectation.edit.text) return;

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${modifier}>}z{/${modifier}}`);

    expect(editor!.getText()).toBe(textBefore);
    expect(caretOf(editor!)).toEqual(caretBefore);
  });
});
