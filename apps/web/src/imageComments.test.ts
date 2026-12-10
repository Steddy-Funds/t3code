import type { CommentedImage } from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { commentedImageKey, imageCommentSectionId, type ImageCommentThread } from "@t3tools/shared/reviewNote";
import { describe, expect, it } from "vite-plus/test";

import {
  commentedImageSource,
  pendingPinNumber,
  pinFollowUpComment,
  pinReviewComment,
  type CommentedImageGroup,
  type PendingImagePin,
} from "./imageComments";

const image: CommentedImage = { source: "file", path: "docs/mock.png" };
const pending = (id: string, overrides: Partial<PendingImagePin> = {}): PendingImagePin => ({
  id,
  image,
  name: "mock.png",
  x: 0.25,
  y: 0.5,
  text: "  Make this bigger.  ",
  ...overrides,
});

describe("pinReviewComment", () => {
  it("becomes a review comment on the image, not on lines", () => {
    const comment = pinReviewComment({ pin: pending("pin_1"), number: 3 });
    expect(comment).toMatchObject({
      id: "pin_1",
      sectionId: imageCommentSectionId(image),
      rangeLabel: "pin 3",
      filePath: "mock.png",
      diff: "",
      text: "Make this bigger.",
      image: { image, name: "mock.png", x: 0.25, y: 0.5, pin: 3 },
    });
    expect(comment.image).not.toHaveProperty("markedContextId");
  });

  it("clamps the point to the image", () => {
    const { image: anchor } = pinReviewComment({
      pin: pending("pin_1", { x: -0.2, y: 1.4 }),
      number: 1,
    });
    expect([anchor?.x, anchor?.y]).toEqual([0, 1]);
  });

  it("names the marked copy by its kind-scoped context id, only when given", () => {
    const { image: anchor } = pinReviewComment({
      pin: pending("pin_1"),
      number: 1,
      markedContextId: "marked_1",
    });
    expect(anchor?.markedContextId).toBe(toKindScopedComposerContextId("image", "marked_1"));
  });
});

describe("pinFollowUpComment", () => {
  it("answers under the pin's thread, with its anchor but not its marked copy", () => {
    const thread: ImageCommentThread = {
      kind: "image_comment_thread",
      id: "pin_1",
      sectionId: "review-file-thread:pin_1",
      imageKey: commentedImageKey(image),
      anchor: {
        image,
        name: "mock.png",
        x: 0.25,
        y: 0.5,
        pin: 2,
        markedContextId: toKindScopedComposerContextId("image", "marked_1"),
      },
      comment: "Make this bigger.",
    };
    const comment = pinFollowUpComment({ id: "follow_1", thread, text: "  And the label.  " });
    expect(comment).toMatchObject({
      id: "follow_1",
      sectionId: "review-file-thread:pin_1",
      rangeLabel: "pin 2",
      filePath: "mock.png",
      diff: "",
      text: "And the label.",
      image: { image, name: "mock.png", x: 0.25, y: 0.5, pin: 2 },
    });
    expect(comment.image).not.toHaveProperty("markedContextId");
  });
});

describe("pendingPinNumber", () => {
  it("numbers pending pins after the image's sent pins, in the order written", () => {
    const group: CommentedImageGroup = {
      imageKey: commentedImageKey(image),
      image,
      name: "mock.png",
      sent: [{ id: "a" }, { id: "b" }] as unknown as CommentedImageGroup["sent"],
      pending: [pending("c"), pending("d"), pending("e")],
    };
    expect(["c", "d", "e"].map((id) => pendingPinNumber(group, id))).toEqual([3, 4, 5]);
  });
});

describe("commentedImageSource", () => {
  it("reads an attachment as an asset resource", () => {
    expect(commentedImageSource({ source: "attachment", attachmentId: "att_1" }, {})).toEqual({
      resource: { _tag: "attachment", attachmentId: "att_1" },
    });
  });

  it("reads an https url directly", () => {
    expect(
      commentedImageSource({ source: "url", url: "https://example.com/mock.png" }, {}),
    ).toEqual({ url: "https://example.com/mock.png" });
  });

  it("has nothing to read for a tool output", () => {
    expect(
      commentedImageSource(
        { source: "tool-output", itemId: "item_1" as never, index: 0 },
        {},
      ),
    ).toBeNull();
  });
});
