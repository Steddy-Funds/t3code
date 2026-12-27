import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type CommentedImage,
  EnvironmentId,
  ImageCommentAnchor,
  ThreadId,
} from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import {
  commentedImageKey,
  imageCommentSectionId,
  type ImageCommentThread,
} from "@t3tools/shared/reviewNote";
import * as Schema from "effect/Schema";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "./hooks/useLocalStorage";
import {
  bindImageCommentBatch,
  commentedImageSource,
  IMAGE_COMMENTS_DEBOUNCE_MS,
  nextPinNumber,
  pendingPinNumber,
  pinFollowUpComment,
  pinReviewComment,
  planPinSend,
  sendPendingPins,
  touchImageComments,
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

describe("automatic image comments", () => {
  const idle = IMAGE_COMMENTS_DEBOUNCE_MS;
  const stored = Schema.Array(Schema.Unknown);
  const queue = (environment: string) => {
    const threadRef = {
      environmentId: EnvironmentId.make(environment),
      threadId: ThreadId.make("same-id"),
    };
    const key = `t3code.pendingImagePins:${scopedThreadKey(threadRef)}`;
    const send = vi.fn<SendReviewComments>().mockResolvedValue({ status: "dispatched" });
    const freshSrc = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
    const binding = { threadRef, send, freshSrc, groupOf: () => undefined };
    onTestFinished(() => {
      bindImageCommentBatch(binding, []);
      removeLocalStorageItem(key);
      removeLocalStorageItem(`${key}:deadline`);
      vi.useRealTimers();
    });
    return {
      key,
      threadRef,
      send,
      freshSrc,
      read: () => getLocalStorageItem(key, stored),
      touch: () => touchImageComments(key),
      bind: (items: Parameters<typeof bindImageCommentBatch>[1]) => {
        setLocalStorageItem(key, items, stored);
        bindImageCommentBatch(binding, items);
      },
    };
  };

  it("pauses a refused pin batch and sends only pending pins on an explicit signing retry", async () => {
    vi.useFakeTimers();
    const batch = queue("signing");
    batch.send.mockResolvedValueOnce({ status: "failed", reason: "locked", signingBlocked: true });
    batch.bind([pending("first")]);
    await vi.advanceTimersByTimeAsync(3 * idle);
    expect(batch.send).toHaveBeenCalledOnce();
    expect(batch.read()).toHaveLength(1);
    const retry = batch.send.mock.calls[0]![1]!.retrySigning!;
    retry(true);
    retry(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(batch.send).toHaveBeenCalledTimes(2);
    expect(batch.send.mock.calls[1]![1]?.sendUnsigned).toBe(true);
    expect(batch.freshSrc).toHaveBeenCalledTimes(2);
    expect(batch.read()).toEqual([]);
    retry(false);
    await vi.advanceTimersByTimeAsync(idle);
    expect(batch.send).toHaveBeenCalledTimes(2);
  });

  it("restarts the signed debounce after dismissing a blocked pin batch", async () => {
    vi.useFakeTimers();
    const batch = queue("dismissed");
    batch.send.mockResolvedValueOnce({ status: "failed", reason: "locked", signingBlocked: true });
    batch.bind([pending("first")]);
    await vi.advanceTimersByTimeAsync(2 * idle);
    expect(batch.send).toHaveBeenCalledOnce();
    const dismiss = batch.send.mock.calls[0]![1]!.dismissSigning!;
    dismiss();
    await vi.advanceTimersByTimeAsync(idle - 1);
    expect(batch.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(batch.send).toHaveBeenCalledTimes(2);
    expect(batch.send.mock.calls[1]![1]?.sendUnsigned).toBeUndefined();
    expect(batch.read()).toEqual([]);
    dismiss();
    await vi.advanceTimersByTimeAsync(idle);
    expect(batch.send).toHaveBeenCalledTimes(2);
  });

  it("does not let a stale unsigned retry authorize edited pins", async () => {
    vi.useFakeTimers();
    const batch = queue("changed");
    batch.send.mockResolvedValueOnce({ status: "failed", reason: "locked", signingBlocked: true });
    batch.bind([pending("first")]);
    await vi.advanceTimersByTimeAsync(idle);
    batch.bind([{ ...pending("first"), text: "changed" }]);
    batch.send.mock.calls[0]![1]!.retrySigning!(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(batch.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(idle);
    expect(batch.send.mock.calls[1]![1]?.sendUnsigned).toBeUndefined();
  });

  it("respects the last activity in another tab even if this tab's timer expires first", async () => {
    vi.useFakeTimers({ now: 0 });
    const batch = queue("second-tab");
    batch.bind([pending("a")]);
    expect(getLocalStorageItem(`${batch.key}:deadline`, Schema.Number)).toBe(idle);
    await vi.advanceTimersByTimeAsync(idle - 1);
    // A second window touched the same thread. The quiet tab has no local event to observe.
    setLocalStorageItem(`${batch.key}:deadline`, 2 * idle - 1, Schema.Number);
    await vi.advanceTimersByTimeAsync(idle - 1);
    expect(batch.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(batch.send).toHaveBeenCalledOnce();
    expect(getLocalStorageItem(`${batch.key}:deadline`, Schema.Number)).toBeNull();
  });

  it("resumes stored pins and replies, with separate idle deadlines even for equal thread ids", async () => {
    vi.useFakeTimers();
    const first = queue("one");
    const second = queue("two");
    const reply = { id: "reply", text: "And the label.", thread: sentThread(3) };
    first.bind([pending("a"), reply]);
    second.bind([reply]);
    await vi.advanceTimersByTimeAsync(idle - 1);
    first.touch();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).toHaveBeenCalledExactlyOnceWith([pinFollowUpComment(reply)], {
      images: [],
      keepOutOfDraft: true,
      threadRef: second.threadRef,
      retrySigning: expect.any(Function),
      dismissSigning: expect.any(Function),
    });
    expect(second.freshSrc).not.toHaveBeenCalled();
    first.bind([pending("a"), reply]);
    await vi.advanceTimersByTimeAsync(idle - 1);
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(first.send.mock.calls[0]![0].map((comment) => comment.id)).toEqual(["a", "reply"]);
    expect(first.send.mock.calls[0]![0][1]).toEqual(pinFollowUpComment(reply));
    expect(first.read()).toEqual([]);
  });

  it("keeps refused or thrown sends and never sends an in-flight pin twice", async () => {
    vi.useFakeTimers();
    const batch = queue("retry");
    const delivery = Promise.withResolvers<Awaited<ReturnType<SendReviewComments>>>();
    batch.send
      .mockResolvedValueOnce({ status: "refused", reason: "busy" })
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(delivery.promise);
    batch.bind([pending("a")]);
    await vi.advanceTimersByTimeAsync(2 * idle);
    expect(batch.send).toHaveBeenCalledTimes(2);
    expect(batch.read()).toEqual([pending("a")]);
    await vi.advanceTimersByTimeAsync(idle);
    batch.bind([pending("a"), pending("b")]);
    batch.touch();
    await vi.advanceTimersByTimeAsync(2 * idle);
    expect(batch.send).toHaveBeenCalledTimes(3);
    delivery.resolve({ status: "queued" });
    await vi.advanceTimersByTimeAsync(idle - 1);
    expect(batch.read()).toEqual([pending("b")]);
    expect(batch.send).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(batch.send.mock.calls[3]![0].map((comment) => comment.id)).toEqual(["b"]);
    expect(batch.read()).toEqual([]);
  });

  it("discards a stale marked copy when the user edits or deletes a pin during preparation", async () => {
    vi.useFakeTimers();
    const batch = queue("drawing");
    const drawing = Promise.withResolvers<string | null>();
    batch.freshSrc.mockReturnValueOnce(drawing.promise);
    batch.bind([pending("a"), pending("b")]);
    await vi.advanceTimersByTimeAsync(idle);
    expect(batch.freshSrc).toHaveBeenCalledOnce();
    batch.bind([pending("a", { text: "Updated" })]);
    batch.touch();
    drawing.resolve(null);
    await vi.advanceTimersByTimeAsync(idle - 1);
    expect(batch.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(batch.send.mock.calls[0]![0]).toMatchObject([{ id: "a", text: "Updated" }]);
    expect(batch.read()).toEqual([]);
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
