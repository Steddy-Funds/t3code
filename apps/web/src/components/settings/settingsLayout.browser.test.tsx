import { expect, it, vi } from "vite-plus/test";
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
  const popup = page.getByRole("dialog", { name: "Name" });
  await expect.element(help).toHaveAccessibleDescription("Shown in the picker.");
  await expect.element(field).toHaveAccessibleDescription("Shown in the picker.");
  await expect.element(screen.getByText("Shown in the picker.")).not.toBeVisible();
  await expect.element(screen.getByText("Draws from the wallet.")).toBeVisible();
  await expect.element(screen.getByText("3 starts left")).toBeVisible();
  await userEvent.tab();
  await expect.element(help).toHaveFocus();
  await expect.element(popup).toHaveTextContent("Shown in the picker.");
  await expect.element(help).toHaveAccessibleDescription("Shown in the picker.");
  await expect.element(field).toHaveAccessibleDescription("Shown in the picker.");
  await userEvent.tab();
  await expect.element(field).toHaveFocus();
  await expect.element(popup).not.toBeInTheDocument();
  await userEvent.hover(help);
  await expect.element(popup).toBeVisible();
  await userEvent.unhover(help);
  await expect.element(popup).not.toBeInTheDocument();
  await userEvent.click(help);
  await expect.element(popup).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(popup).not.toBeInTheDocument();
});

it("keeps links inside settings help usable by keyboard and mouse", async () => {
  const follow = vi.fn();
  await using screen = await render(
    <SettingsRow
      title="Simulators"
      description={
        <span>
          Set up a pool in{" "}
          <a
            href="#devices"
            onClick={(event) => {
              event.preventDefault();
              follow();
            }}
          >
            Devices
          </a>
          .
        </span>
      }
      control={<input aria-label="Simulators" />}
    />,
  );
  const help = screen.getByRole("button", { name: "Simulators Show details" });
  const link = page.getByRole("link", { name: "Devices" });
  await userEvent.tab();
  await expect.element(help).toHaveFocus();
  await userEvent.tab();
  await expect.element(link).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(follow).toHaveBeenCalledOnce();
  await userEvent.keyboard("{Escape}");
  await userEvent.hover(help);
  await link.click();
  expect(follow).toHaveBeenCalledTimes(2);
});
