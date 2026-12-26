import { describe, expect, it } from "vite-plus/test";

import {
  applyComposerPanelFill,
  clampComposerPanelHeight,
  COMPOSER_PANEL_MAX_HEIGHT,
  COMPOSER_PANEL_MIN_HEIGHT,
} from "./composerPanel.ts";

describe("clampComposerPanelHeight", () => {
  it("clamps requested heights within panel bounds", () => {
    expect(clampComposerPanelHeight(10)).toBe(COMPOSER_PANEL_MIN_HEIGHT);
    expect(clampComposerPanelHeight(164.4)).toBe(164);
    expect(clampComposerPanelHeight(2000)).toBe(COMPOSER_PANEL_MAX_HEIGHT);
  });
});

describe("applyComposerPanelFill", () => {
  it("replaces its own prior fill while preserving what the user typed or changed", () => {
    const first = applyComposerPanelFill("", "Run on 1x A100 tonight.", null);
    expect(first.text).toBe("Run on 1x A100 tonight.");

    const second = applyComposerPanelFill(first.text, "Run on 3x A100 Sunday.", first.state);
    expect(second.text).toBe("Run on 3x A100 Sunday.");

    const userChanged = `${second.text} Only if cache is warm.`;
    const third = applyComposerPanelFill(userChanged, "Skip eval.", second.state);
    expect(third.text).toBe("Run on 3x A100 Sunday. Only if cache is warm.\n\nSkip eval.");

    const fourth = applyComposerPanelFill(third.text, "Run 20% slice.", third.state);
    expect(fourth.text).toBe("Run on 3x A100 Sunday. Only if cache is warm.\n\nRun 20% slice.");

    const cleared = applyComposerPanelFill(fourth.text, "", fourth.state);
    expect(cleared.text).toBe("Run on 3x A100 Sunday. Only if cache is warm.");
    expect(cleared.state).toBeNull();
  });

  it("keeps text the user typed before clicking and updates only the trailing panel fill", () => {
    const first = applyComposerPanelFill("Keep spend under $100.", "Option A", null);
    expect(first.text).toBe("Keep spend under $100.\n\nOption A");

    const editedPrefix = "Keep spend under $80.\n\nOption A";
    const second = applyComposerPanelFill(editedPrefix, "Option B", first.state);
    expect(second.text).toBe("Keep spend under $80.\n\nOption B");

    const cleared = applyComposerPanelFill(second.text, "   ", second.state);
    expect(cleared.text).toBe("Keep spend under $80.");
  });

  it("respects existing trailing newlines without duplicating blank lines", () => {
    const singleNewline = applyComposerPanelFill("Note:\n", "Option A", null);
    expect(singleNewline.text).toBe("Note:\n\nOption A");
    expect(applyComposerPanelFill(singleNewline.text, "", singleNewline.state).text).toBe(
      "Note:\n",
    );

    const doubleNewline = applyComposerPanelFill("Note:\n\n", "Option A", null);
    expect(doubleNewline.text).toBe("Note:\n\nOption A");
    const replaced = applyComposerPanelFill(doubleNewline.text, "Option B", doubleNewline.state);
    expect(replaced.text).toBe("Note:\n\nOption B");
    expect(applyComposerPanelFill(replaced.text, "", replaced.state).text).toBe("Note:\n\n");
  });

  it("does not turn a plain draft into a slash-prefixed draft while allowing appended paths", () => {
    expect(applyComposerPanelFill("", "/compact", null)).toEqual({ text: "", state: null });
    const first = applyComposerPanelFill("", "Run tests", null);
    expect(applyComposerPanelFill(first.text, "/compact", first.state)).toEqual(first);

    const defused = applyComposerPanelFill(first.text, "/\u2060compact", first.state);
    expect(defused.text).toBe("/\u2060compact");

    const rootedPath = applyComposerPanelFill(defused.text, "/etc/hosts", defused.state);
    expect(rootedPath.text).toBe("/etc/hosts");

    const appended = applyComposerPanelFill("Inspect file", "/etc/hosts", null);
    expect(appended.text).toBe("Inspect file\n\n/etc/hosts");
  });
});
