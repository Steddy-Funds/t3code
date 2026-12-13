import { type CommentedImage, ImageCommentAnchor } from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import {
  commentedImageKey,
  imageCommentSectionId,
  type ImageCommentThread,
} from "@t3tools/shared/reviewNote";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  commentedImageSource,
  nextPinNumber,
  pendingPinNumber,
  pinFollowUpComment,
  pinReviewComment,
  planPinSend,
  sendPendingPins,
  type CommentedImageGroup,
  type PendingImagePin,
  type SendReviewComments,
} from "./imageComments";

const decodeAnchor = Schema.decodeUnknownSync(ImageCommentAnchor);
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

const sentThread = (pin: number, source: CommentedImage = image): ImageCommentThread => ({
  kind: "image_comment_thread",
  id: `sent_${pin}`,
  sectionId: `review-file-thread:sent_${pin}`,
  imageKey: commentedImageKey(source),
  anchor: { image: source, name: "mock.png", x: 0.1, y: 0.1, pin },
  comment: "Sent.",
});
const groupOf = (
  sentPins: ReadonlyArray<number>,
  pendingPins: ReadonlyArray<PendingImagePin> = [],
  source: CommentedImage = image,
): CommentedImageGroup => ({
  imageKey: commentedImageKey(source),
  image: source,
  name: "mock.png",
  sent: sentPins.map((pin) => sentThread(pin, source)),
  pending: pendingPins,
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

  it("keeps a long name within the record's 255 characters, and names a blank one", () => {
    const long = pinReviewComment({ pin: pending("pin_1", { name: "n".repeat(300) }), number: 1 });
    expect(long.image?.name.length).toBeLessThanOrEqual(255);
    expect(long.filePath.length).toBeLessThanOrEqual(255);
    expect(decodeAnchor(long.image)).toEqual(long.image);

    const blank = pinReviewComment({ pin: pending("pin_1", { name: "  \t " }), number: 1 });
    expect([blank.image?.name, blank.filePath]).toEqual(["image", "image"]);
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

describe("pending pin numbers", () => {
  it("count from the highest sent pin, not from how many were sent", () => {
    const group = groupOf([2], [pending("a")]);
    expect(pendingPinNumber(group, "a")).toBe(3);
  });

  it("number pending pins in the order written", () => {
    const group = groupOf([1, 2], [pending("c"), pending("d"), pending("e")]);
    expect(["c", "d", "e"].map((id) => pendingPinNumber(group, id))).toEqual([3, 4, 5]);
  });

  it("give a new pin the number after both", () => {
    expect(nextPinNumber(undefined)).toBe(1);
    expect(nextPinNumber(groupOf([1, 4], [pending("a")]))).toBe(6);
  });
});

describe("planPinSend", () => {
  const other: CommentedImage = { source: "url", url: "https://example.com/other.png" };

  it("numbers a pin the rendered group does not hold yet after the group's pending pins", () => {
    const rendered = groupOf([1], [pending("a")]);
    const plan = planPinSend(() => rendered, [pending("a"), pending("b")]);
    expect(plan).toHaveLength(1);
    expect(plan[0]!.numbered.map(({ pin, number }) => [pin.id, number])).toEqual([
      ["a", 2],
      ["b", 3],
    ]);
    expect(plan[0]!.numbered.map(({ number }) => number)).toEqual(
      plan[0]!.numbered.map(({ pin }) => pendingPinNumber(plan[0]!.group, pin.id)),
    );
  });

  it("starts an image the render has not seen at 1", () => {
    const plan = planPinSend(() => undefined, [pending("a"), pending("b")]);
    expect(plan[0]!.numbered.map(({ number }) => number)).toEqual([1, 2]);
  });

  it("plans each image on its own, and leaves out a pin with no words", () => {
    const plan = planPinSend(
      () => undefined,
      [
        pending("a"),
        pending("b", { image: other }),
        pending("blank", { text: "" }),
        pending("spaces", { text: " \n " }),
      ],
    );
    expect(
      plan.map(({ group, numbered }) => [group.imageKey, numbered.map(({ pin }) => pin.id)]),
    ).toEqual([
      [commentedImageKey(image), ["a"]],
      [commentedImageKey(other), ["b"]],
    ]);
  });
});

describe("sendPendingPins", () => {
  const threadRef = { environmentId: "env" as never, threadId: "thread" as never };
  const run = async (
    outcome: Awaited<ReturnType<SendReviewComments>>,
    pins: ReadonlyArray<PendingImagePin>,
    groups: (image: CommentedImage) => CommentedImageGroup | undefined = () => undefined,
  ) => {
    const send = vi.fn<SendReviewComments>(async () => outcome);
    const removePending = vi.fn();
    let ids = 0;
    const result = await sendPendingPins({
      pins,
      groupOf: groups,
      threadRef,
      send,
      freshSrc: async () => null,
      removePending,
      newId: () => `id${(ids += 1)}`,
    });
    return { send, removePending, result };
  };

  it.each([{ status: "dispatched" }, { status: "queued" }] as const)(
    "drops every sent pin from the pending store once the message is $status",
    async (outcome) => {
      const { send, removePending, result } = await run(outcome, [
        pending("a"),
        pending("b"),
        pending("blank", { text: "  " }),
      ]);
      expect(result).toEqual(outcome);
      expect(send).toHaveBeenCalledTimes(1);
      const [comments, options] = send.mock.calls[0]!;
      expect(comments.map((comment) => comment.id)).toEqual(["a", "b"]);
      expect(options).toMatchObject({ keepOutOfDraft: true, threadRef });
      expect(removePending).toHaveBeenCalledTimes(1);
      expect(removePending).toHaveBeenCalledWith(["a", "b"]);
    },
  );

  it.each([
    { status: "refused", reason: "No." },
    { status: "failed", reason: "Boom." },
  ] as const)("keeps the pins when the send is $status", async (outcome) => {
    const { send, removePending, result } = await run(outcome, [pending("a")]);
    expect(result).toEqual(outcome);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toMatchObject({ keepOutOfDraft: true, threadRef });
    expect(removePending).not.toHaveBeenCalled();
  });

  it("sends nothing when no pin has words", async () => {
    const { send, removePending, result } = await run({ status: "dispatched" }, [
      pending("a", { text: " " }),
    ]);
    expect(result).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(removePending).not.toHaveBeenCalled();
  });

  it("numbers a pin written this tick after the group's pending pins", async () => {
    // The rendered group holds one pending pin and one sent pin; "fresh" is not in it yet.
    const rendered = groupOf([1], [pending("old")]);
    const { send } = await run(
      { status: "dispatched" },
      [pending("old"), pending("fresh")],
      () => rendered,
    );
    const [comments] = send.mock.calls[0]!;
    expect(comments.map((comment) => [comment.id, comment.image?.pin])).toEqual([
      ["old", 2],
      ["fresh", 3],
    ]);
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
      commentedImageSource({ source: "tool-output", itemId: "item_1" as never, index: 0 }, {}),
    ).toBeNull();
  });

  it("keeps a # in a file anchor's path", () => {
    const source = commentedImageSource(
      { source: "file", path: "/w/mock#v2.png" },
      { threadId: "thread-1" as never, workspaceRoot: "/w" },
    );
    expect(source).toEqual({ resource: expect.objectContaining({ path: "/w/mock#v2.png" }) });
  });
});
