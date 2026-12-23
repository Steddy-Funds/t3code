import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { reviewThreadSectionId } from "@t3tools/shared/reviewNote";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import {
  IMAGE_COMMENTS_DEBOUNCE_MS,
  pinReviewComment,
  type SendReviewComments,
} from "../../imageComments";
import { reviewCommentContextRecord } from "../../lib/composerContextRecords";
import { environmentThreadDetails } from "../../state/threads";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import { ImageCommentsProvider } from "./imageComments/ImageCommentsContext";
import { ThreadImagesPanel } from "./imageComments/ThreadImagesPanel";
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
  it("leaves the sending window's deadline alone and recovers if that window goes away", async () => {
    const threadRef = {
      environmentId: EnvironmentId.make("image-env"),
      threadId: ThreadId.make("image-lock"),
    };
    const key = `t3code.pendingImagePins:${threadRef.environmentId}:${threadRef.threadId}`;
    const send = vi.fn<SendReviewComments>().mockResolvedValue({ status: "dispatched" });
    const pin = {
      id: "a",
      image: { source: "tool-output", itemId: "image-output", index: 0 },
      name: "mock.png",
      x: 0.8,
      y: 0.5,
      text: "Original note",
    };
    using _storage = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(key);
        localStorage.removeItem(`${key}:deadline`);
      },
    };
    localStorage.setItem(key, JSON.stringify([pin]));
    using _timers = fakeTimers();
    await using _screen = await render(
      <ImageCommentsProvider binding={{ threadRef, workspaceRoot: undefined, send }}>
        {null}
      </ImageCommentsProvider>,
    );
    const deadline = localStorage.getItem(`${key}:deadline`);
    await navigator.locks.request(key, async () => {
      await act(async () => {
        vi.advanceTimersByTime(IMAGE_COMMENTS_DEBOUNCE_MS);
        await navigator.locks.query();
      });
      expect(send).not.toHaveBeenCalled();
      expect(localStorage.getItem(`${key}:deadline`)).toBe(deadline);
    });
    await act(async () => {
      vi.advanceTimersByTime(IMAGE_COMMENTS_DEBOUNCE_MS);
      await navigator.locks.request(key, () => {});
    });
    expect(send).toHaveBeenCalledOnce();
    expect(localStorage.getItem(key)).toBe("[]");
  });

  it("posts edits and replies together only after the viewer and panel have gone quiet", async () => {
    const image = {
      source: "tool-output" as const,
      itemId: TurnItemId.make("image-output"),
      index: 0,
    };
    const threadRef = {
      environmentId: EnvironmentId.make("image-env"),
      threadId: ThreadId.make("image-test"),
    };
    const key = `t3code.pendingImagePins:${threadRef.environmentId}:${threadRef.threadId}`;
    const send = vi.fn<SendReviewComments>().mockResolvedValue({ status: "dispatched" });
    const binding = { threadRef, workspaceRoot: undefined, send };
    const pin = { id: "original", image, name: "mock.png", x: 0.8, y: 0.5, text: "Original note" };
    const original = reviewCommentContextRecord(pinReviewComment({ pin, number: 1 }));
    const rows = [{ item: { type: "user_message", context: { records: [original] } } }];
    const surface = (children: React.ReactNode) => (
      <RegistryProvider
        initialValues={[[environmentThreadDetails.quietVisibleTurnItemsAtom(threadRef), rows]]}
      >
        <ImageCommentsProvider binding={binding}>{children}</ImageCommentsProvider>
      </RegistryProvider>
    );
    const preview = {
      index: 0,
      images: [
        { name: "mock.png", src: SRC, commentImage: image },
        { name: "other.png", src: SRC, commentImage: { ...image, index: 1 } },
      ],
    };
    using _storage = { [Symbol.dispose]: () => localStorage.removeItem(key) };
    // The tab reloaded after the server recorded this pin, before the browser cleared it.
    localStorage.setItem(key, JSON.stringify([pin]));
    await using screen = await render(
      surface(<ExpandedImageDialog preview={preview} onClose={vi.fn()} />),
    );
    using _timers = fakeTimers();
    const advance = async (ms: number) => {
      await act(async () => {
        vi.advanceTimersByTime(ms);
        await navigator.locks.request(key, () => {});
      });
    };
    const stillReviewing = async () => {
      await advance(30_000);
      expect(send).not.toHaveBeenCalled();
    };
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const editor = page.getByRole("textbox");
    await expect.element(button("Pin 1: Original note")).toBeVisible();
    expect(localStorage.getItem(key)).toBe("[]");
    const photo = page.getByRole("img", { name: "mock.png" });
    await photo.click({ position: { x: 24, y: 24 } });
    await editor.fill("New note");
    await button("Post").click();
    await stillReviewing();
    await button("Zoom in").click();
    await stillReviewing();
    photo.element().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1 }));
    await stillReviewing();
    photo.element().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 12 }));
    await stillReviewing();
    await button("Next media").click();
    await stillReviewing();
    await page.getByRole("img", { name: "other.png" }).click({ position: { x: 48, y: 48 } });
    await editor.fill("Remove this one");
    await button("Post").click();
    await stillReviewing();
    await button("Pin 1: Remove this one").click();
    await stillReviewing();
    await button("Delete pin").click();
    await stillReviewing();
    await button("Previous media").click();
    await button("Pin 2: New note").click();
    await stillReviewing();
    await editor.fill("  ");
    await expect.element(button("Done")).toBeDisabled();
    await editor.fill("Revised note");
    await stillReviewing();
    await button("Done").click();
    await stillReviewing();
    await screen.rerender(surface(<ThreadImagesPanel />));
    await stillReviewing();
    screen.getByText("mock.png").element().dispatchEvent(new Event("scroll"));
    await stillReviewing();
    await screen.getByText("mock.png").click();
    await stillReviewing();
    await button("Pin 1: Original note").click();
    await stillReviewing();
    await editor.fill("Follow-up");
    await stillReviewing();
    await button("Reply").click();
    await expect.element(screen.getByText("Follow-up")).toBeVisible();
    await stillReviewing();
    await screen.rerender(surface(null));
    await advance(IMAGE_COMMENTS_DEBOUNCE_MS - 1);
    expect(send).not.toHaveBeenCalled();
    await advance(1);
    expect(send).toHaveBeenCalledOnce();
    const [comments, options] = send.mock.calls[0]!;
    expect(comments).toMatchObject([
      { text: "Revised note", image: { pin: 2, markedContextId: expect.any(String) } },
      {
        text: "Follow-up",
        sectionId: reviewThreadSectionId(original.contextId, "workspace"),
        image: { pin: 1 },
      },
    ]);
    expect(options?.images).toHaveLength(1);
    expect(options?.images?.[0]?.file.name).toBe("mock-pins.png");
    for (const attachment of options?.images ?? []) URL.revokeObjectURL(attachment.previewUrl);
    expect(localStorage.getItem(key)).toBe("[]");
  });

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
