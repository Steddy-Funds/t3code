import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { SettingsRow } from "./settingsLayout";

it("exposes help on focus, hover and tap without hiding a disclosure or breaking a field description", async () => {
  await using screen = await render(
    <>
      <SettingsRow
        title="Name"
        description={<span id="field-description">Shown in the picker.</span>}
        control={<input aria-label="Name" aria-describedby="field-description" />}
      />
      <SettingsRow
        title="Extra starts"
        descriptionInline
        description="Draws from the wallet."
        status="3 starts left"
      />
    </>,
  );
  const help = screen.getByRole("button", { name: "Name Show details" });
  const field = screen.getByRole("textbox", { name: "Name" });
  const tooltip = page.getByRole("tooltip");
  await expect.element(help).toHaveAccessibleDescription("Shown in the picker.");
  await expect.element(field).toHaveAccessibleDescription("Shown in the picker.");
  await expect.element(screen.getByText("Shown in the picker.")).not.toBeVisible();
  await expect.element(screen.getByText("Draws from the wallet.")).toBeVisible();
  await expect.element(screen.getByText("3 starts left")).toBeVisible();
  await userEvent.tab();
  await expect.element(help).toHaveFocus();
  await expect.element(tooltip).toHaveTextContent("Shown in the picker.");
  await expect.element(help).toHaveAccessibleDescription("Shown in the picker.");
  await expect.element(field).toHaveAccessibleDescription("Shown in the picker.");
  await userEvent.tab();
  await expect.element(field).toHaveFocus();
  await expect.element(tooltip).not.toBeInTheDocument();
  await userEvent.hover(help);
  await expect.element(tooltip).toBeVisible();
  await userEvent.unhover(help);
  await expect.element(tooltip).not.toBeInTheDocument();
  (help.element() as HTMLButtonElement).click();
  await expect.element(tooltip).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(tooltip).not.toBeInTheDocument();
});
