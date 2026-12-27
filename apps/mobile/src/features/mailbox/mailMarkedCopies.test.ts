import { type CommentedMailPicture, withMailPin } from "@t3tools/client-runtime/mail-pins";
import {
  type MailFile,
  type MailMessageView,
  type MailReply,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  attachMobileMarkedCopies,
  type DrawnMarkedCopy,
  isMailFileIntegrityError,
  type LocalMailUploadFile,
  mailFileIntegrityError,
} from "./attachMobileMarkedCopies";

const mailFile = (name: string, more: object = {}) =>
  ({ sha256: name, name, mimeType: "image/png", bytes: 10, ...more }) as unknown as MailFile;

const messages = [
  {
    id: "agent-1",
    seq: 1,
    at: "2026-12-25T20:00:00.000Z",
    by: "agent",
    body: "Look",
    files: [
      mailFile("cart.png", { mobile: "cart-mobile.png", state: "here" }),
      mailFile("cart-mobile.png", { state: "here" }),
      mailFile("late.png", { state: "arriving" }),
    ],
  },
] as unknown as ReadonlyArray<MailMessageView>;

const replyOn = (files: ReadonlyArray<string>, attached: ReadonlyArray<MailFile> = []) =>
  files.reduce<MailReply>(
    (reply, file, index) =>
      withMailPin(messages, reply, { id: `${index}`, seq: 1, file, x: 0.5, y: 0.5, text: file }),
    { text: "", answers: {}, comments: [], files: attached },
  );

const drawn = (file: string, cleanup?: () => void): DrawnMarkedCopy => ({
  uri: `file:///cache/${file}`,
  name: file.replace(".png", "-pins.png"),
  mimeType: "image/png",
  sizeBytes: 10,
  ...(cleanup ? { cleanup } : {}),
});

const draw = async ({ file }: CommentedMailPicture) => drawn(file);
const upload = async (file: LocalMailUploadFile) => mailFile(file.name);
const open = () => new AbortController().signal;

const marks = ({ comments }: MailReply) =>
  comments.map(({ text, on }) => [text, on.what === "picture" ? on.marked : null]);

describe("attachMobileMarkedCopies", () => {
  it("gives desktop and mobile pins their own marked copies and rebuilds cleanly on retry", async () => {
    const cleanups = vi.fn();
    const drawWithCleanup = async ({ file }: CommentedMailPicture) => drawn(file, cleanups);
    const reply = replyOn(["cart-mobile.png", "cart.png", "cart-mobile.png"]);
    const once = await attachMobileMarkedCopies(
      messages,
      reply,
      { draw: drawWithCleanup, upload },
      open(),
    );
    const drawAgain = vi.fn(draw);
    const twice = await attachMobileMarkedCopies(
      messages,
      once,
      { draw: drawAgain, upload },
      open(),
    );
    for (const sent of [once, twice]) {
      expect(marks(sent)).toEqual([
        ["cart-mobile.png", "cart-mobile-pins.png"],
        ["cart.png", "cart-pins.png"],
        ["cart-mobile.png", "cart-mobile-pins.png"],
      ]);
      expect(sent.files.map(({ name }) => name)).toEqual(["cart-mobile-pins.png", "cart-pins.png"]);
    }
    expect(drawAgain).toHaveBeenCalledTimes(2);
    expect(cleanups).toHaveBeenCalledTimes(2);
  });

  it("keeps a user file that collides with a marked copy name", async () => {
    const own = mailFile("cart-pins.png");
    const sent = await attachMobileMarkedCopies(
      messages,
      replyOn(["cart.png"], [own]),
      { draw, upload },
      open(),
    );
    expect(sent.files.map(({ name }) => name)).toEqual(["cart-pins.png", "cart-pins-2.png"]);
    expect(marks(sent)).toEqual([["cart.png", "cart-pins-2.png"]]);
  });

  it("falls back to words without a marked copy when native draw, room, upload or timeout fails", async () => {
    const full = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
      mailFile(`own-${index}.png`),
    );
    const all = replyOn(["cart.png", "cart-mobile.png", "late.png"], full);
    const noRoom = await attachMobileMarkedCopies(messages, all, { draw, upload }, open());
    expect(noRoom.files).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    expect(marks(noRoom)).toEqual([
      ["cart.png", "cart-pins.png"],
      ["cart-mobile.png", undefined],
      ["late.png", undefined],
    ]);

    const some = replyOn(["cart.png", "cart-mobile.png"]);
    const noNative = await attachMobileMarkedCopies(
      messages,
      some,
      { draw: async () => null, upload },
      open(),
    );
    expect(marks(noNative)).toEqual([
      ["cart.png", undefined],
      ["cart-mobile.png", undefined],
    ]);

    const failing = {
      draw,
      upload: (file: LocalMailUploadFile) =>
        file.name === "cart-pins.png" ? Promise.reject(new Error("offline")) : upload(file),
    };
    const partly = await attachMobileMarkedCopies(messages, some, failing, open());
    expect(marks(partly)).toEqual([
      ["cart.png", undefined],
      ["cart-mobile.png", "cart-mobile-pins.png"],
    ]);

    const stuck = { draw, upload: () => new Promise<MailFile>(() => {}) };
    const stop = new AbortController();
    const waiting = attachMobileMarkedCopies(messages, some, stuck, stop.signal);
    stop.abort();
    expect(await waiting).toEqual(some);

    const integrityFailing = {
      draw,
      upload: () =>
        Promise.reject(mailFileIntegrityError("The file changed before it could be signed.")),
    };
    await expect(
      attachMobileMarkedCopies(messages, some, integrityFailing, open()),
    ).rejects.toSatisfy(isMailFileIntegrityError);
  });
});
