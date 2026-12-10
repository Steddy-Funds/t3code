import type { PinChip } from "@t3tools/client-runtime/state/pin-chips";
import { DEFAULT_PIN_TAGS, type PinTagSlug } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarPinChips } from "./SidebarPinChips";

const chips: ReadonlyArray<PinChip> = DEFAULT_PIN_TAGS.slice(0, 2).map((definition) => ({
  slug: definition.slug,
  definition,
  members: ["thread-1"],
  rows: ["thread-1"],
  working: [],
  snoozed: [],
  attention: ["thread-1"],
  shown: 1,
  owed: [],
  entryKeys: ["thread-1"],
}));

describe("SidebarPinChips", () => {
  it.each([
    ["a plain click", undefined, false],
    ["a Meta click", "Meta", true],
    ["a Control click", "Control", true],
    ["a Shift click", "Shift", true],
  ] as const)("reports %s as multi: %s", async (_, modifier, multi) => {
    const onChipClick = vi.fn<(slug: PinTagSlug, multi: boolean) => void>();
    await using _screen = await render(
      <div style={{ width: 400 }}>
        <SidebarPinChips chips={chips} shown={["incident"]} onChipClick={onChipClick} />
      </div>,
    );
    const focus = page.getByRole("button", { name: "Focus, 1" });
    await expect.element(focus).toHaveAttribute("aria-pressed", "false");
    await expect
      .element(page.getByRole("button", { name: "Incident, 1" }))
      .toHaveAttribute("aria-pressed", "true");

    if (modifier !== undefined) await userEvent.keyboard(`{${modifier}>}`);
    await userEvent.click(focus);
    if (modifier !== undefined) await userEvent.keyboard(`{/${modifier}}`);

    expect(onChipClick).toHaveBeenCalledWith("focus", multi);
  });
});
