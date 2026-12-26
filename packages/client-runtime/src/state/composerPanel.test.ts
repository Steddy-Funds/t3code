import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, MailId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";

import {
  clearComposerPanelFillsEnvironment,
  type ComposerPanelKey,
  type ComposerPanelOwner,
  composerPanelFillFor,
  forgetComposerPanelFill,
  composerPanelStateFor,
  pickComposerPanelFill,
  putBackComposerPanelFill,
  REMEMBERED_COMPOSER_PANEL_FILLS,
  rememberedComposerPanelFillAtom,
  takeBackComposerPanelFill,
} from "./composerPanel.ts";

const environmentId = EnvironmentId.make("laptop");
const mail: ComposerPanelOwner = {
  environmentId,
  id: MailId.make("4128e02b-15ca-4de6-ae18-575811032e1f"),
};
const otherMail: ComposerPanelOwner = {
  environmentId,
  id: MailId.make("5128e02b-15ca-4de6-ae18-575811032e1f"),
};
const thread: ComposerPanelOwner = { environmentId, id: ThreadId.make("thread-1") };
const panelOf = (owner: ComposerPanelOwner, panel = "1:panel.html"): ComposerPanelKey => ({
  owner,
  panel,
});

function draftOf(text = "") {
  const draft = {
    text,
    read: () => draft.text,
    write: (next: string) => {
      draft.text = next;
      return true;
    },
  };
  return draft;
}

const rememberedIn = (registry: AtomRegistry.AtomRegistry, key: ComposerPanelKey) =>
  composerPanelFillFor(registry.get(rememberedComposerPanelFillAtom(key)), key);

describe("the last pick of an agent panel", () => {
  it.each([
    ["a mail", mail],
    ["a thread", thread],
  ])("is replaced after the draft of %s went and came back", (_, owner) => {
    const registry = AtomRegistry.make();
    const draft = draftOf("Hello");
    pickComposerPanelFill(registry, panelOf(owner), "Approve Option B", draft);
    const sent = draft.text;
    draft.text = "";
    draft.text = sent;
    pickComposerPanelFill(registry, panelOf(owner), "Approve Option C", draft);
    expect(draft.text).toBe("Hello\n\nApprove Option C");
  });

  it("never takes words the user changed", () => {
    const registry = AtomRegistry.make();
    const draft = draftOf();
    pickComposerPanelFill(registry, panelOf(mail), "Approve Option B", draft);
    draft.text = "Approve Option B on Monday";
    takeBackComposerPanelFill(registry, panelOf(mail), draft);
    expect(draft.text).toBe("Approve Option B on Monday");
    pickComposerPanelFill(registry, panelOf(mail), "Approve Option C", draft);
    expect(draft.text).toBe("Approve Option B on Monday\n\nApprove Option C");
  });

  it("is taken back by a refused pick, and replaced when undo restores it", () => {
    const registry = AtomRegistry.make();
    const draft = draftOf("Hello");
    pickComposerPanelFill(registry, panelOf(mail), "Approve Option B", draft);
    const filled = draft.text;
    takeBackComposerPanelFill(registry, panelOf(mail), draft);
    expect(draft.text).toBe("Hello");
    draft.text = filled;
    pickComposerPanelFill(registry, panelOf(mail), "Approve Option C", draft);
    expect(draft.text).toBe("Hello\n\nApprove Option C");
  });

  it("stays as it was when the draft refuses the next one", () => {
    const registry = AtomRegistry.make();
    const draft = draftOf();
    pickComposerPanelFill(registry, panelOf(mail), "Approve Option B", draft);
    const refusing = { read: draft.read, write: () => false };
    expect(pickComposerPanelFill(registry, panelOf(mail), "Too long", refusing).picked).toBe(false);
    pickComposerPanelFill(registry, panelOf(mail), "Approve Option C", draft);
    expect(draft.text).toBe("Approve Option C");
  });

  it("keeps the panel's state until its next pick, and gives it to no other panel", () => {
    const registry = AtomRegistry.make();
    const draft = draftOf();
    const stateIn = (key: ComposerPanelKey) =>
      composerPanelStateFor(registry.get(rememberedComposerPanelFillAtom(key)), key);
    pickComposerPanelFill(registry, panelOf(mail), "Monday", draft, {
      state: '["Monday"]',
      isFirstOfPage: true,
    });
    expect(stateIn(panelOf(mail))).toBe('["Monday"]');
    expect(stateIn(panelOf(mail, "3:panel.html"))).toBeUndefined();
    expect(stateIn(panelOf(otherMail))).toBeUndefined();
    pickComposerPanelFill(registry, panelOf(mail), "Tuesday", draft, { isFirstOfPage: false });
    expect(stateIn(panelOf(mail))).toBeUndefined();
  });

  it.each([
    { pick: "a time from a page that forgot the day", rawFill: "at 09:00", replaced: "Monday" },
    { pick: "the same day", rawFill: "Monday", replaced: null },
    { pick: "more words around the day", rawFill: "Monday at 09:00", replaced: null },
    { pick: "a longer word", rawFill: "Mondays", replaced: "Monday" },
    { pick: "a time with state", rawFill: "at 09:00", state: "[]", replaced: null },
    { pick: "a later one of the page", rawFill: "Friday", isFirstOfPage: false, replaced: null },
    { pick: "one after a changed draft", rawFill: "Friday", typed: " or so", replaced: null },
  ])(
    "tells what $pick replaced",
    ({ rawFill, state, isFirstOfPage = true, typed = "", replaced }) => {
      const registry = AtomRegistry.make();
      const draft = draftOf("Hello");
      pickComposerPanelFill(registry, panelOf(mail), "Monday", draft);
      draft.text += typed;
      const pick = { state, isFirstOfPage };
      expect(pickComposerPanelFill(registry, panelOf(mail), rawFill, draft, pick)).toEqual({
        picked: true,
        replaced,
      });
    },
  );

  it("puts a replaced pick back beside the new one, which the next pick replaces", () => {
    const registry = AtomRegistry.make();
    const draft = draftOf("Hello");
    pickComposerPanelFill(registry, panelOf(mail), "Monday", draft);
    pickComposerPanelFill(registry, panelOf(mail), "at 09:00", draft);
    expect(putBackComposerPanelFill(registry, panelOf(mail), "Monday", draft)).toBe(true);
    expect(draft.text).toBe("Hello\n\nMonday\n\nat 09:00");
    pickComposerPanelFill(registry, panelOf(mail), "at 11:30", draft);
    expect(draft.text).toBe("Hello\n\nMonday\n\nat 11:30");
    draft.text += " sharp";
    putBackComposerPanelFill(registry, panelOf(mail), "at 14:00", draft);
    expect(draft.text).toBe("Hello\n\nMonday\n\nat 11:30 sharp\n\nat 14:00");
  });

  it("belongs to one mail and one panel of it", () => {
    const registry = AtomRegistry.make();
    const draft = draftOf();
    pickComposerPanelFill(registry, panelOf(mail), "Approve Option B", draft);
    expect(rememberedIn(registry, panelOf(otherMail))).toBeNull();
    expect(rememberedIn(registry, panelOf(mail, "3:panel.html"))).toBeNull();
    pickComposerPanelFill(registry, panelOf(mail, "3:panel.html"), "Ship it", draft);
    expect(draft.text).toBe("Approve Option B\n\nShip it");
    expect(rememberedIn(registry, panelOf(mail))).toBeNull();
  });

  it("goes with its mail, its thread or its machine", () => {
    const registry = AtomRegistry.make();
    const elsewhere = { ...mail, environmentId: EnvironmentId.make("laptop-2") };
    for (const owner of [mail, otherMail, thread, elsewhere]) {
      pickComposerPanelFill(registry, panelOf(owner), "Approve Option B", draftOf());
    }
    forgetComposerPanelFill(registry, mail);
    expect(rememberedIn(registry, panelOf(mail))).toBeNull();
    expect(rememberedIn(registry, panelOf(otherMail))).not.toBeNull();
    clearComposerPanelFillsEnvironment(registry, environmentId);
    expect(rememberedIn(registry, panelOf(otherMail))).toBeNull();
    expect(rememberedIn(registry, panelOf(thread))).toBeNull();
    expect(rememberedIn(registry, panelOf(elsewhere))).not.toBeNull();
  });

  it("is kept for the most recent picks only", () => {
    const registry = AtomRegistry.make();
    const owners = Array.from({ length: REMEMBERED_COMPOSER_PANEL_FILLS }, (_, index) => ({
      environmentId,
      id: ThreadId.make(`thread-${index}`),
    }));
    for (const owner of owners) {
      pickComposerPanelFill(registry, panelOf(owner), "Approve Option B", draftOf());
    }
    pickComposerPanelFill(registry, panelOf(owners[0]!), "Approve Option C", draftOf());
    pickComposerPanelFill(registry, panelOf(mail), "Approve Option B", draftOf());
    expect(rememberedIn(registry, panelOf(owners[0]!))).not.toBeNull();
    expect(rememberedIn(registry, panelOf(owners[1]!))).toBeNull();
    expect(rememberedIn(registry, panelOf(owners[2]!))).not.toBeNull();
  });
});
