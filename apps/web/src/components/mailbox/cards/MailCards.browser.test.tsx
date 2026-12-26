import { RegistryContext } from "@effect/atom-react";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  MailDetail,
  MailFile,
  MailId,
  type MailReply,
  mailReplyProblem,
} from "@t3tools/contracts";
import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { assetEnvironment } from "~/state/assets";
import { mailboxEnvironment } from "~/state/mailbox";
import { environmentSession } from "~/state/session";

import { render } from "../../../../test/render";
import { MailCommentStrip } from "../MailCommentStrip";
import { MailPinsProvider } from "../MailPins";
import { MailQuestions } from "../MailQuestions";
import { MailText } from "../MailText";
import { MailTextCommentsProvider } from "../MailTextComments";
import type { MailReplyControl } from "../useMailReply";
import { MailCardWorkspaceView } from "./MailCardFullView";
import { MailCardsProvider } from "./MailCardsContext";

const environmentId = EnvironmentId.make("mail-env");
const mailId = MailId.make("3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f");

const pictureUrl = (fill: string) => {
  const canvas = document.createElement("canvas");
  canvas.width = 400;
  canvas.height = 240;
  const context = canvas.getContext("2d")!;
  context.fillStyle = fill;
  context.fillRect(0, 0, 400, 240);
  return canvas.toDataURL("image/png");
};

const hash = (digit: string) => MailFile.fields.sha256.make(digit.repeat(64));
const hashes = {
  screenA: hash("a"),
  screenB: hash("b"),
  beforeImg: hash("c"),
  afterImg: hash("d"),
  specDoc: hash("e"),
};

const mail = Schema.decodeSync(MailDetail)({
  id: mailId,
  revision: 1,
  kind: "decision",
  title: "Release v1.11.1 to staging?",
  originalTitle: "Release v1.11.1 to staging?",
  sentAt: "2026-12-25T20:00:00.000Z",
  status: { state: "open" },
  opened: true,
  questionCount: 0,
  fileCount: 6,
  origin: {
    arrivedOver: { via: "this_machine", machine: "Laptop" },
    claimed: {
      environmentId,
      machine: "Laptop",
      origin: "internal",
      thread: { threadId: "thread:release", title: "Release" },
    },
  },
  written: {
    title: "Release v1.11.1 to staging?",
    message:
      "Verified [14 contract checks](card:checks), [2 checkout screens](card:screens), [before and after](card:diff), [invoice export spec](card:spec), [checkout flow](card:flow), and [missing card](card:unknown).",
    writtenBy: "gemini-4-neon",
    previews: {
      checks: [
        "Retries (6): duplicate Stripe events deduped.",
        "Idempotency (5): bursts write 1 row.",
      ],
    },
  },
  messages: [
    {
      id: "4f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: "Original body",
      cards: {
        checks: {
          title: "14 contract checks",
          preview: {
            show: "bullets",
            bullets: ["Agent bullet"],
            badge: "13 / 14 passed",
            note: "v1.11.1 · staging snapshot",
          },
          full: {
            preset: "results",
            rows: [
              {
                id: "retry",
                title: "Out-of-order retry after partial write",
                state: "failed",
                group: "Retries",
                note: "38 ms",
                detail: "dedupe_key = evt_994a",
              },
              {
                id: "burst",
                title: "Concurrent webhook burst",
                state: "passed",
                group: "Idempotency",
                note: "52 ms",
              },
            ],
          },
        },
        screens: {
          title: "Checkout screens",
          preview: {
            show: "pictures",
            pictures: ["screen-a.png", "screen-b.png"],
            note: "Empty state and pay sheet",
          },
          full: {
            preset: "gallery",
            pictures: ["screen-a.png", "screen-b.png"],
          },
        },
        diff: {
          title: "Checkout before and after",
          preview: {
            show: "pictures",
            pictures: ["before.png", "after.png"],
          },
          full: {
            preset: "before_after",
            pairs: [{ title: "Cart header", before: "before.png", after: "after.png" }],
          },
        },
        flow: {
          title: "Checkout review",
          preview: { show: "drawing", html: "flow.html", note: "Checkout walkthrough" },
          full: { preset: "html", file: "flow.html" },
        },
        spec: {
          title: "Invoice export spec",
          preview: {
            show: "bullets",
            bullets: ["UTF-8 BOM and RFC 4180 quoting."],
          },
          full: {
            preset: "document",
            file: "spec.md",
          },
        },
      },
      files: [
        {
          sha256: hashes.screenA,
          name: "screen-a.png",
          caption: "Checkout empty",
          mimeType: "image/png",
          bytes: 10,
          state: "here",
        },
        {
          sha256: hashes.screenB,
          name: "screen-b.png",
          caption: "Mobile pay sheet",
          mimeType: "image/png",
          bytes: 10,
          state: "here",
        },
        {
          sha256: hashes.beforeImg,
          name: "before.png",
          caption: "Before cart",
          mimeType: "image/png",
          bytes: 10,
          state: "here",
        },
        {
          sha256: hashes.afterImg,
          name: "after.png",
          caption: "After cart",
          mimeType: "image/png",
          bytes: 10,
          state: "here",
        },
        {
          sha256: hash("f"),
          name: "flow.html",
          mimeType: "text/html",
          bytes: 100,
          state: "here",
          page: { title: "Cart", height: 320 },
        },
        {
          sha256: hashes.specDoc,
          name: "spec.md",
          mimeType: "text/markdown",
          bytes: 40,
          state: "here",
        },
      ],
    },
  ],
  questions: [],
  combined: [],
  actions: [],
  panel: null,
  predictions: {},
  draft: null,
  about: [],
  closing: null,
});

const preparedConnection = Option.some({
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
});

function stubAssets() {
  const imgA = Atom.make(
    AsyncResult.success({ relativeUrl: pictureUrl("#dbeafe"), expiresAt: 4_000_000_000_000 }),
  );
  const imgB = Atom.make(
    AsyncResult.success({ relativeUrl: pictureUrl("#dcfce7"), expiresAt: 4_000_000_000_000 }),
  );
  const docAtom = Atom.make(
    AsyncResult.success({
      relativeUrl: `data:text/markdown;charset=utf-8,${encodeURIComponent("## 1. Encoding Rules\n\nPrepend UTF-8 BOM for Excel.")}`,
      expiresAt: 4_000_000_000_000,
    }),
  );
  const connection = Atom.make(preparedConnection);
  const spyConn = vi
    .spyOn(environmentSession, "preparedConnectionValueAtom")
    .mockReturnValue(connection);
  const spyAsset = vi
    .spyOn(assetEnvironment, "createUrl")
    .mockImplementation(({ input: { resource } }) => {
      if (resource._tag === "mail-file" && resource.sha256 === hashes.specDoc) return docAtom;
      if (resource._tag === "mail-file" && resource.sha256 === hashes.screenB) return imgB;
      return imgA;
    });
  return {
    [Symbol.dispose]() {
      spyAsset.mockRestore();
      spyConn.mockRestore();
    },
  };
}

function Subject({
  onReply,
  workspaceCardId,
}: {
  readonly onReply: (reply: MailReply) => void;
  readonly workspaceCardId?: string;
}) {
  const [reply, setReply] = useState<MailReply>({ text: "", answers: {}, comments: [], files: [] });
  onReply(reply);
  const first = mail.messages[0];
  if (first.by !== "agent") return null;
  const update = (change: (current: MailReply) => MailReply) => {
    setReply(change);
    return true;
  };
  return (
    <MailPinsProvider
      mailRef={{ environmentId, mailId }}
      machine="Laptop"
      messages={mail.messages}
      comments={reply.comments}
      canComment
      onChange={update}
    >
      <MailTextCommentsProvider
        environmentId={environmentId}
        mailId={mailId}
        messages={mail.messages}
        comments={reply.comments}
        canComment
        onChange={(change) => void update(change)}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId, mailId }}
          machine="Laptop"
          messages={mail.messages}
          comments={reply.comments}
          canComment
          onChange={update}
        >
          {workspaceCardId !== undefined ? (
            <MailCardWorkspaceView
              mail={mail}
              message={first}
              cardId={workspaceCardId}
              card={first.cards?.[workspaceCardId]}
            />
          ) : (
            <>
              <MailText
                environmentId={environmentId}
                message={first}
                text={mail.written?.message ?? first.body}
              />
              <MailCommentStrip />
            </>
          )}
        </MailCardsProvider>
      </MailTextCommentsProvider>
    </MailPinsProvider>
  );
}

it("previews cards on hover, opens modal results, gallery screen, before/after pins, and workspace route", async () => {
  await page.viewport(1280, 800);
  using _assets = stubAssets();
  const onReply = vi.fn<(reply: MailReply) => void>();
  await using screen = await render(<Subject onReply={onReply} />, {
    router: `/mailbox/${mailId}`,
  });

  await expect.element(screen.getByText("missing card")).toBeVisible();
  expect(screen.container.querySelector('[data-mail-card-link="unknown"]')).toBeNull();

  const checksLink = screen.getByRole("button", { name: "14 contract checks" });
  await checksLink.hover();
  await expect
    .element(page.getByText("Retries (6): duplicate Stripe events deduped."))
    .toBeVisible();
  await expect.element(page.getByText("13 / 14 passed")).toBeVisible();

  const specLink = screen.getByRole("button", { name: "invoice export spec" });
  await specLink.element().focus();
  await expect.element(page.getByText("UTF-8 BOM and RFC 4180 quoting.")).toBeVisible();

  await checksLink.click();
  await expect.element(page.getByRole("dialog", { name: "14 contract checks" })).toBeVisible();
  await page.getByRole("button", { name: "Failed 1" }).click();
  await expect.element(page.getByText("Concurrent webhook burst")).not.toBeInTheDocument();
  await page.getByRole("button", { name: /Out-of-order retry after partial write/ }).click();
  await expect.element(page.getByText("dedupe_key = evt_994a")).toBeVisible();
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.getByRole("textbox").fill("Extend dedupe window to 72h");
  await page.getByRole("button", { name: "Save comment", exact: true }).click();
  await expect.element(page.getByText("1 comment queued for reply")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect
    .element(page.getByRole("dialog", { name: "14 contract checks" }))
    .not.toBeInTheDocument();

  const replyAfterResults = onReply.mock.lastCall?.[0];
  expect(replyAfterResults?.comments).toMatchObject([
    {
      seq: 1,
      text: "Extend dedupe window to 72h",
      on: { what: "result", card: "checks", row: "retry" },
    },
  ]);
  expect(mailReplyProblem(mail.messages, replyAfterResults!)).toBeNull();

  await screen.getByText("Extend dedupe window to 72h").click();
  await expect.element(page.getByRole("dialog", { name: "14 contract checks" })).toBeVisible();
  await expect.element(page.getByText("dedupe_key = evt_994a")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("dialog", { name: "14 contract checks" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "2 checkout screens" }).click();
  await expect.element(page.getByRole("img", { name: "Checkout empty" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("img", { name: "Checkout empty" })).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "before and after" }).click();
  await expect.element(page.getByText("Cart header")).toBeVisible();
  await page.getByRole("img", { name: "After cart" }).click({ position: { x: 24, y: 24 } });
  await page.getByRole("textbox").fill("Tighten spacing here");
  await page.getByRole("button", { name: "Save comment", exact: true }).click();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  expect(onReply.mock.lastCall?.[0].comments).toHaveLength(2);
  expect(onReply.mock.lastCall?.[0].comments[1]).toMatchObject({
    text: "Tighten spacing here",
    on: { what: "picture", file: "after.png" },
  });

  await screen.getByRole("button", { name: "invoice export spec" }).click();
  await expect.poll(() => screen.router?.state.location.pathname).toBe(`/mailbox/${mailId}/1/spec`);
});

it("renders a workspace document card with back navigation to the mail", async () => {
  await page.viewport(1280, 800);
  using _assets = stubAssets();
  const onReply = vi.fn<(reply: MailReply) => void>();
  await using screen = await render(<Subject onReply={onReply} workspaceCardId="spec" />, {
    router: `/mailbox/${mailId}/1/spec`,
  });

  await expect.element(screen.getByText("1. Encoding Rules")).toBeVisible();
  await expect.element(screen.getByText("Prepend UTF-8 BOM for Excel.")).toBeVisible();
  await screen.getByRole("link", { name: "Release v1.11.1 to staging?" }).click();
  await expect.poll(() => screen.router?.state.location.pathname).toBe(`/mailbox/${mailId}`);
});

const firstAgentMessage = mail.messages[0];
if (firstAgentMessage.by !== "agent") {
  throw new Error("Expected first mail message to be from agent");
}

const questionMail = Schema.decodeSync(MailDetail)({
  ...mail,
  questionCount: 3,
  questions: [
    {
      id: "cert",
      header: "Cert",
      question: "Renew dev TLS cert?",
      icon: { logo: "cloudflare.com" },
      card: "checks",
      options: [{ label: "Yes" }, { label: "No" }],
    },
    {
      id: "alerts",
      header: "Alerts",
      question: "Route bounced invoice alerts?",
      icon: { logo: "postmarkapp.com" },
      options: [{ label: "Yes" }, { label: "No" }],
    },
    {
      id: "layout",
      header: "Layout",
      question: "Align table header height?",
      icon: { picture: "screen-a.png" },
      options: [{ label: "Yes" }, { label: "No" }],
    },
  ],
  messages: [
    {
      ...firstAgentMessage,
      questions: [
        {
          id: "cert",
          header: "Cert",
          question: "Renew dev TLS cert?",
          icon: { logo: "cloudflare.com" },
          card: "checks",
          options: [{ label: "Yes" }, { label: "No" }],
        },
        {
          id: "alerts",
          header: "Alerts",
          question: "Route bounced invoice alerts?",
          icon: { logo: "postmarkapp.com" },
          options: [{ label: "Yes" }, { label: "No" }],
        },
        {
          id: "layout",
          header: "Layout",
          question: "Align table header height?",
          icon: { picture: "screen-a.png" },
          options: [{ label: "Yes" }, { label: "No" }],
        },
      ],
    },
  ],
});

function QuestionSubject({
  onAnswer,
}: {
  readonly onAnswer: (questionId: string, picked: ReadonlyArray<string> | null) => void;
}) {
  const [reply, setReply] = useState<MailReply>({ text: "", answers: {}, comments: [], files: [] });
  const first = questionMail.messages[0];
  if (first.by !== "agent") return null;
  const update = (change: (current: MailReply) => MailReply) => {
    setReply(change);
    return true;
  };
  const control = {
    mailRef: { environmentId, mailId },
    messages: questionMail.messages,
    questions: first.questions ?? [],
    reply,
    usersTurn: true,
    canReply: true,
    sending: false,
    setAnswer: (questionId: string, answer: MailReply["answers"][string] | null) => {
      onAnswer(questionId, answer !== null && "picked" in answer ? answer.picked : null);
      setReply((current) => {
        const nextAnswers = { ...current.answers };
        if (answer === null) delete nextAnswers[questionId];
        else nextAnswers[questionId] = answer;
        return { ...current, answers: nextAnswers };
      });
    },
  } as unknown as MailReplyControl;
  return (
    <MailPinsProvider
      mailRef={{ environmentId, mailId }}
      machine="Laptop"
      messages={questionMail.messages}
      comments={reply.comments}
      canComment
      onChange={update}
    >
      <MailTextCommentsProvider
        environmentId={environmentId}
        mailId={mailId}
        messages={questionMail.messages}
        comments={reply.comments}
        canComment
        onChange={(change) => void update(change)}
      >
        <MailCardsProvider
          mail={questionMail}
          mailRef={{ environmentId, mailId }}
          machine="Laptop"
          messages={questionMail.messages}
          comments={reply.comments}
          canComment
          onChange={update}
        >
          <MailQuestions control={control} message={first} />
        </MailCardsProvider>
      </MailTextCommentsProvider>
    </MailPinsProvider>
  );
}

it("renders question domain logos, letter fallbacks, picture icons, and card triggers", async () => {
  await page.viewport(1280, 800);
  using _assets = stubAssets();
  const logoFound = Atom.make(AsyncResult.success({ icon: pictureUrl("#f97316") }));
  const logoMissing = Atom.make(AsyncResult.success({ icon: null }));
  const spyLogo = vi
    .spyOn(mailboxEnvironment, "logo")
    .mockImplementation(({ input: { domain } }) =>
      domain === "cloudflare.com" ? logoFound : logoMissing,
    );
  using _logo = {
    [Symbol.dispose]() {
      spyLogo.mockRestore();
    },
  };
  const onAnswer = vi.fn();
  await using screen = await render(<QuestionSubject onAnswer={onAnswer} />, {
    router: `/mailbox/${mailId}`,
  });

  const cloudflareTile = screen.container.querySelector(
    '[data-mail-question-logo="cloudflare.com"]',
  );
  expect(cloudflareTile?.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/png/);
  const postmarkTile = screen.container.querySelector(
    '[data-mail-question-logo="postmarkapp.com"]',
  );
  expect(postmarkTile?.textContent).toBe("P");
  const layoutRow = screen.getByText("Align table header height?").element().parentElement;
  expect(layoutRow?.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/png/);

  const certButton = screen.getByRole("button", { name: "Renew dev TLS cert?" });
  await certButton.hover();
  await expect
    .element(page.getByText("Retries (6): duplicate Stripe events deduped."))
    .toBeVisible();

  await certButton.click();
  await expect.element(page.getByRole("dialog", { name: "14 contract checks" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("dialog", { name: "14 contract checks" }))
    .not.toBeInTheDocument();

  const certGroup = screen.getByRole("group", { name: "Renew dev TLS cert?" });
  await certGroup.getByRole("button", { name: "Yes" }).click();
  expect(onAnswer).toHaveBeenCalledWith("cert", ["Yes"]);
  await expect
    .element(page.getByRole("dialog", { name: "14 contract checks" }))
    .not.toBeInTheDocument();
});

it("keeps page text out of the reader's own comment and queues both part and whole-page comments", async () => {
  const onReply = vi.fn<(reply: MailReply) => void>();
  const html = injectHtmlRenderBootstrap(
    '<section data-comment="Totals">Approve payment</section><button data-comment="Cart">Items</button>',
  );
  const url = assetEnvironment.createUrl({
    environmentId,
    input: { resource: { _tag: "mail-file", mailId, sha256: hash("f") } },
  });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext value={registry}>
      <Subject onReply={onReply} />
    </RegistryContext>,
    { router: `/mailbox/${mailId}` },
  );
  const loadPage = () => {
    registry
      .ensureNode(environmentSession.preparedConnectionValueAtom(environmentId))
      .setInitialValue(preparedConnection);
    registry.ensureNode(url).setInitialValue(
      AsyncResult.success({
        relativeUrl: `data:text/html,${encodeURIComponent(html)}`,
        expiresAt: 4_000_000_000_000,
      }),
    );
  };
  await screen.getByRole("button", { name: "checkout flow" }).hover();
  await expect.element(page.getByText("Checkout walkthrough")).toBeVisible();
  loadPage();
  const preview = page.elementLocator(
    document.querySelector<HTMLElement>('[data-mail-card-preview="flow"]')!,
  );
  await expect.element(preview.getByTitle("Cart")).toBeVisible();
  await preview.click();
  const dialog = page.getByRole("dialog", { name: "Checkout review" });
  await expect.element(dialog).toBeVisible();
  loadPage();
  await expect.element(dialog.getByTitle("Cart")).toBeVisible();
  const frame = page.frameLocator(dialog.getByTitle("Cart"));
  await frame.getByText("Approve payment").click();
  await expect.element(dialog.getByText("Totals", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Approve payment")).toBeVisible();
  const editor = dialog.getByRole("textbox");
  await expect.element(editor).toHaveValue("");
  await editor.fill("Show the tax first");
  await frame.getByRole("button", { name: "Items" }).click();
  await expect.element(editor).toHaveValue("Show the tax first");
  expect(onReply.mock.lastCall?.[0].comments).toEqual([]);
  await dialog.getByRole("button", { name: "Save comment" }).click();
  await dialog.getByRole("button", { name: "Comment on this view" }).click();
  await editor.fill("Use more space");
  await dialog.getByRole("button", { name: "Save comment" }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(screen.getByText("Show the tax first")).toBeVisible();
  const draft = onReply.mock.lastCall![0];
  expect(draft.text).toBe("");
  expect(draft.comments).toMatchObject([
    {
      seq: 1,
      text: "Show the tax first",
      on: { what: "html", card: "flow", part: "Totals", quote: "Approve payment" },
    },
    { seq: 1, text: "Use more space", on: { what: "html", card: "flow" } },
  ]);
  expect(draft.comments[1]?.on).toEqual({ what: "html", card: "flow" });
  expect(mailReplyProblem(mail.messages, draft)).toBeNull();
});
