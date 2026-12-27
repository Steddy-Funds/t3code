import type { ComposerAction } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { ComposerActionRow } from "./ComposerActionRow";

const ACTIONS: ReadonlyArray<ComposerAction> = [
  { id: "ship", label: "Ship it" },
  { id: "tests", label: "Add tests for the empty export first" },
  { id: "split", label: "Split it into two pull requests" },
  { id: "later", label: "Remind me tomorrow morning", says: "Remind me at nine." },
];

const setup = async (props: { width: number; disabledReason?: string }) => {
  const onAction = vi.fn<(action: ComposerAction) => void>();
  const container = document.createElement("div");
  container.style.width = `${props.width}px`;
  document.body.append(container);
  const screen = await render(
    <ComposerActionRow
      actions={ACTIONS}
      clock="24-hour"
      onAction={onAction}
      disabledReason={props.disabledReason ?? null}
    />,
    { container },
  );
  return { screen, onAction, row: screen.getByRole("group", { name: "Quick actions" }) };
};

const boxOf = (element: Element) => element.getBoundingClientRect();

it("scrolls freely on one line at full size and reveals each chip on Tab", async () => {
  const { screen, onAction, row } = await setup({ width: 360 });
  await using _screen = screen;
  const chips = row.getByRole("button").elements();
  expect(chips).toHaveLength(ACTIONS.length);
  const scroller = row.element().firstElementChild!;
  expect(getComputedStyle(scroller).scrollSnapType).toBe("none");
  expect(new Set(chips.map((chip) => boxOf(chip).top)).size).toBe(1);
  expect(boxOf(chips.at(-1)!).left).toBeGreaterThan(boxOf(row.element()).right);

  for (const left of [0, 37]) {
    scroller.scrollTo({ left, behavior: "instant" });
    expect(scroller.scrollLeft).toBe(left);
    expect(getComputedStyle(scroller).maskImage).toBe("none");
    for (const chip of chips) {
      const style = getComputedStyle(chip.parentElement!);
      expect(style.opacity).toBe("1");
      expect(["none", "1"]).toContain(style.scale);
    }
  }

  await userEvent.tab();
  for (let arrow = 0; arrow < 2 && document.activeElement === scroller; arrow++) {
    await userEvent.tab();
  }
  for (const [index, chip] of chips.entries()) {
    if (index > 0) await userEvent.tab();
    await expect.element(page.elementLocator(chip)).toHaveFocus();
    await vi.waitFor(() => {
      expect(boxOf(chip).left).toBeGreaterThanOrEqual(boxOf(row.element()).left - 1);
      expect(boxOf(chip).right).toBeLessThanOrEqual(boxOf(row.element()).right + 1);
    });
  }

  await userEvent.keyboard("{Enter}");
  expect(onAction).toHaveBeenCalledExactlyOnceWith(ACTIONS.at(-1));
});

it("shows why the chips are off, outside the scrolling row", async () => {
  const { screen, onAction, row } = await setup({ width: 360, disabledReason: "Sending" });
  await using _screen = screen;
  const chip = row.getByRole("button", { name: "Ship it" });
  await expect.element(chip).toBeDisabled();
  await chip.hover({ force: true });
  const reason = page.getByText("Sending", { exact: true });
  await expect.element(reason).toBeVisible();
  expect(row.element().contains(reason.element())).toBe(false);
  expect(onAction).not.toHaveBeenCalled();
});
