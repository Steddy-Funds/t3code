import { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppState } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  useAutosavedCommentEditor,
  type AutosavedCommentDraft,
  type AutosavedCommentEditor,
  type CommentEditorRefusal,
} from "./mailCommentEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface TestDraft extends AutosavedCommentDraft {
  readonly kind: "new" | "edit";
}

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  if (root !== null) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

async function renderHarness(node: React.ReactNode) {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(node);
  });
  return container;
}

describe("useAutosavedCommentEditor", () => {
  it("disables canSave when offline, refuses saveAndClose with offline, and restores canSave on reconnect", async () => {
    let latest: AutosavedCommentEditor | null = null;
    const savedCalls: Array<string> = [];
    const refusals: Array<CommentEditorRefusal> = [];
    const onClose = vi.fn();

    function Harness(props: { readonly canComment: boolean; readonly draft: TestDraft | null }) {
      const editor = useAutosavedCommentEditor({
        draft: props.draft,
        canComment: props.canComment,
        storedText: () => undefined,
        save: (_draft, text) => {
          savedCalls.push(text);
          return true;
        },
        remove: () => true,
        onClose,
        onRefused: (_draft, reason) => refusals.push(reason),
      });
      useEffect(() => {
        latest = editor;
      });
      return null;
    }

    const draft: TestDraft = {
      kind: "new",
      id: "c-1",
      text: "Keep while offline",
      openedWith: "",
      isNew: true,
    };

    await renderHarness(<Harness canComment={false} draft={draft} />);
    expect(latest!.canSave).toBe(false);
    expect(latest!.hasUnsavedChanges).toBe(true);
    expect(latest!.removedElsewhere).toBe(false);
    expect(latest!.saveAndClose()).toBe(false);
    expect(refusals).toEqual(["offline"]);
    expect(savedCalls).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();

    await renderHarness(<Harness canComment draft={draft} />);
    expect(latest!.canSave).toBe(true);
    expect(latest!.saveAndClose()).toBe(true);
    expect(savedCalls).toEqual(["Keep while offline"]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reports removedElsewhere, blocks save/autosave when requireExistingOnEdit is true, and closes cleanly on cancel without resurrecting", async () => {
    let latest: AutosavedCommentEditor | null = null;
    const stored = new Map<string, string>([["c-edit", "Original"]]);
    const saveCalls: Array<string> = [];
    const refusals: Array<CommentEditorRefusal> = [];
    const flushes = vi.fn();
    const onClose = vi.fn();

    function Harness(props: {
      readonly draft: TestDraft | null;
      readonly requireExistingOnEdit?: boolean;
    }) {
      const editor = useAutosavedCommentEditor({
        draft: props.draft,
        canComment: true,
        requireExistingOnEdit: props.requireExistingOnEdit,
        storedText: (id) => stored.get(id),
        save: (draft, text) => {
          saveCalls.push(text);
          stored.set(draft.id, text);
          return true;
        },
        remove: (draft) => stored.delete(draft.id),
        onClose,
        onRefused: (_draft, reason) => refusals.push(reason),
        flushDraft: flushes,
      });
      useEffect(() => {
        latest = editor;
      });
      return null;
    }

    const unchangedDraft: TestDraft = {
      kind: "edit",
      id: "c-edit",
      text: "Original",
      openedWith: "Original",
      isNew: false,
    };

    await renderHarness(<Harness draft={unchangedDraft} requireExistingOnEdit />);
    expect(latest!.removedElsewhere).toBe(false);
    expect(latest!.canSave).toBe(true);

    // Autosave an edit, then simulate removal on another device
    const editedDraft: TestDraft = { ...unchangedDraft, text: "Autosaved edit" };
    await renderHarness(<Harness draft={editedDraft} requireExistingOnEdit />);
    expect(latest!.autosave()).toBe(true);
    expect(saveCalls).toEqual(["Autosaved edit"]);

    stored.delete("c-edit");
    await renderHarness(<Harness draft={editedDraft} requireExistingOnEdit />);
    expect(latest!.removedElsewhere).toBe(true);
    expect(latest!.canSave).toBe(false);
    expect(latest!.autosave()).toBe(false);
    expect(latest!.saveAndClose()).toBe(false);
    expect(refusals).toEqual(["removed"]);
    expect(onClose).not.toHaveBeenCalled();

    // Cancel closes without trying to re-save the deleted comment
    latest!.cancel();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(saveCalls).toEqual(["Autosaved edit"]);
    expect(stored.has("c-edit")).toBe(false);
    expect(flushes).not.toHaveBeenCalled();
  });

  it("keeps card upsert behavior untouched when requireExistingOnEdit is omitted", async () => {
    let latest: AutosavedCommentEditor | null = null;
    const stored = new Map<string, string>();
    const onClose = vi.fn();

    function Harness(props: { readonly draft: TestDraft | null }) {
      const editor = useAutosavedCommentEditor({
        draft: props.draft,
        canComment: true,
        storedText: (id) => stored.get(id),
        save: (draft, text) => {
          stored.set(draft.id, text);
          return true;
        },
        remove: (draft) => stored.delete(draft.id),
        onClose,
      });
      useEffect(() => {
        latest = editor;
      });
      return null;
    }

    const cardDraft: TestDraft = {
      kind: "edit",
      id: "c-card",
      text: "Updated card note",
      openedWith: "Old card note",
      isNew: false,
    };

    await renderHarness(<Harness draft={cardDraft} />);
    expect(latest!.canSave).toBe(true);
    expect(latest!.saveAndClose()).toBe(true);
    expect(stored.get("c-card")).toBe("Updated card note");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("honors canSaveDraft, flushes on background/registerEditor, and reverts or removes autosaved text on cancel or empty saveAndClose", async () => {
    const appStateListeners: Array<(state: string) => void> = [];
    vi.spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
      appStateListeners.push(listener as (state: string) => void);
      return {
        remove: () => {
          const idx = appStateListeners.indexOf(listener as (state: string) => void);
          if (idx >= 0) appStateListeners.splice(idx, 1);
        },
      };
    });

    const stored = new Map<string, string>();
    const refusals: Array<CommentEditorRefusal> = [];
    const flushes = vi.fn();
    let registeredFlush: (() => void) | null = null;
    let latest: AutosavedCommentEditor | null = null;
    let setDraftExternal: ((draft: TestDraft | null) => void) | null = null;

    function Harness() {
      const [draft, setDraft] = useState<TestDraft | null>({
        kind: "new",
        id: "c-new",
        text: "Too long text",
        openedWith: "",
        isNew: true,
      });
      const editor = useAutosavedCommentEditor({
        draft,
        canComment: true,
        storedText: (id) => stored.get(id),
        canSaveDraft: (_draft, trimmed) => trimmed.length <= 10,
        save: (active, text) => {
          stored.set(active.id, text);
          return true;
        },
        remove: (active) => stored.delete(active.id),
        onClose: () => setDraft(null),
        onRefused: (_draft, reason) => refusals.push(reason),
        flushDraft: flushes,
        registerEditor: (flush) => {
          registeredFlush = flush;
          return () => {
            registeredFlush = null;
          };
        },
      });
      useEffect(() => {
        latest = editor;
        setDraftExternal = setDraft;
      });
      return null;
    }

    await renderHarness(<Harness />);
    expect(latest!.canSave).toBe(false);
    expect(latest!.autosave()).toBe(false);
    expect(latest!.saveAndClose()).toBe(false);
    expect(refusals).toEqual(["invalid"]);

    // Shorten to valid text, background-autosave, then clear to empty and saveAndClose -> removes autosaved comment
    await act(async () => {
      setDraftExternal!({
        kind: "new",
        id: "c-new",
        text: "Short",
        openedWith: "",
        isNew: true,
      });
    });
    expect(latest!.canSave).toBe(true);
    await act(async () => {
      for (const listener of appStateListeners.slice()) listener("background");
    });
    expect(stored.get("c-new")).toBe("Short");
    expect(flushes).toHaveBeenCalledTimes(1);

    await act(async () => {
      setDraftExternal!({
        kind: "new",
        id: "c-new",
        text: "   ",
        openedWith: "",
        isNew: true,
      });
    });
    await act(async () => {
      expect(latest!.saveAndClose()).toBe(true);
    });
    expect(stored.has("c-new")).toBe(false);
    expect(flushes).toHaveBeenCalledTimes(2);

    // Edit existing comment, flush via registered editor, then Cancel -> restores original
    stored.set("c-old", "Before");
    await act(async () => {
      setDraftExternal!({
        kind: "edit",
        id: "c-old",
        text: "After",
        openedWith: "Before",
        isNew: false,
      });
    });
    await act(async () => {
      registeredFlush?.();
    });
    expect(stored.get("c-old")).toBe("After");
    await act(async () => {
      latest!.cancel();
    });
    expect(stored.get("c-old")).toBe("Before");
    expect(flushes).toHaveBeenCalledTimes(3);
  });
});
