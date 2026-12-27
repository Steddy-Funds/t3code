import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { VERY_LONG_DOCUMENT_CHARS } from "@t3tools/client-runtime/state/mailDocuments";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  EnvironmentId,
  MAIL_DOCUMENT_MAX_BYTES,
  type MailComment,
  MailFile,
  MailId,
  MailMessageId,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { assetEnvironment } from "~/state/assets";
import { environmentSession } from "~/state/session";

import { render } from "../../../../test/render";
import { MailCommentStrip } from "../MailCommentStrip";
import { MailPinsProvider } from "../MailPins";
import { MailTextCommentsProvider, MailTextCommentViewport } from "../MailTextComments";
import { MailText } from "../MailText";
import { SentMailComments } from "../SentMailComments";
import { MailDocumentBody } from "./MailDocuments";

const environmentId = EnvironmentId.make("mail-docs-env");

const makeHash = (prefix: string) =>
  MailFile.fields.sha256.make(prefix.padEnd(64, "0").slice(0, 64));

const makeMailId = (suffix: string) =>
  MailId.make(`3f2b8c1e-5d4a-4c6b-9e7f-${suffix.padStart(12, "0")}`);

const makeFile = (
  sha256: MailFile["sha256"],
  name: string,
  overrides: Partial<{
    readonly mimeType: string;
    readonly state: "here" | "arriving" | "failed" | "left_with_sender";
    readonly bytes: number;
  }> = {},
) => ({
  sha256,
  name,
  mimeType: overrides.mimeType ?? "text/markdown",
  bytes: overrides.bytes ?? 256,
  state: overrides.state ?? "here",
});

function mockConnection() {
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

function Subject({
  mailId,
  message,
  later,
  sentComments,
  fileName,
  onReply,
}: {
  readonly mailId: MailId;
  readonly message: AgentMailMessage;
  readonly later?: AgentMailMessage;
  readonly sentComments?: ReadonlyArray<MailComment>;
  readonly fileName?: string;
  readonly onReply?: (reply: MailReply) => void;
}) {
  const [reply, setReply] = useState<MailReply>({ text: "", answers: {}, comments: [], files: [] });
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const agentMessages = later ? [message, later] : [message];
  const messages: ReadonlyArray<MailMessageView> =
    sentComments && sentComments.length > 0
      ? [
          ...agentMessages,
          {
            id: MailMessageId.make("3f2b8c1e-5d4a-4c6b-9e7f-000000000099"),
            seq: agentMessages.length + 1,
            at: "2026-12-25T20:10:00.000Z",
            by: "user",
            lastSeen: 1,
            surface: "web",
            reply: { text: "", answers: {}, comments: [...sentComments], files: [] },
            delivery: { reached: "thread", at: "2026-12-25T20:10:01.000Z" },
          },
        ]
      : agentMessages;
  const change = (update: (current: MailReply) => MailReply) => {
    setReply((current) => {
      const next = update(current);
      onReply?.(next);
      return next;
    });
    return true;
  };
  return (
    <MailPinsProvider
      mailRef={{ environmentId, mailId }}
      machine="Laptop"
      messages={messages}
      comments={reply.comments}
      canComment
      onChange={change}
    >
      <MailTextCommentsProvider
        environmentId={environmentId}
        mailId={mailId}
        messages={messages}
        comments={reply.comments}
        canComment
        onChange={(update) => void change(update)}
      >
        <div ref={setViewport} className="mx-auto w-full max-w-172 p-4">
          <MailTextCommentViewport viewport={viewport}>
            {fileName !== undefined ? (
              <MailDocumentBody
                environmentId={environmentId}
                mailId={mailId}
                message={message}
                machine="Laptop"
                fileName={fileName}
              />
            ) : (
              agentMessages.map((said) => (
                <MailText key={said.id} environmentId={environmentId} message={said} />
              ))
            )}
          </MailTextCommentViewport>
          {sentComments && sentComments.length > 0 ? (
            <div className="mt-4" data-test-sent-comments="">
              <SentMailComments comments={sentComments} />
            </div>
          ) : null}
          <div className="mt-6">
            <MailCommentStrip />
          </div>
        </div>
      </MailTextCommentsProvider>
    </MailPinsProvider>
  );
}

describe("MailDocuments", () => {
  it("shows a numbered contents grid without file names, loads documents lazily, and omits them from mail files", async () => {
    await page.viewport(1280, 800);
    using _connection = mockConnection();
    const h1 = makeHash("1a");
    const h2 = makeHash("1b");
    const h3 = makeHash("1c");
    const hCsv = makeHash("1d");
    const urls = new Map<string, string>([
      [h1, "/__test-mail-docs/1/partitioning.md"],
      [h2, "/__test-mail-docs/1/rollout.md"],
      [h3, "/__test-mail-docs/1/guardrails.md"],
      [hCsv, "/__test-mail-docs/1/metrics.csv"],
    ]);
    const bodies = new Map<string, string>([
      [
        `${location.origin}/__test-mail-docs/1/partitioning.md`,
        "## Context & Failure Mode\n\nShard `jobs_pending` into 16 tenant-hash partitions.",
      ],
      [
        `${location.origin}/__test-mail-docs/1/rollout.md`,
        "## Dual-Write Rollout\n\nRun a 72-hour reversible shadow consumer before cutover.",
      ],
      [
        `${location.origin}/__test-mail-docs/1/guardrails.md`,
        "## Cost & Guardrails\n\nAlert immediately if P99 enqueue exceeds 50 ms.",
      ],
    ]);

    using _addresses = vi
      .spyOn(assetEnvironment, "createUrl")
      .mockImplementation(({ input: { resource } }) =>
        Atom.make(
          AsyncResult.success({
            relativeUrl:
              resource._tag === "mail-file" ? (urls.get(resource.sha256) ?? "/missing") : "/other",
            expiresAt: 4_000_000_000_000,
          }),
        ),
      );
    const fetched: Array<string> = [];
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (bodies.has(url)) {
        fetched.push(url);
        return Promise.resolve(new Response(bodies.get(url), { status: 200 }));
      }
      return realFetch(input, init);
    });

    const message = {
      id: "m-three",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: "Recommendation: shard `jobs_pending` into 16 partitions.",
      documents: [
        { title: "Partitioning strategy", file: "partitioning.md" },
        { title: "Rollout plan", file: "rollout.md" },
        { title: "Cost & guardrails", file: "guardrails.md" },
      ],
      files: [
        makeFile(h1, "partitioning.md"),
        makeFile(h2, "rollout.md"),
        makeFile(h3, "guardrails.md"),
        makeFile(hCsv, "metrics.csv", { mimeType: "text/csv" }),
      ],
    } as unknown as AgentMailMessage;

    await using screen = await render(<Subject mailId={makeMailId("1")} message={message} />);

    await expect.element(screen.getByText("Context & Failure Mode")).toBeVisible();
    expect(fetched).toEqual([`${location.origin}/__test-mail-docs/1/partitioning.md`]);

    const visibleText = document.body.textContent ?? "";
    expect(visibleText).not.toContain("partitioning.md");
    expect(visibleText).not.toContain("rollout.md");
    expect(visibleText).not.toContain("guardrails.md");
    expect(visibleText).toContain("metrics.csv");

    const toc = screen.getByRole("navigation", { name: "Contents" });
    await toc.getByRole("button", { name: /Rollout plan/ }).click();
    await expect.element(screen.getByText("Dual-Write Rollout")).toBeVisible();
    expect(fetched).toHaveLength(2);

    const pager = document.querySelector("[data-mail-documents-pager]") as HTMLElement;
    expect(pager).not.toBeNull();
    await page
      .elementLocator(pager)
      .getByRole("button", { name: /Cost & guardrails/ })
      .click();
    await expect
      .element(screen.getByText("Alert immediately if P99 enqueue exceeds 50 ms."))
      .toBeVisible();
    expect(fetched).toHaveLength(3);

    await page
      .elementLocator(pager)
      .getByRole("button", { name: /Rollout plan/ })
      .click();
    await expect.element(screen.getByText("Dual-Write Rollout")).toBeVisible();
    expect(fetched).toHaveLength(3);

    await toc.getByRole("button", { name: /Partitioning strategy/ }).click();
    await expect.element(screen.getByText("Context & Failure Mode")).toBeVisible();
    expect(fetched).toHaveLength(3);
  });

  it("renders nine parts in a grid on desktop and collapses into a phone switcher on narrow widths", async () => {
    await page.viewport(1280, 800);
    using _connection = mockConnection();
    const titles = [
      "Architecture overview",
      "Auth & sessions",
      "Webhook queue",
      "Billing sync",
      "Search index",
      "Mobile offline",
      "Rollout phases",
      "Rollback triggers",
      "Cost & limits",
    ];
    const docs = titles.map((title, index) => ({ title, file: `part-0${index + 1}.md` }));
    const files = docs.map((doc, index) => makeFile(makeHash(`2${index}`), doc.file));
    const byHash = new Map(
      files.map((f, index) => [f.sha256, { file: f.name, title: titles[index]! }]),
    );

    using _addresses = vi
      .spyOn(assetEnvironment, "createUrl")
      .mockImplementation(({ input: { resource } }) =>
        Atom.make(
          AsyncResult.success({
            relativeUrl:
              resource._tag === "mail-file"
                ? `/__test-mail-docs/2/${byHash.get(resource.sha256)?.file ?? "x"}`
                : "/other",
            expiresAt: 4_000_000_000_000,
          }),
        ),
      );
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/__test-mail-docs/2/")) {
        const name = url.split("/").at(-1)!;
        const entry = docs.find((d) => d.file === name);
        return Promise.resolve(
          new Response(`## ${entry?.title ?? ""}\n\nDetails for ${entry?.title ?? ""}.`, {
            status: 200,
          }),
        );
      }
      return realFetch(input, init);
    });

    const message = {
      id: "m-nine",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: "Q1 roadmap plan.",
      documents: docs,
      files,
    } as unknown as AgentMailMessage;

    await using screen = await render(<Subject mailId={makeMailId("2")} message={message} />);
    await expect.element(screen.getByText("Details for Architecture overview.")).toBeVisible();

    const toc = screen.getByRole("navigation", { name: "Contents" });
    await expect.element(toc.getByRole("button", { name: /Cost & limits/ })).toBeVisible();
    expect(document.body.textContent ?? "").not.toContain("part-01.md");

    await page.viewport(390, 844);
    const switcher = screen.getByRole("button", { name: /\/ 9/ });
    await expect.element(switcher).toBeVisible();
    await expect.element(switcher).toHaveTextContent("1. Architecture overview1 / 9");

    await switcher.click();
    const list = page.elementLocator(
      document.querySelector("[data-mail-documents-switcher-list]") as HTMLElement,
    );
    await expect.element(list).toBeVisible();
    await list.getByRole("button", { name: /Webhook queue/ }).click();

    await expect.element(screen.getByText("Details for Webhook queue.")).toBeVisible();
    await expect.element(switcher).toHaveTextContent("3. Webhook queue3 / 9");
    expect(document.querySelector("[data-mail-documents-switcher-list]")).toBeNull();

    await switcher.click();
    expect(document.querySelector("[data-mail-documents-switcher-list]")).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(document.querySelector("[data-mail-documents-switcher-list]")).toBeNull();
  });

  it("handles loading, arriving, failed with retry, and very long document states without leaking file names", async () => {
    await page.viewport(1280, 800);
    using _connection = mockConnection();
    const hLoading = makeHash("3a");
    const hArriving = makeHash("3b");
    const hFailed = makeHash("3c");
    const hFlaky = makeHash("3d");
    const hLong = makeHash("3e");

    const urlMap = new Map<string, string>([
      [hLoading, "/__test-mail-docs/3/loading.md"],
      [hFlaky, "/__test-mail-docs/3/flaky.md"],
      [hLong, "/__test-mail-docs/3/long.md"],
    ]);
    using _addresses = vi
      .spyOn(assetEnvironment, "createUrl")
      .mockImplementation(({ input: { resource } }) =>
        Atom.make(
          AsyncResult.success({
            relativeUrl:
              resource._tag === "mail-file"
                ? (urlMap.get(resource.sha256) ?? "/missing")
                : "/other",
            expiresAt: 4_000_000_000_000,
          }),
        ),
      );

    let resolveSlow!: (value: Response) => void;
    const slowPromise = new Promise<Response>((resolve) => {
      resolveSlow = resolve;
    });
    let flakyAttempts = 0;
    const longEndMarker = "END_OF_VERY_LONG_DOCUMENT_MARKER";
    const repeatedParagraph = `${"Queue partitioning notes for tenant workloads. ".repeat(12)}\n\n`;
    const repeatCount = Math.ceil((VERY_LONG_DOCUMENT_CHARS + 12_000) / repeatedParagraph.length);
    const veryLongMarkdown = `## Start of Spec\n\n${repeatedParagraph.repeat(repeatCount)}## Final Section\n\n${longEndMarker}`;

    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/__test-mail-docs/3/loading.md")) return slowPromise;
      if (url.endsWith("/__test-mail-docs/3/flaky.md")) {
        flakyAttempts += 1;
        if (flakyAttempts === 1) return Promise.resolve(new Response("error", { status: 503 }));
        return Promise.resolve(
          new Response("## Recovered\n\nLoaded after retry.", { status: 200 }),
        );
      }
      if (url.endsWith("/__test-mail-docs/3/long.md")) {
        return Promise.resolve(new Response(veryLongMarkdown, { status: 200 }));
      }
      return realFetch(input, init);
    });

    const message = {
      id: "m-states",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: "Plan states.",
      documents: [
        { title: "Slow part", file: "loading.md" },
        { title: "Arriving part", file: "arriving.md" },
        { title: "Missing part", file: "failed.md" },
        { title: "Flaky part", file: "flaky.md" },
        { title: "Very long spec", file: "long.md" },
      ],
      files: [
        makeFile(hLoading, "loading.md"),
        makeFile(hArriving, "arriving.md", { state: "arriving" }),
        makeFile(hFailed, "failed.md", { state: "failed" }),
        makeFile(hFlaky, "flaky.md"),
        makeFile(hLong, "long.md"),
      ],
    } as unknown as AgentMailMessage;

    await using screen = await render(<Subject mailId={makeMailId("3")} message={message} />);
    await expect.element(screen.getByRole("status", { name: "Loading document" })).toBeVisible();
    resolveSlow(new Response("## Slow Ready\n\nFinished loading.", { status: 200 }));
    await expect.element(screen.getByText("Finished loading.")).toBeVisible();

    const toc = screen.getByRole("navigation", { name: "Contents" });
    await toc.getByRole("button", { name: /Arriving part/ }).click();
    await expect.element(screen.getByText("This document is still arriving.")).toBeVisible();

    await toc.getByRole("button", { name: /Missing part/ }).click();
    await expect.element(screen.getByText("This document didn't arrive.")).toBeVisible();

    await toc.getByRole("button", { name: /Flaky part/ }).click();
    await expect.element(screen.getByText("This document couldn't be loaded.")).toBeVisible();
    await screen.getByRole("button", { name: "Try again" }).click();
    await expect.element(screen.getByText("Loaded after retry.")).toBeVisible();

    await toc.getByRole("button", { name: /Very long spec/ }).click();
    await expect.element(screen.getByText("Start of Spec")).toBeVisible();
    await expect
      .element(screen.getByText("Showing the first part of a long document."))
      .toBeVisible();
    expect(document.body.textContent ?? "").not.toContain(longEndMarker);

    await screen.getByRole("button", { name: "Show the rest" }).click();
    await expect.element(screen.getByText(longEndMarker)).toBeVisible();

    const text = document.body.textContent ?? "";
    for (const secret of ["loading.md", "arriving.md", "failed.md", "flaky.md", "long.md"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("saves section and table-row comments on a document into the same reply strip with file set", async () => {
    await page.viewport(1280, 800);
    using _connection = mockConnection();
    const h1 = makeHash("4a");
    const h2 = makeHash("4b");

    using _addresses = vi
      .spyOn(assetEnvironment, "createUrl")
      .mockImplementation(({ input: { resource } }) =>
        Atom.make(
          AsyncResult.success({
            relativeUrl:
              resource._tag === "mail-file" && resource.sha256 === h1
                ? "/__test-mail-docs/4/partitioning.md"
                : "/__test-mail-docs/4/rollout.md",
            expiresAt: 4_000_000_000_000,
          }),
        ),
      );
    const markdown = [
      "## Benchmark Comparison",
      "",
      "Each candidate ran against a replayed 2-hour trace.",
      "",
      "| Strategy | P99 enqueue | Effort |",
      "| --- | --- | --- |",
      "| Hash by tenant | 11 ms | 2 days |",
      "| Range by region | 14 ms | 4 days |",
    ].join("\n");
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/__test-mail-docs/4/partitioning.md")) {
        return Promise.resolve(new Response(markdown, { status: 200 }));
      }
      if (url.endsWith("/__test-mail-docs/4/rollout.md")) {
        return Promise.resolve(new Response("## Rollout\n\nStage by stage.", { status: 200 }));
      }
      return realFetch(input, init);
    });

    const message = {
      id: "m-comments",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: "See [rollout.md](rollout.md) for the cutover.",
      documents: [
        { title: "Partitioning strategy", file: "partitioning.md" },
        { title: "Rollout plan", file: "rollout.md" },
      ],
      files: [makeFile(h1, "partitioning.md"), makeFile(h2, "rollout.md")],
    } as unknown as AgentMailMessage;

    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <Subject mailId={makeMailId("4")} message={message} onReply={onReply} />,
    );
    await expect.element(screen.getByText("Range by region")).toBeVisible();

    const row = Array.from(document.querySelectorAll("tbody tr")).find((tr) =>
      tr.textContent?.includes("Range by region"),
    ) as HTMLTableRowElement;
    expect(row).toBeDefined();
    const rowRect = row.getBoundingClientRect();
    row.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerType: "mouse",
        clientX: rowRect.left + 16,
        clientY: rowRect.top + rowRect.height / 2,
      }),
    );

    const rowTrigger = page.getByRole("button", { name: "Comment on table row" });
    await expect.element(rowTrigger).toBeVisible();
    await rowTrigger.click();
    const editor = page.getByRole("textbox");
    await editor.fill("Keep region routing out of Q1");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(editor).not.toBeInTheDocument();

    const paragraph = Array.from(document.querySelectorAll("p")).find((p) =>
      p.textContent?.includes("replayed 2-hour trace"),
    ) as HTMLParagraphElement;
    expect(paragraph).toBeDefined();
    const pRect = paragraph.getBoundingClientRect();
    paragraph.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerType: "mouse",
        clientX: pRect.left + 16,
        clientY: pRect.top + pRect.height / 2,
      }),
    );

    const sectionTrigger = page.getByRole("button", { name: "Comment on section" });
    await expect.element(sectionTrigger).toBeVisible();
    await sectionTrigger.click();
    await editor.fill("Check Redwood shard collision");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(editor).not.toBeInTheDocument();

    const saved = onReply.mock.lastCall?.[0].comments ?? [];
    expect(saved).toHaveLength(2);
    expect(saved.map((c) => (c.on.what === "text" ? [c.on.file, c.text] : null))).toEqual([
      ["partitioning.md", "Keep region routing out of Q1"],
      ["partitioning.md", "Check Redwood shard collision"],
    ]);

    const toc = screen.getByRole("navigation", { name: "Contents" });
    await expect.element(toc.getByRole("img", { name: "2 comments" })).toBeVisible();
    await expect.element(screen.getByText("2 comments ready")).toBeVisible();
    expect(document.body.textContent ?? "").not.toContain("partitioning.md");

    expect(document.body.textContent).not.toContain("rollout.md");
    await screen.getByRole("button", { name: "Rollout plan", exact: true }).click();
    await expect.element(screen.getByText("Stage by stage.")).toBeVisible();
    await screen
      .getByRole("button", {
        name: "Partitioning strategy · Row: Range by region Keep region routing out of Q1",
        exact: true,
      })
      .click();
    await expect.element(screen.getByRole("row", { name: /Range by region/ })).toBeVisible();
    await expect.element(editor).toHaveValue("Keep region routing out of Q1");
    await userEvent.keyboard("{Escape}");
    await expect.element(editor).not.toBeInTheDocument();
    expect(onReply.mock.lastCall?.[0].comments).toEqual(saved);

    await screen
      .getByRole("button", { name: /Remove comment on/ })
      .first()
      .click();
    await expect.element(toc.getByRole("img", { name: "1 comment" })).toBeVisible();
    await expect.element(screen.getByText("1 comment ready")).toBeVisible();
  });

  it("opens a card's file without contents and saves a comment on that file", async () => {
    await page.viewport(1280, 800);
    using _connection = mockConnection();
    const message: AgentMailMessage = {
      id: MailMessageId.make("3f2b8c1e-5d4a-4c6b-9e7f-000000000007"),
      seq: 7,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: "Compare the two plans.",
      files: [makeFile(makeHash("7a"), "first.md"), makeFile(makeHash("7b"), "second.md")],
    };
    using _addresses = vi
      .spyOn(assetEnvironment, "createUrl")
      .mockImplementation(({ input: { resource } }) =>
        Atom.make(
          AsyncResult.success({
            relativeUrl:
              resource._tag === "mail-file" && resource.sha256 === makeHash("7b")
                ? "/__test-mail-docs/7/second"
                : "/other",
            expiresAt: 4_000_000_000_000,
          }),
        ),
      );
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (input === `${location.origin}/__test-mail-docs/7/second`) {
        return Promise.resolve(new Response("Switch regions on Monday."));
      }
      return realFetch(input, init);
    });
    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <Subject mailId={makeMailId("7")} message={message} fileName="second.md" onReply={onReply} />,
    );
    const passage = screen.getByText("Switch regions on Monday.");
    await expect.element(passage).toBeVisible();
    await expect.element(screen.getByRole("navigation")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("second.md");
    await passage.hover();
    await page.getByRole("button", { name: "Comment on section" }).click();
    await page.getByRole("textbox").fill("Move it to Tuesday");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(screen.getByText("1 comment ready")).toBeVisible();
    expect(onReply.mock.lastCall?.[0].comments).toMatchObject([
      {
        seq: 7,
        text: "Move it to Tuesday",
        on: { what: "text", file: "second.md", quote: "Switch regions on Monday." },
      },
    ]);
  });

  it("keeps a comment on a later reply's document when the first message uses the same file name", async () => {
    await page.viewport(1280, 800);
    using _connection = mockConnection();
    const version = (seq: number, title: string): AgentMailMessage => ({
      id: MailMessageId.make(`3f2b8c1e-5d4a-4c6b-9e7f-00000000000${seq}`),
      seq,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: `Review ${seq}`,
      documents: [{ title, file: "plan.md" }],
      files: [makeFile(makeHash(`6${seq}`), "plan.md")],
    });
    using _addresses = vi
      .spyOn(assetEnvironment, "createUrl")
      .mockImplementation(({ input: { resource } }) =>
        Atom.make(
          AsyncResult.success({
            relativeUrl:
              resource._tag === "mail-file" && resource.sha256 === makeHash("61")
                ? "/__test-mail-docs/6/original"
                : "/__test-mail-docs/6/revised",
            expiresAt: 4_000_000_000_000,
          }),
        ),
      );
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/__test-mail-docs/6/original"))
        return Promise.resolve(new Response("Start with one region."));
      if (url.endsWith("/__test-mail-docs/6/revised"))
        return Promise.resolve(new Response("Start with two regions."));
      return realFetch(input, init);
    });
    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <Subject
        mailId={makeMailId("6")}
        message={version(1, "Original plan")}
        later={version(2, "Revised plan")}
        onReply={onReply}
      />,
    );
    await expect.element(screen.getByText("Start with one region.")).toBeVisible();
    const revised = screen.getByText("Start with two regions.");
    await expect.element(revised).toBeVisible();
    expect(document.body.textContent).not.toContain("plan.md");
    await revised.hover();
    await page.getByRole("button", { name: "Comment on section" }).click();
    await page.getByRole("textbox").fill("Use the revised rollout");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(screen.getByText("1 comment ready")).toBeVisible();
    expect(onReply.mock.lastCall?.[0].comments).toMatchObject([
      {
        seq: 2,
        text: "Use the revised rollout",
        on: { what: "text", file: "plan.md", quote: "Start with two regions." },
      },
    ]);
    const contents = screen.getByRole("navigation", { name: "Contents" });
    await expect.element(contents.last().getByRole("img", { name: "1 comment" })).toBeVisible();
    await expect.element(contents.first().getByRole("img")).not.toBeInTheDocument();
  });

  it("leaves non-Markdown and oversized files listed in documents among downloads without fetching them", async () => {
    await page.viewport(1280, 800);
    using _connection = mockConnection();
    const hPlan = makeHash("8a");
    const hPdf = makeHash("8b");
    const hHuge = makeHash("8c");
    const urls = new Map<string, string>([
      [hPlan, "/__test-mail-docs/8/plan.md"],
      [hPdf, "/__test-mail-docs/8/report.pdf"],
      [hHuge, "/__test-mail-docs/8/huge.md"],
    ]);
    using _addresses = vi
      .spyOn(assetEnvironment, "createUrl")
      .mockImplementation(({ input: { resource } }) =>
        Atom.make(
          AsyncResult.success({
            relativeUrl:
              resource._tag === "mail-file" ? (urls.get(resource.sha256) ?? "/missing") : "/other",
            expiresAt: 4_000_000_000_000,
          }),
        ),
      );
    const fetched: Array<string> = [];
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/__test-mail-docs/8/")) {
        fetched.push(url);
        return Promise.resolve(new Response("## Valid Plan\n\nReady to read.", { status: 200 }));
      }
      return realFetch(input, init);
    });

    const message = {
      id: "m-invalid-docs",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: "See attached files.",
      documents: [
        { title: "Valid plan", file: "plan.md" },
        { title: "Report PDF", file: "report.pdf" },
        { title: "Huge spec", file: "huge.md" },
      ],
      files: [
        makeFile(hPlan, "plan.md"),
        makeFile(hPdf, "report.pdf", { mimeType: "application/pdf" }),
        makeFile(hHuge, "huge.md", { bytes: MAIL_DOCUMENT_MAX_BYTES + 1 }),
      ],
    } as unknown as AgentMailMessage;

    await using screen = await render(<Subject mailId={makeMailId("8")} message={message} />);
    await expect.element(screen.getByText("Ready to read.")).toBeVisible();
    expect(fetched).toEqual([`${location.origin}/__test-mail-docs/8/plan.md`]);

    const toc = screen.getByRole("navigation", { name: "Contents" });
    expect(toc.element().textContent ?? "").toContain("Valid plan");
    expect(toc.element().textContent ?? "").not.toContain("Report PDF");
    expect(toc.element().textContent ?? "").not.toContain("Huge spec");
    expect(document.body.textContent ?? "").toContain("report.pdf");
    expect(document.body.textContent ?? "").toContain("huge.md");

    await using direct = await render(
      <Subject mailId={makeMailId("8")} message={message} fileName="report.pdf" />,
    );
    await expect.element(direct.getByText("report.pdf").first()).toBeVisible();
    expect(fetched).toEqual([`${location.origin}/__test-mail-docs/8/plan.md`]);
  });

  it("resolves relative pictures and heading links, scrolls already-open documents, and names the document on waiting and sent comments", async () => {
    await page.viewport(1280, 800);
    using _connection = mockConnection();
    const hPart = makeHash("9a");
    const hRoll = makeHash("9b");
    const hArch = makeHash("9c");
    const urls = new Map<string, string>([
      [hPart, "/__test-mail-docs/9/partitioning.md"],
      [hRoll, "/__test-mail-docs/9/rollout.md"],
      [
        hArch,
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=",
      ],
    ]);
    using _addresses = vi
      .spyOn(assetEnvironment, "createUrl")
      .mockImplementation(({ input: { resource } }) =>
        Atom.make(
          AsyncResult.success({
            relativeUrl:
              resource._tag === "mail-file" ? (urls.get(resource.sha256) ?? "/missing") : "/other",
            expiresAt: 4_000_000_000_000,
          }),
        ),
      );
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/__test-mail-docs/9/partitioning.md")) {
        return Promise.resolve(
          new Response(
            "## Overview\n\n![Architecture](images/arch.png)\n\nSee [Phase 2](../rollout.md#phase-2).",
            { status: 200 },
          ),
        );
      }
      if (url.endsWith("/__test-mail-docs/9/rollout.md")) {
        return Promise.resolve(
          new Response(
            "## Intro\n\nPrep work.\n\n## Phase 2\n\nCutover steps.\n\n## Risks\n\nWatch queue depth.\n\nBack to [Intro](#intro).",
            { status: 200 },
          ),
        );
      }
      return realFetch(input, init);
    });

    const scrolled: Array<Element> = [];
    using _scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (
      this: HTMLElement,
    ) {
      scrolled.push(this);
    });

    const message = {
      id: "m-links",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: "Start with [Partitioning strategy](partitioning.md).",
      documents: [
        { title: "Partitioning strategy", file: "partitioning.md" },
        { title: "Rollout", file: "rollout.md" },
      ],
      files: [
        makeFile(hPart, "partitioning.md"),
        makeFile(hRoll, "rollout.md"),
        makeFile(hArch, "arch.png", { mimeType: "image/png" }),
      ],
    } as unknown as AgentMailMessage;

    const sentComments: ReadonlyArray<MailComment> = [
      {
        id: "sent-doc-1",
        seq: 1,
        text: "Monitor dead-letter queue too.",
        on: {
          what: "text",
          file: "rollout.md",
          heading: "Risks",
          quote: "Watch queue depth.",
          start: 40,
          end: 58,
          prefix: "",
          suffix: "",
        },
      },
    ];

    await using screen = await render(
      <Subject mailId={makeMailId("9")} message={message} sentComments={sentComments} />,
    );
    await expect.element(screen.getByText("Overview")).toBeVisible();

    const docBody = document.querySelector("[data-mail-document-state='ready']") as HTMLElement;
    await expect
      .element(page.elementLocator(docBody).getByRole("button", { name: "Open arch.png" }))
      .toBeVisible();
    await expect.poll(() => docBody.querySelector("img")).not.toBeNull();

    const sentBox = document.querySelector("[data-test-sent-comments]") as HTMLElement;
    expect(sentBox.textContent).toContain("Rollout · Risks");

    scrolled.length = 0;
    const nav = screen.getByRole("navigation", { name: "Contents" }).element();
    await screen.getByRole("button", { name: "Partitioning strategy", exact: true }).click();
    expect(scrolled).toContain(nav);

    scrolled.length = 0;
    await screen.getByRole("button", { name: "Phase 2", exact: true }).click();
    await expect.element(screen.getByText("Cutover steps.")).toBeVisible();
    await expect
      .poll(() => scrolled.some((el) => el.tagName === "H2" && el.textContent === "Phase 2"))
      .toBe(true);

    scrolled.length = 0;
    await screen.getByRole("button", { name: "Intro", exact: true }).click();
    await expect
      .poll(() => scrolled.some((el) => el.tagName === "H2" && el.textContent === "Intro"))
      .toBe(true);

    const risksParagraph = Array.from(document.querySelectorAll("p")).find((p) =>
      p.textContent?.includes("Watch queue depth."),
    ) as HTMLParagraphElement;
    expect(risksParagraph).toBeDefined();
    const rect = risksParagraph.getBoundingClientRect();
    risksParagraph.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerType: "mouse",
        clientX: rect.left + 16,
        clientY: rect.top + rect.height / 2,
      }),
    );
    await page.getByRole("button", { name: "Comment on section" }).click();
    await page.getByRole("textbox").fill("Add rollback trigger");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect
      .element(
        screen.getByRole("button", {
          name: "Rollout · Risks Add rollback trigger",
          exact: true,
        }),
      )
      .toBeVisible();
  });

  it("leaves a mail with one long body and no documents unchanged", async () => {
    await page.viewport(1280, 800);
    using _connection = mockConnection();
    const message = {
      id: "m-plain",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: "## Single Long Body\n\nNo table of contents here.",
      files: [],
    } as unknown as AgentMailMessage;

    await using screen = await render(<Subject mailId={makeMailId("5")} message={message} />);
    await expect.element(screen.getByText("No table of contents here.")).toBeVisible();
    expect(document.querySelector("[data-mail-documents]")).toBeNull();
  });
});
