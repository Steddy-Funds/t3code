import {
  MAIL_REPLY_MAX_COMMENTS,
  MailDetail,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  filesWithoutMarkedCopies,
  mailPictures,
  mailPinsOn,
  withMailCommentsBack,
  withMailPin,
  withoutMailComments,
} from "./mailPins.ts";

const picture = (name: string, mobile?: string) => ({
  sha256: "a".repeat(64),
  name,
  mimeType: "image/png",
  bytes: 10,
  state: "here",
  ...(mobile === undefined ? {} : { mobile }),
});

const decodeMessages = Schema.decodeUnknownSync(MailDetail.fields.messages);

const at = "2026-12-25T20:00:00.000Z";

const conversation: ReadonlyArray<MailMessageView> = decodeMessages([
  {
    id: "3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f",
    seq: 1,
    at,
    by: "agent",
    body: "Look at these",
    files: [picture("cart.png", "cart-mobile.png"), picture("cart-mobile.png")],
  },
  {
    id: "7a1c9d2e-8b3f-4e5a-8c6d-2f3e4a5b6c7d",
    seq: 2,
    at,
    by: "user",
    lastSeen: 1,
    surface: "web",
    delivery: { reached: "not_yet" },
    reply: {
      text: "",
      answers: {},
      comments: [
        {
          id: "sent",
          seq: 1,
          text: "Sent before",
          on: { what: "picture", file: "cart.png", x: 0.1, y: 0.1, pin: 1 },
        },
      ],
      files: [],
    },
  },
]);

const empty: MailReply = { text: "", answers: {}, comments: [], files: [] };

const pinned = (reply: MailReply, id: string, file = "cart.png") =>
  withMailPin(conversation, reply, { id, seq: 1, file, x: 0.5, y: 0.25, text: `Note ${id}` });

const numbers = ({ comments }: MailReply) =>
  comments.map(({ id, on }) => [id, on.what === "picture" ? on.pin : null]);

describe("mailPictures", () => {
  it.each([
    ["a pair", [picture("a", "b"), picture("b")], ["a+b"]],
    ["two that name each other", [picture("a", "b"), picture("b", "a")], ["a+b"]],
    ["two that share one", [picture("a", "c"), picture("b", "c"), picture("c")], ["a+c", "b"]],
    ["a missing one", [picture("a", "gone")], ["a"]],
  ])("shows every picture exactly once: %s", (_, files, shown) => {
    expect(
      mailPictures(files as never).map(({ file, mobile }) =>
        mobile === undefined ? file.name : `${file.name}+${mobile.name}`,
      ),
    ).toEqual(shown);
  });
});

describe("the pins in a mail's reply", () => {
  it("numbers go on after the pins already sent, for each picture by itself", () => {
    const three = pinned(pinned(pinned(empty, "a"), "b"), "c", "cart-mobile.png");
    expect(numbers(three)).toEqual([
      ["a", 2],
      ["b", 3],
      ["c", 1],
    ]);
    const without = withoutMailComments(conversation, three, ["a"]);
    expect(numbers(without)).toEqual([
      ["b", 2],
      ["c", 1],
    ]);
    expect(
      numbers(withMailCommentsBack(conversation, without, three.comments.slice(0, 1))),
    ).toEqual(numbers(three));
    expect(mailPinsOn(conversation, three.comments, { seq: 1, file: "cart.png" })).toMatchObject({
      sent: [{ id: "sent", pin: 1 }],
      waiting: [{ id: "a" }, { id: "b" }],
    });
  });

  it("a comment that was already sent can't come back into the reply", () => {
    expect(pinned(empty, "sent")).toBe(empty);
    const sent = pinned(empty, "a").comments.map((comment) => ({ ...comment, id: "sent" }));
    expect(withMailCommentsBack(conversation, empty, sent).comments).toEqual([]);
  });

  it("a changed pin takes the marked copies off the reply and leaves the user's own files", () => {
    const { state: _state, ...own } = picture("own.png");
    const marked = { ...own, name: "cart-pins.png" };
    const [comment] = pinned(empty, "a").comments;
    const reply = {
      ...empty,
      comments: [{ ...comment, on: { ...comment?.on, marked: marked.name } }],
      files: [own, marked],
    } as unknown as MailReply;
    expect(filesWithoutMarkedCopies(reply)).toEqual([own]);
    const changed = pinned(reply, "a");
    expect(changed.files).toEqual([own]);
    expect(changed.comments[0]?.on).not.toHaveProperty("marked");
  });

  it("a full reply keeps its comments, and one of them can still be changed", () => {
    const full = Array.from({ length: MAIL_REPLY_MAX_COMMENTS }, (_, index) => `${index}`).reduce(
      (reply, id) => pinned(reply, id),
      empty,
    );
    expect(pinned(full, "one more")).toBe(full);
    const changed = withMailPin(conversation, full, {
      id: "5",
      seq: 1,
      file: "cart.png",
      x: 0,
      y: 0,
      text: "Changed",
    });
    expect(changed.comments).toHaveLength(MAIL_REPLY_MAX_COMMENTS);
    expect(changed.comments[5]?.text).toBe("Changed");
  });
});
