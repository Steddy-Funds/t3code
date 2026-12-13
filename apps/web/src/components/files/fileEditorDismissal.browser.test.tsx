import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import { EditProvider, File } from "@pierre/diffs/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

import { isMacPlatform } from "~/lib/utils";
import { installFileEditorDismissal } from "./fileEditorDismissal";

describe("installFileEditorDismissal", () => {
  it("keeps a text selection made outside the file while its search is open", async () => {
    let editor: Editor<"file" | "file-diff", undefined, undefined> | undefined;
    const createEditor: EditorFactory<undefined, undefined> = (...args) =>
      (editor = new Editor(...args));
    // File paints nothing until the shared highlighter has loaded; once it has, mount renders synchronously.
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    await using screen = await render(
      <>
        <p>Assistant reply</p>
        <div data-testid="file-surface">
          <EditProvider createEditor={createEditor}>
            <File file={{ name: "server.ts", contents: "const server = 1;\n" }} edit />
          </EditProvider>
        </div>
      </>,
    );
    const shadowRoot = () => screen.container.querySelector("diffs-container")?.shadowRoot;
    const content = shadowRoot()?.querySelector<HTMLElement>("[data-content]");
    expect(content).toBeTruthy();

    editor!.setSelections([
      { start: { line: 0, character: 8 }, end: { line: 0, character: 8 }, direction: "none" },
    ]);
    const isMac = isMacPlatform(navigator.platform);
    content!.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "f",
        code: "KeyF",
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        composed: true,
        cancelable: true,
      }),
    );
    await vi.waitFor(() => expect(CSS.highlights.get("diffs-search-current")?.size).toBe(1));

    using _dismissal = {
      [Symbol.dispose]: installFileEditorDismissal({
        root: screen.getByTestId("file-surface").element() as HTMLElement,
        editor: editor!,
        isBlocked: () => false,
        onDismiss: () => {},
      }),
    };
    const reply = screen.getByText("Assistant reply").element();
    const range = document.createRange();
    range.selectNodeContents(reply);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    reply.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));

    expect(window.getSelection()?.toString()).toBe("Assistant reply");
  });

  it("leaves the editor focused when Escape belongs to an IME composition", async () => {
    let editor: Editor<"file" | "file-diff", undefined, undefined> | undefined;
    const createEditor: EditorFactory<undefined, undefined> = (...args) =>
      (editor = new Editor(...args));
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    await using screen = await render(
      <div data-testid="file-surface">
        <EditProvider createEditor={createEditor}>
          <File file={{ name: "server.ts", contents: "const server = 1;\n" }} edit />
        </EditProvider>
      </div>,
    );
    const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
    const content = shadowRoot?.querySelector<HTMLElement>("[data-content]");
    expect(content).toBeTruthy();
    content!.focus();
    const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } };
    editor!.setSelections([{ ...range, direction: "forward" }]);
    const onDismiss = vi.fn();
    const onAppKeyDown = vi.fn();
    window.addEventListener("keydown", onAppKeyDown);
    using _appKeyDown = {
      [Symbol.dispose]: () => window.removeEventListener("keydown", onAppKeyDown),
    };
    using _dismissal = {
      [Symbol.dispose]: installFileEditorDismissal({
        root: screen.getByTestId("file-surface").element() as HTMLElement,
        editor: editor!,
        isBlocked: () => false,
        onDismiss,
      }),
    };
    const pressEscape = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        composed: true,
        cancelable: true,
        ...init,
      });
      content!.dispatchEvent(event);
      return event;
    };

    expect(pressEscape({ isComposing: true, keyCode: 27 }).defaultPrevented).toBe(false);
    expect(pressEscape({ keyCode: 229 }).defaultPrevented).toBe(false);

    expect(onDismiss).not.toHaveBeenCalled();
    expect(onAppKeyDown).not.toHaveBeenCalled();
    expect(editor!.getViewState().selections).toMatchObject([range]);
    expect(shadowRoot!.activeElement).toBe(content);

    expect(pressEscape({ keyCode: 27 }).defaultPrevented).toBe(true);
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(shadowRoot!.activeElement).toBeNull();
  });

  describe("while the editor's completion list or signature box is open", () => {
    const POPUPS = ["data-code-completion", "data-code-signature"] as const;

    async function mountFocusedEditor() {
      let editor: Editor<"file" | "file-diff", undefined, undefined> | undefined;
      const createEditor: EditorFactory<undefined, undefined> = (...args) =>
        (editor = new Editor(...args));
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
      const screen = await render(
        <div data-testid="file-surface">
          <EditProvider createEditor={createEditor}>
            <File file={{ name: "server.ts", contents: "const server = 1;\n" }} edit />
          </EditProvider>
        </div>,
      );
      const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
      const content = shadowRoot?.querySelector<HTMLElement>("[data-content]");
      expect(content).toBeTruthy();
      content!.focus();
      const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } };
      editor!.setSelections([{ ...range, direction: "forward" }]);
      const onDismiss = vi.fn();
      const dismissal = installFileEditorDismissal({
        root: screen.getByTestId("file-surface").element() as HTMLElement,
        editor: editor!,
        isBlocked: () => false,
        onDismiss,
      });
      const made: HTMLElement[] = [];
      const popup = (attribute: string) => {
        const element = document.createElement("div");
        element.setAttribute(attribute, "");
        element.innerHTML = "<button>row</button>";
        document.body.append(element);
        made.push(element);
        return element;
      };
      return {
        screen,
        editor: editor!,
        content: content!,
        shadowRoot: shadowRoot!,
        range,
        onDismiss,
        popup,
        [Symbol.asyncDispose]: async () => {
          dismissal();
          made.forEach((element) => element.remove());
          await screen[Symbol.asyncDispose]();
        },
      };
    }
    const pressEscape = (target: HTMLElement) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        keyCode: 27,
        bubbles: true,
        composed: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event;
    };

    it.each(POPUPS)(
      "Escape is left to the %s popup: the editor is not dismissed and keeps focus",
      async (attribute) => {
        await using harness = await mountFocusedEditor();
        const open = harness.popup(attribute);
        // The popup's own Escape handler sits above the editor: it must still receive the key.
        const onAppKeyDown = vi.fn();
        window.addEventListener("keydown", onAppKeyDown);
        using _appKeyDown = {
          [Symbol.dispose]: () => window.removeEventListener("keydown", onAppKeyDown),
        };

        pressEscape(harness.content);

        expect(onAppKeyDown).toHaveBeenCalledOnce();
        expect(harness.onDismiss).not.toHaveBeenCalled();
        expect(harness.shadowRoot.activeElement).toBe(harness.content);

        open.remove();
        expect(pressEscape(harness.content).defaultPrevented).toBe(true);
        expect(onAppKeyDown).toHaveBeenCalledOnce();
        expect(harness.onDismiss).toHaveBeenCalledOnce();
        expect(harness.shadowRoot.activeElement).toBeNull();
      },
    );

    it.each(POPUPS)(
      "a press on the %s popup does not dismiss the editor, one elsewhere does",
      async (attribute) => {
        await using harness = await mountFocusedEditor();
        const open = harness.popup(attribute);

        open
          .querySelector("button")!
          .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));

        expect(harness.onDismiss).not.toHaveBeenCalled();
        expect(harness.editor.getViewState().selections).toMatchObject([harness.range]);
        expect(harness.shadowRoot.activeElement).toBe(harness.content);

        open.remove();
        document.body.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, composed: true }),
        );
        expect(harness.onDismiss).toHaveBeenCalledOnce();
      },
    );
  });

  it("lets clicks beside the open search panel reach the file's code", async () => {
    let editor: Editor<"file" | "file-diff", undefined, undefined> | undefined;
    const createEditor: EditorFactory<undefined, undefined> = (...args) =>
      (editor = new Editor(...args));
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = Array.from(
      { length: 12 },
      (_, index) => `const server${index} = "a line long enough to run under the find bar";\n`,
    ).join("");
    await using screen = await render(
      <div style={{ width: 600 }}>
        <EditProvider createEditor={createEditor}>
          <File file={{ name: "server.ts", contents }} edit />
        </EditProvider>
      </div>,
    );
    const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
    const content = shadowRoot?.querySelector<HTMLElement>("[data-content]");
    expect(content).toBeTruthy();

    editor!.setSelections([
      { start: { line: 0, character: 8 }, end: { line: 0, character: 8 }, direction: "none" },
    ]);
    const isMac = isMacPlatform(navigator.platform);
    content!.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "f",
        code: "KeyF",
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        composed: true,
        cancelable: true,
      }),
    );
    const widget = await vi.waitFor(() => {
      const panelHost = [...shadowRoot!.querySelectorAll("*")].find((element) =>
        element.shadowRoot?.querySelector("[data-search-panel]"),
      );
      const found = panelHost?.shadowRoot?.querySelector("[data-editor-widget]");
      expect(found).toBeTruthy();
      return found!;
    });
    const widgetBox = widget.getBoundingClientRect();
    const beside = shadowRoot!.elementFromPoint(
      widgetBox.left - 100,
      widgetBox.top + widgetBox.height / 2,
    );

    expect(content!.contains(beside)).toBe(true);
  });
});
