import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  EnvironmentId,
  MailFile,
  MailId,
  MailMessageId,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { assetEnvironment } from "~/state/assets";
import { environmentSession } from "~/state/session";

import { render } from "../../../test/render";
import { MailCommentStrip } from "./MailCommentStrip";
import { MailPinsProvider, useMailPins } from "./MailPins";
import { MailText } from "./MailText";
import { MailTextCommentsProvider } from "./MailTextComments";

const environmentId = EnvironmentId.make("mail-env");
const mailId = MailId.make("3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f");

const pictureUrl = (width: number, height: number) => {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#dbeafe";
  context.fillRect(0, 0, width, height);
  return canvas.toDataURL("image/png");
};

const file = (sha256: string | undefined, name: string, caption: string, mobile?: string) => ({
  sha256,
  name,
  caption,
  mimeType: "image/png",
  bytes: 10,
  state: "here",
  ...(mobile === undefined ? {} : { mobile }),
});

const hashes = ["a", "b", "c"].map((digit) => MailFile.fields.sha256.make(digit.repeat(64)));

const messages = [
  {
    id: "agent-1",
    seq: 1,
    at: "2026-12-25T20:00:00.000Z",
    by: "agent",
    body: "Look",
    files: [
      file(hashes[0], "cart.png", "Cart", "cart-mobile.png"),
      file(hashes[1], "cart-mobile.png", "Cart on a phone"),
      file(hashes[2], "empty.png", "Empty"),
    ],
  },
] as unknown as ReadonlyArray<MailMessageView>;

function OpenFirst() {
  const { open } = useMailPins();
  return <button onClick={() => open(1, "cart.png")}>Open the first picture</button>;
}

type ChangeReply = (update: (reply: MailReply) => MailReply) => void;

function Subject({
  onReply,
}: {
  onReply: (reply: MailReply, changeElsewhere: ChangeReply) => void;
}) {
  const [reply, setReply] = useState<MailReply>({ text: "", answers: {}, comments: [], files: [] });
  onReply(reply, setReply);
  return (
    <MailPinsProvider
      mailRef={{ environmentId, mailId }}
      machine="Laptop"
      messages={messages}
      comments={reply.comments}
      canComment
      onChange={(update) => {
        setReply(update);
        return true;
      }}
    >
      <OpenFirst />
      <MailCommentStrip />
    </MailPinsProvider>
  );
}

function connectMail() {
  const connection = Atom.make(
    Option.some({
      environmentId,
      label: "Mail",
      httpBaseUrl: location.origin,
      socketUrl: "",
      httpAuthorization: null,
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Mail",
        httpBaseUrl: location.origin,
        wsBaseUrl: location.origin,
      }),
    }),
  );
  return vi.spyOn(environmentSession, "preparedConnectionValueAtom").mockReturnValue(connection);
}

it("requests all 80 thumbnails and no original until a picture is opened", async ({ annotate }) => {
  await page.viewport(1600, 1200);
  const numbers = Array.from({ length: 80 }, (_, i) => String(i + 1).padStart(2, "0"));
  const message: AgentMailMessage = {
    id: MailMessageId.make("bb37bc89-a392-4cf3-a4bb-e35a209e6d34"),
    seq: 1,
    at: "2026-12-25T20:00:00.000Z",
    by: "agent",
    body: "Gallery",
    files: numbers.map((number) => ({
      sha256: MailFile.fields.sha256.make(number.padStart(64, "0")),
      name: `${number}.png`,
      mimeType: "image/png",
      bytes: 100,
      state: "here",
    })),
  };
  using _connection = connectMail();
  const address = Atom.family((relativeUrl: string) =>
    Atom.make(AsyncResult.success({ relativeUrl, expiresAt: 4_000_000_000_000 })),
  );
  using _addresses = vi
    .spyOn(assetEnvironment, "createUrl")
    .mockImplementation(({ input: { resource } }) => {
      if (resource._tag !== "mail-file") throw new Error(resource._tag);
      const key = `${resource.variant ?? "original"}-${resource.sha256.slice(-2)}`;
      return address(`/favicon-32x32.png?mail-picture=${key}`);
    });
  performance.clearResourceTimings();
  const requests = () =>
    performance
      .getEntriesByType("resource")
      .flatMap(({ name }) => new URL(name).searchParams.getAll("mail-picture"))
      .sort();
  await using screen = await render(
    <MailPinsProvider
      mailRef={{ environmentId, mailId }}
      machine="Laptop"
      messages={[message]}
      comments={[]}
      canComment
      onChange={() => true}
    >
      <MailTextCommentsProvider messages={[message]} comments={[]} onChange={() => true}>
        <MailText environmentId={environmentId} message={message} />
      </MailTextCommentsProvider>
    </MailPinsProvider>,
  );
  const thumbnails = numbers.map((number) => `thumbnail-${number}`);
  await expect.poll(requests).toEqual(thumbnails);
  await annotate(`Before opening: ${requests().join(", ")}`);
  await screen.getByRole("button", { name: "Open 01.png", exact: true }).click();
  await expect.poll(requests).toEqual(["original-01", ...thumbnails]);
  await annotate(`After opening: ${requests().join(", ")}`);
});

it("collects pins from both sides of a pair and across pictures into the reply", async () => {
  await page.viewport(1280, 800);
  const desktop = Atom.make(
    AsyncResult.success({ relativeUrl: pictureUrl(1440, 900), expiresAt: 4_000_000_000_000 }),
  );
  const mobile = Atom.make(
    AsyncResult.success({ relativeUrl: pictureUrl(390, 844), expiresAt: 4_000_000_000_000 }),
  );
  using _connection = connectMail();
  using _addresses = vi
    .spyOn(assetEnvironment, "createUrl")
    .mockImplementation(({ input: { resource } }) =>
      resource._tag === "mail-file" && resource.sha256 === hashes[1] ? mobile : desktop,
    );
  const onReply = vi.fn<(reply: MailReply, changeElsewhere: ChangeReply) => void>();
  await using screen = await render(<Subject onReply={onReply} />);
  const comments = () =>
    onReply.mock.lastCall?.[0].comments.map(({ text, on }) => [
      on.what === "picture" ? on.file : null,
      text,
    ]);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const photo = (name: string) => page.getByRole("img", { name, exact: true });
  const editor = page.getByRole("textbox");

  await screen.getByText("Open the first picture").click();
  await expect.element(photo("Cart")).toBeVisible();
  await photo("Cart (Mobile)").click({ position: { x: 24, y: 24 } });
  await editor.fill("Too narrow");
  await button("Save comment").click();
  await expect.element(editor).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");

  await photo("Empty").click({ position: { x: 24, y: 24 } });
  await editor.fill("Say what to do next");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(editor).toHaveValue("Say what to do next");
  await button("Next picture").click();
  await expect.element(photo("Cart")).toBeVisible();
  const both = [
    ["cart-mobile.png", "Too narrow"],
    ["empty.png", "Say what to do next"],
  ];
  expect(comments()).toEqual(both);

  await photo("Cart").click({ position: { x: 24, y: 24 } });
  await editor.fill("Dropped");
  await userEvent.keyboard("{Escape}");
  await expect.element(editor).not.toBeInTheDocument();
  await expect.element(photo("Cart")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(photo("Cart")).not.toBeInTheDocument();
  expect(comments()).toEqual(both);

  await screen.getByText("Say what to do next").click();
  await expect.element(editor).toHaveValue("Say what to do next");
  await button("Delete pin").click();
  expect(comments()).toEqual(both.slice(0, 1));

  await photo("Empty").click({ position: { x: 200, y: 200 } });
  await editor.fill("Gone on another device");
  await button("Save comment").click();
  await expect.element(editor).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await screen.getByText("Gone on another device").click();
  await expect.element(editor).toHaveValue("Gone on another device");
  onReply.mock.lastCall?.[1]((reply) => ({ ...reply, comments: reply.comments.slice(0, 1) }));
  await expect.poll(comments).toEqual(both.slice(0, 1));
  await button("Close picture").click();
  await expect.element(editor).not.toBeInTheDocument();
  expect(comments()).toEqual(both.slice(0, 1));
});
