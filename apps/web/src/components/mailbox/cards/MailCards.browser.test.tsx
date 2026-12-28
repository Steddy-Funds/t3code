import { RegistryContext } from "@effect/atom-react";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { withoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import {
  EnvironmentId,
  MailDetail,
  MailFile,
  MailId,
  MailMessageId,
  type MailReply,
  mailReplyProblem,
} from "@t3tools/contracts";
import {
  HTML_RENDER_ESCAPE_SCRIPT,
  HTML_RENDER_FULLSCREEN_PARAM,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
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

import { act, render } from "../../../../test/render";
import { SharedTooltipProvider } from "../../ui/shared-tooltip";
import { SidebarProvider } from "../../ui/sidebar";
import { ToastProvider } from "../../ui/toast";
import { createMailboxHarness, mail as summaryMail } from "../mailbox.browser.testkit";
import { MailboxPage } from "../MailboxPage";
import { MailCommentStrip } from "../MailCommentStrip";
import { MailPinsProvider } from "../MailPins";
import { MailQuestions } from "../MailQuestions";
import { MailText } from "../MailText";
import { MailTextCommentsProvider, MailTextCommentViewport } from "../MailTextComments";
import type { MailReplyControl } from "../useMailReply";
import { MailCardWorkspaceView } from "./MailCardFullView";
import { MailCardsProvider } from "./MailCardsContext";

const environmentId = EnvironmentId.make("mail-env");
const mailId = MailId.make("3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f");

const pictureUrl = (fill: string, width = 400, height = 240) => {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = fill;
  context.fillRect(0, 0, width, height);
  return canvas.toDataURL("image/png");
};

const hash = (digit: string) => MailFile.fields.sha256.make(digit.repeat(64));
const hashes = {
  screenA: hash("a"),
  screenB: hash("b"),
  beforeImg: hash("c"),
  afterImg: hash("d"),
  specDoc: hash("e"),
  rolloutDoc: hash("9"),
};

const decodeMailDetail = Schema.decodeSync(MailDetail);

const mail = decodeMailDetail({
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
  const rolloutAtom = Atom.make(
    AsyncResult.success({
      relativeUrl: `data:text/markdown;charset=utf-8,${encodeURIComponent("## Cutover Window\n\nKeep a 48h soak before switching traffic.")}`,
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
      if (resource._tag === "mail-file" && resource.sha256 === hashes.rolloutDoc)
        return rolloutAtom;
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
  message: first = mail.messages[0],
  workspaceCardId,
}: {
  readonly onReply: (reply: MailReply) => void;
  readonly message?: MailDetail["messages"][number];
  readonly workspaceCardId?: string;
}) {
  const [reply, setReply] = useState<MailReply>({ text: "", answers: {}, comments: [], files: [] });
  onReply(reply);
  const messages = [first];
  if (first.by !== "agent") return null;
  const update = (change: (current: MailReply) => MailReply) => {
    setReply(change);
    return true;
  };
  return (
    <MailPinsProvider
      mailRef={{ environmentId, mailId }}
      machine="Laptop"
      messages={messages}
      comments={reply.comments}
      canComment
      onChange={update}
    >
      <MailTextCommentsProvider
        environmentId={environmentId}
        mailId={mailId}
        messages={messages}
        comments={reply.comments}
        canComment
        onChange={(change) => void update(change)}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId, mailId }}
          machine="Laptop"
          messages={messages}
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
                text={
                  first === mail.messages[0] ? (mail.written?.message ?? first.body) : first.body
                }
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
  await using screen = await render(
    <SidebarProvider>
      <Subject onReply={onReply} workspaceCardId="spec" />
    </SidebarProvider>,
    {
      router: `/mailbox/${mailId}/1/spec`,
    },
  );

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

const openMailWithCardLinks = async () => {
  await page.viewport(1280, 800);
  const releaseCards = firstAgentMessage.cards!;
  await using stack = new AsyncDisposableStack();
  stack.use(stubAssets());
  stack.use(
    await render(
      <Subject
        onReply={() => {}}
        message={{
          ...firstAgentMessage,
          body: "[Checks](card:checks), [screens](card:screens), [diff](card:diff), [flow](card:flow), [spec](card:spec), [last](card:last)",
          cards: {
            ...releaseCards,
            spec: { ...releaseCards.spec!, opens: "modal" },
            last: { ...releaseCards.checks!, title: "Last card" },
          },
        }}
      />,
      { router: `/mailbox/${mailId}` },
    ),
  );
  const link = (name: string) => page.getByRole("button", { name, exact: true });
  const previews = () =>
    Array.from(document.querySelectorAll("[data-mail-card-preview]"), (preview) =>
      preview.getAttribute("data-mail-card-preview"),
    );
  const mouseAway = () => userEvent.hover(document.body, { position: { x: 1200, y: 780 } });
  const owned = stack.move();
  return {
    link,
    previews,
    mouseAway,
    closeAndExpectNoPreview: async (name: string) => {
      await expect.element(page.getByRole("dialog")).toBeVisible();
      await mouseAway();
      await userEvent.keyboard("{Escape}");
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      await expect.element(link(name)).toHaveFocus();
      expect(link(name).element().matches(":focus-visible")).toBe(true);
      await link("last").hover();
      await vi.waitFor(() => expect(previews()).toContain("last"));
      expect(previews()).toEqual(["last"]);
      await mouseAway();
      await vi.waitFor(() => expect(previews()).toEqual([]));
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
};

it("keeps a card's preview shut when closing its full view returns focus to its link", async () => {
  await using mail = await openMailWithCardLinks();
  for (const name of ["Checks", "screens", "diff", "flow", "spec"]) {
    await mail.link(name).click();
    await mail.closeAndExpectNoPreview(name);
  }
});

it("opens a closed card's preview again on hover and on coming back with Tab", async () => {
  await using mail = await openMailWithCardLinks();
  await mail.link("Checks").click();
  await mail.closeAndExpectNoPreview("Checks");

  await userEvent.tab();
  await userEvent.tab({ shift: true });
  await expect.element(mail.link("Checks")).toHaveFocus();
  await vi.waitFor(() => expect(mail.previews()).toEqual(["checks"]));

  await userEvent.keyboard("{Enter}");
  await mail.closeAndExpectNoPreview("Checks");

  await mail.link("Checks").hover();
  await vi.waitFor(() => expect(mail.previews()).toEqual(["checks"]));
  await page.getByText("Retries (6): duplicate Stripe events deduped.").click();
  await mail.closeAndExpectNoPreview("Checks");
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
    mail: questionMail,
    messages: questionMail.messages,
    questions: first.questions ?? [],
    answerableQuestions: first.questions ?? [],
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
  await expect.element(preview.getByText("Cart")).toBeVisible();
  expect(preview.element().querySelector("iframe")).toBeNull();
  await preview.click();
  const dialog = page.getByRole("dialog", { name: "Checkout review" });
  await expect.element(dialog).toBeVisible();
  loadPage();
  const open = dialog.getByRole("button", { name: "Open Cart" });
  await open.click();
  const frame = page.frameLocator(dialog.getByTitle("Cart"));
  await frame.getByText("Approve payment").click();
  await expect.element(dialog.getByText("Totals", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Approve payment")).toBeVisible();
  const editor = dialog.getByRole("textbox");
  await expect.element(editor).toHaveValue("");
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("Show the tax first");
  await expect.element(editor).toHaveValue("Show the tax first");
  expect(dialog.element().querySelector("iframe")).toBeNull();
  await open.click();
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

it("closes an HTML card on Escape after clicking into the page and adds t3-fullscreen to asset URLs", async () => {
  await page.viewport(1280, 800);
  const onReply = vi.fn<(reply: MailReply) => void>();
  const html =
    injectHtmlRenderBootstrap('<button type="button">Inspect checkout</button>') +
    HTML_RENDER_ESCAPE_SCRIPT;
  const url = assetEnvironment.createUrl({
    environmentId,
    input: { resource: { _tag: "mail-file", mailId, sha256: hash("f") } },
  });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const setAssetUrl = (relativeUrl: string) => {
    registry
      .ensureNode(environmentSession.preparedConnectionValueAtom(environmentId))
      .setInitialValue(preparedConnection);
    registry.ensureNode(url).setInitialValue(
      AsyncResult.success({
        relativeUrl,
        expiresAt: 4_000_000_000_000,
      }),
    );
  };
  await using screen = await render(
    <RegistryContext value={registry}>
      <Subject onReply={onReply} />
    </RegistryContext>,
    { router: `/mailbox/${mailId}` },
  );

  await screen.getByRole("button", { name: "checkout flow" }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout review" });
  await expect.element(dialog).toBeVisible();
  setAssetUrl("/api/assets/token-1/flow.html");
  await dialog.getByRole("button", { name: "Open Cart" }).click();
  await expect.element(dialog.getByTitle("Cart")).toBeVisible();
  const iframeSrc = (dialog.getByTitle("Cart").element() as HTMLIFrameElement).getAttribute("src");
  expect(iframeSrc).toContain(`${HTML_RENDER_FULLSCREEN_PARAM}=`);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "checkout flow" }).click();
  await expect.element(dialog).toBeVisible();
  setAssetUrl(`data:text/html,${encodeURIComponent(html)}`);
  await dialog.getByRole("button", { name: "Open Cart" }).click();
  await page
    .frameLocator(dialog.getByTitle("Cart"))
    .getByRole("button", { name: "Inspect checkout" })
    .click();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});

it("saves typed HTML, Results, PicturePair, and modal Gallery comments on close or switch, and keeps Escape inside open pins", async () => {
  await page.viewport(1280, 800);
  const customMail = decodeMailDetail({
    ...mail,
    written: {
      title: mail.title,
      message:
        "See [results](card:checks), [pairs](card:diff), [modal gallery](card:screens), and [flow](card:flow).",
      writtenBy: "gemini-4-neon",
    },
    messages: [
      {
        ...firstAgentMessage,
        cards: {
          ...firstAgentMessage.cards,
          screens: {
            ...firstAgentMessage.cards!.screens!,
            opens: "modal",
          },
          diff: {
            title: "Two pairs",
            preview: { show: "pictures", pictures: ["before.png", "after.png"] },
            full: {
              preset: "before_after",
              pairs: [
                { title: "Pair one", before: "before.png", after: "after.png" },
                { title: "Pair two", before: "screen-a.png", after: "screen-b.png" },
              ],
            },
          },
        },
      },
    ],
  });
  const html = injectHtmlRenderBootstrap('<button type="button">Ready</button>');
  const imgAtom = Atom.make(
    AsyncResult.success({ relativeUrl: pictureUrl("#dbeafe"), expiresAt: 4_000_000_000_000 }),
  );
  const htmlAtom = Atom.make(
    AsyncResult.success({
      relativeUrl: `data:text/html,${encodeURIComponent(html)}`,
      expiresAt: 4_000_000_000_000,
    }),
  );
  const connection = Atom.make(preparedConnection);
  using _conn = vi
    .spyOn(environmentSession, "preparedConnectionValueAtom")
    .mockReturnValue(connection);
  using _assets = vi
    .spyOn(assetEnvironment, "createUrl")
    .mockImplementation(({ input: { resource } }) =>
      resource._tag === "mail-file" && resource.sha256 === hash("f") ? htmlAtom : imgAtom,
    );

  const onReply = vi.fn<(reply: MailReply) => void>();
  function CustomSubject() {
    const [reply, setReply] = useState<MailReply>({
      text: "",
      answers: {},
      comments: [],
      files: [],
    });
    onReply(reply);
    const first = customMail.messages[0];
    if (first.by !== "agent") return null;
    const update = (change: (current: MailReply) => MailReply) => {
      setReply(change);
      return true;
    };
    return (
      <MailPinsProvider
        mailRef={{ environmentId, mailId }}
        machine="Laptop"
        messages={customMail.messages}
        comments={reply.comments}
        canComment
        onChange={update}
      >
        <MailTextCommentsProvider
          environmentId={environmentId}
          mailId={mailId}
          messages={customMail.messages}
          comments={reply.comments}
          canComment
          onChange={(change) => void update(change)}
        >
          <MailCardsProvider
            mail={customMail}
            mailRef={{ environmentId, mailId }}
            machine="Laptop"
            messages={customMail.messages}
            comments={reply.comments}
            canComment
            onChange={update}
          >
            <MailText
              environmentId={environmentId}
              message={first}
              text={customMail.written?.message ?? first.body}
            />
          </MailCardsProvider>
        </MailTextCommentsProvider>
      </MailPinsProvider>
    );
  }

  await using screen = await render(<CustomSubject />, { router: `/mailbox/${mailId}` });

  // Results card: switch row saves, close saves, Escape drops only the editor.
  await screen.getByRole("button", { name: "results" }).click();
  const resultsDialog = page.getByRole("dialog", { name: "14 contract checks" });
  await resultsDialog.getByRole("button", { name: /Out-of-order retry/ }).click();
  await resultsDialog.getByRole("button", { name: "Comment", exact: true }).click();
  await resultsDialog.getByRole("textbox").fill("Keep on row switch");
  await resultsDialog.getByRole("button", { name: /Concurrent webhook burst/ }).click();
  await expect
    .poll(() => onReply.mock.lastCall?.[0].comments.map((c) => c.text))
    .toEqual(["Keep on row switch"]);
  await resultsDialog.getByRole("button", { name: "Comment", exact: true }).click();
  await resultsDialog.getByRole("textbox").fill("Drop on escape");
  await userEvent.keyboard("{Escape}");
  await expect.element(resultsDialog).toBeVisible();
  await expect.element(resultsDialog.getByRole("textbox")).not.toBeInTheDocument();
  await resultsDialog.getByRole("button", { name: "Comment", exact: true }).click();
  await resultsDialog.getByRole("textbox").fill("Keep on results close");
  await resultsDialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(resultsDialog).not.toBeInTheDocument();
  expect(onReply.mock.lastCall?.[0].comments.map((c) => c.text)).toEqual([
    "Keep on row switch",
    "Keep on results close",
  ]);

  // HTML card: Escape/Cancel drop, Close saves.
  await screen.getByRole("button", { name: "flow" }).click();
  const flowDialog = page.getByRole("dialog", { name: "Checkout review" });
  await flowDialog.getByRole("button", { name: "Comment on this view" }).click();
  await flowDialog.getByRole("textbox").fill("Discard html draft");
  await userEvent.keyboard("{Escape}");
  await expect.element(flowDialog).toBeVisible();
  await expect.element(flowDialog.getByRole("textbox")).not.toBeInTheDocument();
  await flowDialog.getByRole("button", { name: "Comment on this view" }).click();
  await flowDialog.getByRole("textbox").fill("Keep html on close");
  await flowDialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(flowDialog).not.toBeInTheDocument();
  expect(onReply.mock.lastCall?.[0].comments.map((c) => c.text)).toContain("Keep html on close");

  // PicturePair: pair switch saves, Escape over open pin closes only pin, Close saves.
  await screen.getByRole("button", { name: "pairs" }).click();
  const pairsDialog = page.getByRole("dialog", { name: "Two pairs" });
  await pairsDialog.getByRole("img", { name: "After cart" }).click({ position: { x: 24, y: 24 } });
  await page.getByRole("textbox").fill("Keep on pair switch");
  await pairsDialog.getByRole("button", { name: "Next pair" }).click();
  await expect.element(pairsDialog.getByText("Pair two")).toBeVisible();
  expect(onReply.mock.lastCall?.[0].comments.map((c) => c.text)).toContain("Keep on pair switch");
  await pairsDialog
    .getByRole("img", { name: "Mobile pay sheet" })
    .click({ position: { x: 24, y: 24 } });
  await page.getByRole("textbox").fill("Drop pin on escape");
  await userEvent.keyboard("{Escape}");
  await expect.element(pairsDialog).toBeVisible();
  await expect.element(page.getByRole("textbox")).not.toBeInTheDocument();
  await pairsDialog
    .getByRole("img", { name: "Mobile pay sheet" })
    .click({ position: { x: 24, y: 24 } });
  await page.getByRole("textbox").fill("Keep pin on pair close");
  await pairsDialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(pairsDialog).not.toBeInTheDocument();
  expect(onReply.mock.lastCall?.[0].comments.map((c) => c.text)).toContain(
    "Keep pin on pair close",
  );
  expect(onReply.mock.lastCall?.[0].comments.map((c) => c.text)).not.toContain(
    "Drop pin on escape",
  );

  // Modal Gallery (MailPinStage): Escape closes only open pin, Close saves.
  await screen.getByRole("button", { name: "modal gallery" }).click();
  const galleryDialog = page.getByRole("dialog", { name: "Checkout screens" });
  await galleryDialog
    .getByRole("img", { name: "Checkout empty" })
    .click({ position: { x: 24, y: 24 } });
  await page.getByRole("textbox").fill("Drop stage pin");
  await userEvent.keyboard("{Escape}");
  await expect.element(galleryDialog).toBeVisible();
  await expect.element(page.getByRole("textbox")).not.toBeInTheDocument();
  await galleryDialog
    .getByRole("img", { name: "Checkout empty" })
    .click({ position: { x: 24, y: 24 } });
  await page.getByRole("textbox").fill("Keep stage pin on close");
  await galleryDialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(galleryDialog).not.toBeInTheDocument();
  expect(onReply.mock.lastCall?.[0].comments.map((c) => c.text)).toContain(
    "Keep stage pin on close",
  );
  expect(onReply.mock.lastCall?.[0].comments.map((c) => c.text)).not.toContain("Drop stage pin");
});

it("sizes before/after pictures to fit their columns at 390px and 2560px", async () => {
  const wideAtom = Atom.make(
    AsyncResult.success({
      relativeUrl: pictureUrl("#dbeafe", 1200, 800),
      expiresAt: 4_000_000_000_000,
    }),
  );
  const connection = Atom.make(preparedConnection);
  using _conn = vi
    .spyOn(environmentSession, "preparedConnectionValueAtom")
    .mockReturnValue(connection);
  using _assets = vi.spyOn(assetEnvironment, "createUrl").mockReturnValue(wideAtom);

  const onReply = vi.fn<(reply: MailReply) => void>();
  await page.viewport(390, 844);
  await using screen = await render(<Subject onReply={onReply} />, {
    router: `/mailbox/${mailId}`,
  });

  await screen.getByRole("button", { name: "before and after" }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout before and after" });
  await expect.element(dialog.getByRole("img", { name: "Before cart" })).toBeVisible();
  await vi.waitFor(() => {
    const img = dialog.getByRole("img", { name: "Before cart" }).element() as HTMLImageElement;
    const slot = img.closest("figure")?.parentElement;
    expect(slot).not.toBeNull();
    const imgRect = img.getBoundingClientRect();
    const slotRect = slot!.getBoundingClientRect();
    expect(imgRect.width).toBeGreaterThan(220);
    expect(imgRect.width).toBeLessThanOrEqual(slotRect.width + 2);
  });

  await page.viewport(2560, 1200);
  await vi.waitFor(() => {
    const beforeImg = dialog
      .getByRole("img", { name: "Before cart" })
      .element() as HTMLImageElement;
    const afterImg = dialog.getByRole("img", { name: "After cart" }).element() as HTMLImageElement;
    const beforeSlot = beforeImg.closest("figure")!.parentElement!;
    const afterSlot = afterImg.closest("figure")!.parentElement!;
    const beforeRect = beforeImg.getBoundingClientRect();
    const afterRect = afterImg.getBoundingClientRect();
    expect(beforeRect.width).toBeGreaterThan(300);
    expect(beforeRect.width).toBeLessThanOrEqual(beforeSlot.getBoundingClientRect().width + 2);
    expect(afterRect.width).toBeGreaterThan(300);
    expect(afterRect.width).toBeLessThanOrEqual(afterSlot.getBoundingClientRect().width + 2);
  });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
});

it("handles empty galleries, shared card ids across messages, strip jumps, badge tone, and card links in documents", async () => {
  await page.viewport(1280, 800);
  const hashDocA = hash("1");
  const hashDocB = hash("2");
  const hashDocC = hash("3");
  const hashDocD = hash("4");
  const hashSpecLink = hash("5");
  const multiMail = decodeMailDetail({
    ...mail,
    written: null,
    messages: [
      {
        ...firstAgentMessage,
        body: "Run [first checks](card:checks), [empty screen](card:emptyScreen), [empty modal](card:emptyModal), [text pairs](card:textPairs), [doc with link](card:spec), and [all green](card:green).",
        cards: {
          checks: firstAgentMessage.cards!.checks!,
          green: {
            title: "All green checks",
            preview: { show: "bullets", bullets: ["Every check green"], badge: "2 / 2 passed" },
            full: {
              preset: "results",
              rows: [
                { id: "r1", title: "One", state: "passed" },
                { id: "r2", title: "Two", state: "passed" },
              ],
            },
          },
          emptyScreen: {
            title: "Empty screen gallery",
            opens: "screen",
            preview: { show: "bullets", bullets: ["No shots"] },
            full: { preset: "gallery", pictures: ["spec.md"] },
          },
          emptyModal: {
            title: "Empty modal gallery",
            opens: "modal",
            preview: { show: "bullets", bullets: ["No shots"] },
            full: { preset: "gallery", pictures: ["spec.md"] },
          },
          textPairs: {
            title: "Two text pairs",
            opens: "modal",
            preview: { show: "bullets", bullets: ["Two pairs"] },
            full: {
              preset: "before_after",
              pairs: [
                { title: "First pair", before: "a1.md", after: "a2.md" },
                { title: "Second pair", before: "b1.md", after: "b2.md" },
              ],
            },
          },
          spec: {
            title: "Spec with card link",
            opens: "modal",
            preview: { show: "bullets", bullets: ["Links to checks"] },
            full: { preset: "document", file: "spec-link.md" },
          },
        },
        files: [
          ...firstAgentMessage.files,
          { sha256: hashDocA, name: "a1.md", mimeType: "text/markdown", bytes: 20, state: "here" },
          { sha256: hashDocB, name: "a2.md", mimeType: "text/markdown", bytes: 20, state: "here" },
          { sha256: hashDocC, name: "b1.md", mimeType: "text/markdown", bytes: 20, state: "here" },
          { sha256: hashDocD, name: "b2.md", mimeType: "text/markdown", bytes: 20, state: "here" },
          {
            sha256: hashSpecLink,
            name: "spec-link.md",
            mimeType: "text/markdown",
            bytes: 40,
            state: "here",
          },
        ],
      },
      {
        id: "5f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f",
        seq: 2,
        at: "2026-12-25T20:05:00.000Z",
        by: "agent",
        body: "Second message [second checks](card:checks).",
        cards: {
          checks: {
            title: "Second message checks",
            preview: { show: "bullets", bullets: ["Follow-up run"] },
            full: {
              preset: "results",
              rows: [{ id: "follow", title: "Follow-up row", state: "passed" }],
            },
          },
        },
        files: [],
      },
    ],
  });

  const mdAtom = (text: string) =>
    Atom.make(
      AsyncResult.success({
        relativeUrl: `data:text/markdown;charset=utf-8,${encodeURIComponent(text)}`,
        expiresAt: 4_000_000_000_000,
      }),
    );
  const specAtom = mdAtom("Read [jump to checks](card:checks) for details.");
  const b2Atom = mdAtom("Second pair after text.");
  const otherAtom = mdAtom("Other document text.");
  const connection = Atom.make(preparedConnection);
  using _conn = vi
    .spyOn(environmentSession, "preparedConnectionValueAtom")
    .mockReturnValue(connection);
  using _assets = vi
    .spyOn(assetEnvironment, "createUrl")
    .mockImplementation(({ input: { resource } }) => {
      if (resource._tag === "mail-file" && resource.sha256 === hashSpecLink) return specAtom;
      if (resource._tag === "mail-file" && resource.sha256 === hashDocD) return b2Atom;
      return otherAtom;
    });

  const initialComments: MailReply["comments"] = [
    {
      id: "comment-pair-2",
      seq: 1,
      text: "Check pair two",
      on: {
        what: "text",
        file: "b2.md",
        start: 0,
        end: 6,
        quote: "Second",
        prefix: "",
        suffix: "",
      },
    },
    {
      id: "comment-body",
      seq: 1,
      text: "Body note",
      on: { what: "text", file: null, start: 0, end: 3, quote: "Run", prefix: "", suffix: "" },
    },
  ];

  function MultiSubject() {
    const [reply, setReply] = useState<MailReply>({
      text: "",
      answers: {},
      comments: initialComments,
      files: [],
    });
    const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
    const update = (change: (current: MailReply) => MailReply) => {
      setReply(change);
      return true;
    };
    const msg1 = multiMail.messages[0]!;
    const msg2 = multiMail.messages[1]!;
    if (msg1.by !== "agent" || msg2.by !== "agent") return null;
    return (
      <MailPinsProvider
        mailRef={{ environmentId, mailId }}
        machine="Laptop"
        messages={multiMail.messages}
        comments={reply.comments}
        canComment
        onChange={update}
      >
        <MailTextCommentsProvider
          environmentId={environmentId}
          mailId={mailId}
          messages={multiMail.messages}
          comments={reply.comments}
          canComment
          onChange={(change) => void update(change)}
        >
          <MailCardsProvider
            mail={multiMail}
            mailRef={{ environmentId, mailId }}
            machine="Laptop"
            messages={multiMail.messages}
            comments={reply.comments}
            canComment
            onChange={update}
          >
            <div ref={setViewport}>
              <MailTextCommentViewport viewport={viewport}>
                <MailText environmentId={environmentId} message={msg1} />
                <MailText environmentId={environmentId} message={msg2} />
              </MailTextCommentViewport>
            </div>
            <MailCommentStrip />
          </MailCardsProvider>
        </MailTextCommentsProvider>
      </MailPinsProvider>
    );
  }

  await using screen = await render(<MultiSubject />, { router: `/mailbox/${mailId}` });

  // Badge tone: failure is not green; all passed is green.
  await screen.getByRole("button", { name: "first checks" }).hover();
  const failBadge = page.getByText("13 / 14 passed");
  await expect.element(failBadge).toBeVisible();
  expect(failBadge.element().className).toContain("text-destructive");
  expect(failBadge.element().className).not.toContain("text-success-foreground");

  await screen.getByRole("button", { name: "all green" }).hover();
  const passBadge = page.getByText("2 / 2 passed");
  await expect.element(passBadge).toBeVisible();
  expect(passBadge.element().className).toContain("text-success-foreground");

  // Same card id across two messages opens the right message's card.
  await screen.getByRole("button", { name: "second checks" }).click();
  const secondDialog = page.getByRole("dialog", { name: "Second message checks" });
  await expect.element(secondDialog).toBeVisible();
  await expect.element(secondDialog.getByText("Follow-up row")).toBeVisible();
  await secondDialog.getByRole("button", { name: "Close", exact: true }).click();

  // Empty gallery renders an explicit empty message in screen and modal.
  await screen.getByRole("button", { name: "empty screen" }).click();
  const emptyScreenDialog = page.getByRole("dialog", { name: "Empty screen gallery" });
  await expect.element(emptyScreenDialog.getByText("No pictures in this card.")).toBeVisible();
  await emptyScreenDialog.getByRole("button", { name: "Close", exact: true }).click();

  await screen.getByRole("button", { name: "empty modal" }).click();
  const emptyModalDialog = page.getByRole("dialog", { name: "Empty modal gallery" });
  await expect.element(emptyModalDialog.getByText("No pictures in this card.")).toBeVisible();
  await emptyModalDialog.getByRole("button", { name: "Close", exact: true }).click();

  // Strip opens the right before/after pair directly.
  await screen.getByText("Check pair two").click();
  const pairDialog = page.getByRole("dialog", { name: "Two text pairs" });
  await expect.element(pairDialog.getByText("Second pair")).toBeVisible();
  await expect.element(pairDialog.getByText("2 / 2")).toBeVisible();
  await pairDialog.getByRole("button", { name: "Close", exact: true }).click();

  // Strip jumps to a comment on the mail's own body text.
  await screen.getByRole("button", { name: "Run Body note" }).click();
  await expect.element(page.getByRole("textbox")).toHaveValue("Body note");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("textbox")).not.toBeInTheDocument();

  // Card links inside a Markdown document open the target card.
  await screen.getByRole("button", { name: "doc with link" }).click();
  const docDialog = page.getByRole("dialog", { name: "Spec with card link" });
  await expect.element(docDialog.getByRole("button", { name: "jump to checks" })).toBeVisible();
  await docDialog.getByRole("button", { name: "jump to checks" }).click();
  await expect.element(page.getByRole("dialog", { name: "14 contract checks" })).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "doc with link" })).toHaveFocus();
  await screen.getByRole("button", { name: "all green" }).hover();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mail-card-preview="green"]')).not.toBeNull(),
  );
  expect(document.querySelectorAll("[data-mail-card-preview]")).toHaveLength(1);
});

function findTextNode(root: Element, needle: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if ((node.textContent ?? "").includes(needle)) return node as Text;
  }
  throw new Error(`Text node containing "${needle}" not found`);
}

function selectTextIn(node: Text, needle: string) {
  const start = (node.textContent ?? "").indexOf(needle);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + needle.length);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
}

function expectTopmostHit(element: Element) {
  const rect = element.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  expect(hit !== null && (hit === element || element.contains(hit))).toBe(true);
}

it("keeps a modal and full-screen document card open across hover, selection, and edit commenting", async () => {
  await page.viewport(1280, 800);
  const docMail = decodeMailDetail({
    ...mail,
    written: null,
    messages: [
      {
        ...firstAgentMessage,
        body: "Open [modal spec](card:modalSpec) or [screen spec](card:screenSpec).",
        cards: {
          modalSpec: {
            title: "Modal spec",
            opens: "modal",
            preview: { show: "bullets", bullets: ["Encoding"] },
            full: { preset: "document", file: "spec.md" },
          },
          screenSpec: {
            title: "Screen spec",
            opens: "screen",
            preview: { show: "bullets", bullets: ["Encoding"] },
            full: { preset: "document", file: "spec.md" },
          },
        },
      },
    ],
  });
  using _assets = stubAssets();
  const onReply = vi.fn<(reply: MailReply) => void>();

  function DocDialogSubject() {
    const [reply, setReply] = useState<MailReply>({
      text: "",
      answers: {},
      comments: [
        {
          id: "existing-doc-comment",
          seq: 1,
          text: "Existing note",
          on: {
            what: "text",
            file: "spec.md",
            start: 0,
            end: 18,
            quote: "1. Encoding Rules",
            prefix: "",
            suffix: "",
          },
        },
      ],
      files: [],
    });
    onReply(reply);
    const first = docMail.messages[0]!;
    if (first.by !== "agent") return null;
    const update = (change: (current: MailReply) => MailReply) => {
      setReply(change);
      return true;
    };
    return (
      <MailPinsProvider
        mailRef={{ environmentId, mailId }}
        machine="Laptop"
        messages={docMail.messages}
        comments={reply.comments}
        canComment
        onChange={update}
      >
        <MailTextCommentsProvider
          environmentId={environmentId}
          mailId={mailId}
          messages={docMail.messages}
          comments={reply.comments}
          canComment
          onChange={update}
        >
          <MailCardsProvider
            mail={docMail}
            mailRef={{ environmentId, mailId }}
            machine="Laptop"
            messages={docMail.messages}
            comments={reply.comments}
            canComment
            onChange={update}
          >
            <MailText environmentId={environmentId} message={first} />
          </MailCardsProvider>
        </MailTextCommentsProvider>
      </MailPinsProvider>
    );
  }

  await using screen = await render(<DocDialogSubject />, { router: `/mailbox/${mailId}` });

  for (const [linkName, dialogName, hoverNote, selectNote, editNote] of [
    ["modal spec", "Modal spec", "Hover in modal", "Select in modal", "Updated inside modal"],
    ["screen spec", "Screen spec", "Hover in screen", "Select in screen", "Updated inside screen"],
  ] as const) {
    await screen.getByRole("button", { name: linkName }).click();
    const dialog = page.getByRole("dialog", { name: dialogName });
    const paragraph = dialog.getByRole("paragraph");
    await expect.element(paragraph).toBeVisible();

    // Hover section trigger sits above the dialog and opens the editor without closing it.
    const paragraphEl = paragraph.element();
    const rect = paragraphEl.getBoundingClientRect();
    await act(() => {
      paragraphEl.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: rect.left + 20,
          clientY: rect.top + 8,
        }),
      );
    });
    const hoverButton = page.getByRole("button", { name: "Comment on section" });
    await expect.element(hoverButton).toBeVisible();
    expectTopmostHit(hoverButton.element());
    await hoverButton.click();
    const editor = page.getByRole("textbox");
    await expect.element(editor).toBeVisible();
    await expect.element(editor).toHaveFocus();
    await editor.fill(hoverNote);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(editor).not.toBeInTheDocument();
    await expect.element(dialog).toBeVisible();

    // Selection toolbar sits above the dialog and opens the editor without closing it.
    const textNode = findTextNode(paragraphEl, "UTF-8 BOM");
    await act(() => {
      selectTextIn(textNode, "UTF-8 BOM");
    });
    const selectButton = page.getByRole("button", { name: "Comment on selected text" });
    await expect.element(selectButton).toBeVisible();
    expectTopmostHit(selectButton.element());
    await selectButton.click();
    await expect.element(editor).toBeVisible();
    await expect.element(editor).toHaveFocus();
    await editor.fill(selectNote);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(editor).not.toBeInTheDocument();
    await expect.element(dialog).toBeVisible();

    // Editing an existing inline comment also keeps the dialog open.
    await dialog.getByRole("button", { name: /Existing note|Updated inside modal/ }).click();
    await expect.element(editor).toBeVisible();
    await expect.element(editor).toHaveFocus();
    await editor.fill(editNote);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(editor).not.toBeInTheDocument();
    await expect.element(dialog).toBeVisible();

    const texts = onReply.mock.lastCall?.[0].comments.map((comment) => comment.text);
    expect(texts).toContain(hoverNote);
    expect(texts).toContain(selectNote);
    expect(texts).toContain(editNote);

    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
  }
});

it("collects text, document, and card comments in one reply and strip, and restores all on undo", async () => {
  await page.viewport(1280, 800);
  const unifiedMail = decodeMailDetail({
    ...mail,
    written: null,
    messages: [
      {
        ...firstAgentMessage,
        body: "Verify the deployment checklist and [14 contract checks](card:checks).",
        documents: [{ title: "Rollout plan", file: "rollout.md" }],
        files: [
          ...firstAgentMessage.files,
          {
            sha256: hashes.rolloutDoc,
            name: "rollout.md",
            mimeType: "text/markdown",
            bytes: 64,
            state: "here",
          },
        ],
      },
    ],
  });
  using _assets = stubAssets();
  const onReply = vi.fn<(reply: MailReply) => void>();

  function UnifiedSubject() {
    const [reply, setReply] = useState<MailReply>({
      text: "",
      answers: {},
      comments: [],
      files: [],
    });
    const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
    onReply(reply);
    const first = unifiedMail.messages[0]!;
    if (first.by !== "agent") return null;
    const update = (change: (current: MailReply) => MailReply) => {
      setReply(change);
      return true;
    };
    return (
      <ToastProvider>
        <MailPinsProvider
          mailRef={{ environmentId, mailId }}
          machine="Laptop"
          messages={unifiedMail.messages}
          comments={reply.comments}
          canComment
          onChange={update}
        >
          <MailTextCommentsProvider
            environmentId={environmentId}
            mailId={mailId}
            messages={unifiedMail.messages}
            comments={reply.comments}
            canComment
            onChange={update}
          >
            <MailCardsProvider
              mail={unifiedMail}
              mailRef={{ environmentId, mailId }}
              machine="Laptop"
              messages={unifiedMail.messages}
              comments={reply.comments}
              canComment
              onChange={update}
            >
              <div ref={setViewport} className="mx-auto w-full max-w-172 p-4">
                <MailTextCommentViewport viewport={viewport}>
                  <MailText environmentId={environmentId} message={first} />
                </MailTextCommentViewport>
                <div data-testid="comment-strip">
                  <MailCommentStrip />
                </div>
              </div>
            </MailCardsProvider>
          </MailTextCommentsProvider>
        </MailPinsProvider>
      </ToastProvider>
    );
  }

  await using screen = await render(<UnifiedSubject />, { router: `/mailbox/${mailId}` });
  await expect.element(screen.getByText(/deployment checklist/)).toBeVisible();

  // 1. Comment on the mail's body text.
  const bodySource = screen.container.querySelector<HTMLElement>(
    '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
  )!;
  const bodyNode = findTextNode(bodySource, "deployment checklist");
  await act(() => {
    selectTextIn(bodyNode, "deployment checklist");
  });
  await page.getByRole("button", { name: "Comment on selected text" }).click();
  const editor = page.getByRole("textbox");
  await expect.element(editor).toBeVisible();
  await editor.fill("Body comment");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(editor).not.toBeInTheDocument();

  // 2. Comment on a mail document.
  await screen.getByRole("button", { name: /Rollout plan/ }).click();
  await expect.element(screen.getByText("Keep a 48h soak before switching traffic.")).toBeVisible();
  const docSource = screen.container.querySelector<HTMLElement>(
    '[data-mail-comment-file="rollout.md"]',
  )!;
  const docNode = findTextNode(docSource, "48h soak");
  await act(() => {
    selectTextIn(docNode, "48h soak");
  });
  await page.getByRole("button", { name: "Comment on selected text" }).click();
  await expect.element(editor).toBeVisible();
  await editor.fill("Document comment");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(editor).not.toBeInTheDocument();

  // 3. Comment on a card result row.
  await screen.getByRole("button", { name: "14 contract checks" }).click();
  const checksDialog = page.getByRole("dialog", { name: "14 contract checks" });
  await checksDialog
    .getByRole("button", { name: /Out-of-order retry after partial write/ })
    .click();
  await checksDialog.getByRole("button", { name: "Comment", exact: true }).click();
  await expect.element(editor).toBeVisible();
  await editor.fill("Card row comment");
  await page.getByRole("button", { name: "Save comment", exact: true }).click();
  await expect.element(editor).not.toBeInTheDocument();
  await checksDialog.getByRole("button", { name: "Close", exact: true }).click();

  // All three kinds land in the same reply and strip.
  const combined = onReply.mock.lastCall![0];
  expect(mailReplyProblem(unifiedMail.messages, combined)).toBeNull();
  expect(
    combined.comments.map(({ text, on }) => ({
      text,
      kind: on.what,
      place: on.what === "text" ? on.file : on.what === "result" ? on.card : null,
    })),
  ).toEqual([
    { text: "Body comment", kind: "text", place: null },
    { text: "Document comment", kind: "text", place: "rollout.md" },
    { text: "Card row comment", kind: "result", place: "checks" },
  ]);
  const strip = screen.getByTestId("comment-strip");
  await expect.element(strip.getByText("3 comments ready")).toBeVisible();
  await expect.element(strip.getByText("Body comment")).toBeVisible();
  await expect.element(strip.getByText("Document comment")).toBeVisible();
  await expect.element(strip.getByText("Card row comment")).toBeVisible();

  // Sent-reply undo helper keeps all three kinds intact.
  expect(withoutMarkedCopies(unifiedMail.messages, combined).comments).toHaveLength(3);

  // Clear -> Undo restores every kind back to the reply and strip.
  await strip.getByRole("button", { name: "Clear", exact: true }).click();
  await expect.poll(() => onReply.mock.lastCall?.[0].comments).toEqual([]);
  await expect.element(strip.getByText("3 comments ready")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.element(strip.getByText("3 comments ready")).toBeVisible();
  expect(onReply.mock.lastCall![0].comments.map(({ text }) => text)).toEqual([
    "Body comment",
    "Document comment",
    "Card row comment",
  ]);
});

it("renders cards beside Spend guidelines on a money mail without making guidelines commentable", async () => {
  await page.viewport(1280, 800);
  const spendMail = summaryMail(
    "00000000-0000-4000-8000-000000000041",
    "Upgrade staging database?",
    { state: "open" },
    { kind: "money", amount: "$420/month", questionCount: 1 },
  );
  using harness = createMailboxHarness(
    { mails: [spendMail], counts: { open: 1, incoming: 0 } },
    [],
    {
      guidelines: "Approve recurring spend over $250 only with a cost breakdown.",
      messages: {
        [spendMail.id]: [
          {
            by: "agent",
            id: MailMessageId.make("00000000-0000-4000-8000-000000000095"),
            seq: 1,
            at: spendMail.sentAt,
            body: "See the [cost breakdown](card:costs) before approving.",
            questions: [
              {
                id: "approve",
                header: "Spend",
                question: "Approve the $420/month cluster?",
                card: "costs",
                options: [{ label: "Approve" }, { label: "Keep current tier" }],
              },
            ],
            cards: {
              costs: {
                title: "Monthly cost breakdown",
                preview: {
                  show: "bullets",
                  bullets: ["Primary db: $320/month", "Replica: $100/month"],
                },
                full: {
                  preset: "results",
                  rows: [
                    {
                      id: "primary",
                      title: "Primary database",
                      state: "info",
                      note: "$320/month",
                      detail: "4 vCPU / 16 GB RAM",
                    },
                  ],
                },
              },
            },
            files: [],
          },
        ],
      },
    },
  );
  await using screen = await render(
    <RegistryContext.Provider value={harness.registry}>
      <ToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <MailboxPage mailId={spendMail.id} />
          </SidebarProvider>
        </SharedTooltipProvider>
      </ToastProvider>
    </RegistryContext.Provider>,
    { router: `/mailbox/${spendMail.id}` },
  );

  await expect.element(screen.getByText(/· \$420\/month/)).toBeVisible();
  const guidelinesTrigger = screen.getByRole("button", { name: /Spend guidelines/ });
  await expect.element(guidelinesTrigger).toBeVisible();
  await guidelinesTrigger.click();
  const guidelineText = screen.getByText(
    "Approve recurring spend over $250 only with a cost breakdown.",
  );
  await expect.element(guidelineText).toBeVisible();
  const rect = guidelineText.element().getBoundingClientRect();
  guidelineText.element().dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerType: "mouse",
      clientX: rect.left + 16,
      clientY: rect.top + rect.height / 2,
    }),
  );
  expect(page.getByRole("button", { name: "Comment on section" }).query()).toBeNull();

  await screen.getByRole("button", { name: "cost breakdown" }).click();
  const dialog = page.getByRole("dialog", { name: "Monthly cost breakdown" });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /Primary database/ }).click();
  await dialog.getByRole("button", { name: "Comment", exact: true }).click();
  await dialog.getByRole("textbox").fill("Use 8 GB RAM first");
  await dialog.getByRole("button", { name: "Save comment", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(screen.getByText("1 comment ready")).toBeVisible();
  await expect.element(screen.getByText("Use 8 GB RAM first")).toBeVisible();
});

it("renders a card in a bundled mail alongside a policy-agent question", async () => {
  await page.viewport(1280, 800);
  const bundledId = MailId.make("00000000-0000-4000-8000-000000000042");
  const bundledMail = summaryMail(
    bundledId,
    "Release v2.5 to staging?",
    { state: "open" },
    {
      questionCount: 2,
      bundle: { id: bundledId, title: "Staging releases", message: "Two staging requests" },
    },
  );
  using harness = createMailboxHarness(
    { mails: [bundledMail], counts: { open: 1, incoming: 0 } },
    [],
    {
      messages: {
        [bundledMail.id]: [
          {
            by: "agent",
            id: MailMessageId.make("00000000-0000-4000-8000-000000000096"),
            seq: 1,
            at: bundledMail.sentAt,
            body: "Review [14 contract checks](card:checks) before staging.",
            questions: [
              {
                id: "ship",
                header: "Staging",
                question: "Ship v2.5 to staging?",
                card: "checks",
                options: [{ label: "Ship" }, { label: "Hold" }],
              },
              {
                id: "policy-agent:1",
                header: "Policy",
                question: "Allow automatic staging deploys?",
                askedBy: "policy_agent",
                options: [{ label: "Yes" }, { label: "Ask me" }],
              },
            ],
            cards: {
              checks: {
                title: "14 contract checks",
                preview: { show: "bullets", bullets: ["13 passed, 1 warning"] },
                full: {
                  preset: "results",
                  rows: [
                    {
                      id: "latency",
                      title: "Receipt PDF latency",
                      state: "warning",
                      detail: "p95 1.8s",
                    },
                  ],
                },
              },
            },
            files: [],
          },
        ],
      },
    },
  );
  await using screen = await render(
    <RegistryContext.Provider value={harness.registry}>
      <ToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <MailboxPage mailId={bundledMail.id} />
          </SidebarProvider>
        </SharedTooltipProvider>
      </ToastProvider>
    </RegistryContext.Provider>,
    { router: `/mailbox/${bundledMail.id}` },
  );

  await screen.getByRole("button", { name: "Ship v2.5 to staging?" }).click();
  const dialog = page.getByRole("dialog", { name: "14 contract checks" });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /Receipt PDF latency/ }).click();
  await dialog.getByRole("button", { name: "Comment", exact: true }).click();
  await dialog.getByRole("textbox").fill("Watch PDF p95 after deploy");
  await dialog.getByRole("button", { name: "Save comment", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(screen.getByText("1 comment ready")).toBeVisible();

  const policyGroup = screen.getByRole("group", { name: "Allow automatic staging deploys?" });
  await policyGroup.getByRole("button", { name: "Ask me" }).click();
  await expect
    .element(policyGroup.getByRole("button", { name: "Ask me" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(screen.getByText("1 comment ready")).toBeVisible();
});
