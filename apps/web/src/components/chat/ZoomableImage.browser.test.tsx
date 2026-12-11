import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ZoomableImage } from "./ZoomableImage";

function pngDataUrl() {
  const canvas = document.createElement("canvas");
  canvas.width = 400;
  canvas.height = 200;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#3b82f6";
  context.fillRect(0, 0, 400, 200);
  return canvas.toDataURL("image/png");
}

const SRC = pngDataUrl();

function Subject({
  onPin,
}: {
  onPin?: ((point: { readonly x: number; readonly y: number }) => void) | undefined;
}) {
  return (
    <ZoomableImage src={SRC} name="mock.png" mimeType="image/png" onError={() => {}} onPin={onPin}>
      <span
        data-testid="pin-item"
        data-pin-layer-item=""
        style={{ position: "absolute", left: "50%", top: "50%", width: 24, height: 24 }}
      />
    </ZoomableImage>
  );
}

describe("ZoomableImage pins", () => {
  it("drops a pin at fractions of the image on click, without zooming", async () => {
    const onPin = vi.fn();
    await using screen = await render(<Subject onPin={onPin} />, { router: false });
    const image = screen.getByRole("img", { name: "mock.png" });
    await expect.element(screen.getByTestId("pin-item")).toBeInTheDocument();
    // The pin item sits at the center: click the image away from it.
    await image.click({ position: { x: 20, y: 20 } });
    expect(onPin).toHaveBeenCalledTimes(1);
    const [{ x, y }] = onPin.mock.calls[0]!;
    for (const fraction of [x, y]) {
      expect(fraction).toBeGreaterThanOrEqual(0);
      expect(fraction).toBeLessThanOrEqual(1);
    }
    await expect.element(screen.getByText("100% zoom")).toBeInTheDocument();
  });

  it("leaves a click on a pin-layer item to the item", async () => {
    const onPin = vi.fn();
    await using screen = await render(<Subject onPin={onPin} />, { router: false });
    const item = screen.getByTestId("pin-item");
    await expect.element(item).toBeInTheDocument();
    await userEvent.click(item);
    expect(onPin).not.toHaveBeenCalled();
  });

  it("zooms on click when it takes no pins, and has no zoom control", async () => {
    await using screen = await render(<Subject />, { router: false });
    await expect.element(screen.getByTestId("pin-item")).toBeInTheDocument();
    await screen.getByRole("img", { name: "mock.png" }).click({ position: { x: 20, y: 20 } });
    await expect.element(screen.getByText("200% zoom")).toBeInTheDocument();
    expect(screen.container.querySelector('button[aria-label="Zoom in"]')).toBeNull();
  });

  it("shows a zoom control beside the pins, and + raises the zoom", async () => {
    await using screen = await render(<Subject onPin={() => {}} />, { router: false });
    await expect.element(screen.getByTestId("pin-item")).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Zoom out" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Fit to window" }))
      .toHaveTextContent("100%");
    await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    await expect.element(screen.getByText("150% zoom")).toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Fit to window" }))
      .toHaveTextContent("150%");
  });

  it("leaves Enter on a focused pin-layer button to the button", async () => {
    await using screen = await render(
      <ZoomableImage
        src={SRC}
        name="mock.png"
        mimeType="image/png"
        onError={() => {}}
        onPin={() => {}}
      >
        <button
          type="button"
          data-testid="pin-button"
          data-pin-layer-item=""
          style={{ position: "absolute", left: "50%", top: "50%", width: 24, height: 24 }}
        />
      </ZoomableImage>,
      { router: false },
    );
    const button = screen.getByTestId("pin-button");
    await expect.element(button).toBeInTheDocument();
    (button.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("100% zoom")).toBeInTheDocument();
  });

  it("zooms on Enter in the viewport itself", async () => {
    await using screen = await render(<Subject onPin={() => {}} />, { router: false });
    await expect.element(screen.getByTestId("pin-item")).toBeInTheDocument();
    const viewport = screen.getByRole("region");
    (viewport.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("200% zoom")).toBeInTheDocument();
  });
});
