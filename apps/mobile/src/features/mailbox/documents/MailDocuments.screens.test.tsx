import { RegistryContext } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { VERY_LONG_DOCUMENT_CHARS } from "@t3tools/client-runtime/state/mailDocuments";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  IsoDateTime,
  type MailComment,
  MailFile,
  type MailFileView,
  MailId,
  MailMessageId,
  type MailMessageView,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../../connection/catalog";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { assetEnvironment } from "../../../state/assets";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { serverEnvironment } from "../../../state/server";
import { environmentSession } from "../../../state/session";
import { AppearancePreferencesProvider } from "../../settings/appearance/AppearancePreferencesProvider";
import { MailPinsProvider } from "../MailPinsProvider";
import { MailTextCommentsProvider } from "../MailTextComments";
import { MailDocumentBody } from "./MailDocumentBody";
import { MailDocuments } from "./MailDocuments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-docs");
const MAIL_ID = MailId.make("00000000-0000-4000-8000-000000000201");
const AT = IsoDateTime.make("2026-12-26T00:00:00.000Z");
const hexHash = (digit: string) => digit.repeat(64);

const makeDocFile = (
  name: string,
  sha256: string,
  state: MailFileView["state"] = "here",
  mimeType = "text/markdown",
): MailFileView =>
  ({
    sha256,
    name,
    mimeType,
    bytes: 512,
    state,
  }) as unknown as MailFileView;

function makeRegistry(
  assets: Readonly<Record<string, { readonly url?: string; readonly failed?: boolean }>>,
) {
  const registry = AtomRegistry.make();
  const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  hold(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  hold(mobilePreferencesAtom, AsyncResult.success({}));
  hold(environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() });
  hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  hold(serverEnvironment.configValueAtom(ENV), null);
  hold(
    environmentSession.preparedConnectionValueAtom(ENV),
    Option.some({ httpBaseUrl: "https://desk.local" } as never),
  );
  hold(
    environmentSession.sessionStateAtom(ENV),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "session",
      },
      scopes: [AuthOrchestrationOperateScope],
    }),
  );

  for (const [sha256, entry] of Object.entries(assets)) {
    const atom = assetEnvironment.createUrl({
      environmentId: ENV,
      input: {
        resource: {
          _tag: "mail-file",
          mailId: MAIL_ID,
          sha256: MailFile.fields.sha256.make(sha256),
        },
      },
    });
    if (entry.failed) {
      hold(atom, AsyncResult.fail(new Error("asset failed")) as never);
    } else {
      hold(
        atom,
        AsyncResult.success({
          relativeUrl: entry.url ?? `/assets/${sha256}`,
          expiresAt: Date.UTC(2030, 0, 1),
        }) as never,
      );
    }
  }
  return registry;
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

async function renderNode(node: ReactNode, registry: AtomRegistry.AtomRegistry) {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(
      <RegistryContext value={registry}>
        <AppearancePreferencesProvider>{node}</AppearancePreferencesProvider>
      </RegistryContext>,
    );
  });
  return container;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (root !== null) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

function wrapDocuments(options: {
  readonly message: AgentMailMessage;
  readonly messages?: ReadonlyArray<MailMessageView>;
  readonly comments?: ReadonlyArray<MailComment>;
}) {
  const allMessages = options.messages ?? [options.message];
  const comments = options.comments ?? [];
  return (
    <MailPinsProvider
      mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
      machine="desk"
      messages={allMessages}
      comments={comments}
      canComment
      onChange={() => true}
    >
      <MailTextCommentsProvider
        mailId={MAIL_ID}
        messages={allMessages}
        comments={comments}
        canComment
        onChange={() => true}
      >
        <MailDocuments message={options.message} />
      </MailTextCommentsProvider>
    </MailPinsProvider>
  );
}

describe("MailDocuments on phone", () => {
  it("shows a single document header with title and comment badge, no switcher chevron, no pager, and never exposes its filename", async () => {
    const shaSingle = hexHash("1");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("## Summary\n\nSingle plan body.", { status: 200 }));
    const message: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000210"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Review this.",
      files: [makeDocFile("01-secret-plan.md", shaSingle)],
      documents: [{ file: "01-secret-plan.md", title: "Migration plan" }],
    } as unknown as AgentMailMessage;
    const comment: MailComment = {
      id: "c-single-1",
      seq: 1,
      on: {
        what: "text",
        file: "01-secret-plan.md",
        heading: "Summary",
        quote: "Summary",
        start: 0,
        end: 7,
        prefix: "",
        suffix: "",
      },
      text: "Check rollback",
    };

    const registry = makeRegistry({ [shaSingle]: { url: `/assets/${shaSingle}` } });
    const dom = await renderNode(wrapDocuments({ message, comments: [comment] }), registry);
    await flush();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dom.textContent).toContain("1. Migration plan");
    expect(dom.textContent).toContain("Single plan body.");
    expect(dom.textContent).not.toContain("01-secret-plan.md");
    expect(dom.textContent).not.toContain("1 / 1");
    expect(dom.querySelector("[aria-expanded]")).toBeNull();
    expect(dom.querySelector('[aria-label="1 comment"]')).not.toBeNull();
  });

  it("renders a collapsible multi-document switcher, lazily fetches on switch, shows badges, and navigates via pager and doc links", async () => {
    const shaDocA = hexHash("a");
    const shaDocB = hexHash("b");
    const shaDocC = hexHash("c");
    const bodies: Readonly<Record<string, string>> = {
      [`https://desk.local/assets/${shaDocA}`]:
        "## Overview\n\nSee [second-doc.md](second-doc.md#rollout) for details.",
      [`https://desk.local/assets/${shaDocB}`]:
        "## Rollout\n\nSecond document content ready to read.",
      [`https://desk.local/assets/${shaDocC}`]: "## Appendix\n\nThird document notes.",
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const body = bodies[url];
      return body ? new Response(body, { status: 200 }) : new Response("missing", { status: 404 });
    });

    const message: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000211"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Three parts.",
      files: [
        makeDocFile("first-doc.md", shaDocA),
        makeDocFile("second-doc.md", shaDocB),
        makeDocFile("third-doc.md", shaDocC),
      ],
      documents: [
        { file: "first-doc.md", title: "Overview" },
        { file: "second-doc.md", title: "Rollout plan" },
        { file: "third-doc.md", title: "Appendix" },
      ],
    } as unknown as AgentMailMessage;

    const waitingOnSecond: MailComment = {
      id: "c-doc-2",
      seq: 1,
      on: {
        what: "text",
        file: "second-doc.md",
        heading: "Rollout",
        quote: "Rollout",
        start: 0,
        end: 7,
        prefix: "",
        suffix: "",
      },
      text: "Add canary step",
    };

    const registry = makeRegistry({
      [shaDocA]: { url: `/assets/${shaDocA}` },
      [shaDocB]: { url: `/assets/${shaDocB}` },
      [shaDocC]: { url: `/assets/${shaDocC}` },
    });

    const dom = await renderNode(wrapDocuments({ message, comments: [waitingOnSecond] }), registry);
    await flush();

    // Only the active (1st) document was fetched lazily
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dom.textContent).toContain("1. Overview");
    expect(dom.textContent).toContain("1 / 3");
    // Filenames never leak in header or rewritten link label!
    expect(dom.textContent).not.toContain("first-doc.md");
    expect(dom.textContent).not.toContain("second-doc.md");
    expect(dom.textContent).toContain("Rollout plan");

    // Expand switcher to check all 3 items and badges
    const switcher = dom.querySelector<HTMLElement>('[aria-expanded="false"]');
    expect(switcher).not.toBeNull();
    await act(async () => {
      switcher!.click();
    });
    expect(dom.querySelector('[aria-expanded="true"]')).not.toBeNull();
    const item1 = dom.querySelector('[aria-label="1. Overview"]');
    const item2 = dom.querySelector<HTMLElement>('[aria-label^="2. Rollout plan"]');
    expect(item1?.getAttribute("aria-selected")).toBe("true");
    expect(item2?.getAttribute("aria-selected")).toBe("false");
    expect(item2?.getAttribute("aria-label")).toContain("1 comment");

    // Switch to 2nd doc via switcher -> lazily fetches 2nd doc and collapses switcher
    await act(async () => {
      item2!.click();
    });
    await flush();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(dom.textContent).toContain("Second document content ready to read.");
    expect(dom.textContent).toContain("2 / 3");
    expect(dom.querySelector('[aria-expanded="false"]')).not.toBeNull();

    // Use bottom Next pager to move to 3rd doc
    const nextButton = dom.querySelector<HTMLElement>('[aria-label="3. Appendix"]');
    expect(nextButton).not.toBeNull();
    await act(async () => {
      nextButton!.click();
    });
    await flush();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(dom.textContent).toContain("Third document notes.");
    expect(dom.textContent).toContain("3 / 3");

    // Use Previous pager back to 2nd doc, then to 1st doc, then click document link inside doc 1
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="2. Rollout plan"]')!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="1. Overview"]')!.click();
    });
    const docLink = dom.querySelector<HTMLAnchorElement>("a");
    expect(docLink?.textContent).toBe("Rollout plan");
    await act(async () => {
      docLink!.click();
    });
    expect(dom.textContent).toContain("2 / 3");
    expect(dom.textContent).toContain("Second document content ready to read.");
  });

  it("handles arriving, failed, left_with_sender, and HTTP load failure with Try again", async () => {
    const shaArr = hexHash("2");
    const shaFail = hexHash("3");
    const shaLeft = hexHash("4");
    const shaRetry = hexHash("5");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(new Response("## Recovered\n\nLoaded after retry.", { status: 200 }));

    const makeMsg = (file: MailFileView): AgentMailMessage =>
      ({
        id: MailMessageId.make("00000000-0000-4000-8000-000000000212"),
        seq: 1,
        at: AT,
        by: "agent",
        body: "",
        files: [file],
        documents: [{ file: file.name, title: "Status doc" }],
      }) as unknown as AgentMailMessage;

    const registry = makeRegistry({ [shaRetry]: { url: `/assets/${shaRetry}` } });

    const arrivingDom = await renderNode(
      wrapDocuments({ message: makeMsg(makeDocFile("a.md", shaArr, "arriving")) }),
      registry,
    );
    expect(arrivingDom.textContent).toContain("This document is still arriving.");

    const failedDom = await renderNode(
      wrapDocuments({ message: makeMsg(makeDocFile("f.md", shaFail, "failed")) }),
      registry,
    );
    expect(failedDom.textContent).toContain("This document didn't arrive.");
    expect(failedDom.querySelector('[role="alert"]')).not.toBeNull();

    const leftDom = await renderNode(
      wrapDocuments({ message: makeMsg(makeDocFile("l.md", shaLeft, "left_with_sender")) }),
      registry,
    );
    expect(leftDom.textContent).toContain("Still on desk: no room here");

    const retryDom = await renderNode(
      wrapDocuments({ message: makeMsg(makeDocFile("r.md", shaRetry, "here")) }),
      registry,
    );
    await flush();
    expect(retryDom.textContent).toContain("This document couldn't be loaded.");
    const retryButton = retryDom.querySelector<HTMLElement>('[aria-label="Try again"]');
    expect(retryButton).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("truncates very long documents with Show the rest and auto-expands past a comment offset", async () => {
    const shaLong = hexHash("6");
    const tailMarker = "TAIL_MARKER_AT_END";
    const longBody = `${"Paragraph of text.\n\n".repeat(
      Math.ceil(VERY_LONG_DOCUMENT_CHARS / 20) + 10,
    )}${tailMarker}`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(longBody, { status: 200 }));

    const message: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000213"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "",
      files: [makeDocFile("long.md", shaLong)],
      documents: [{ file: "long.md", title: "Long spec" }],
    } as unknown as AgentMailMessage;

    const registry = makeRegistry({ [shaLong]: { url: `/assets/${shaLong}` } });
    const dom = await renderNode(wrapDocuments({ message }), registry);
    await flush();

    expect(dom.textContent).toContain("Showing the first part of a long document.");
    expect(dom.textContent).not.toContain(tailMarker);

    // Comment past the fold auto-expands so the comment stays anchored
    const tailOffset = longBody.indexOf(tailMarker);
    const tailComment: MailComment = {
      id: "c-tail",
      seq: 1,
      on: {
        what: "text",
        file: "long.md",
        quote: tailMarker,
        start: tailOffset,
        end: tailOffset + tailMarker.length,
        prefix: "",
        suffix: "",
      },
      text: "Check tail",
    };
    await renderNode(wrapDocuments({ message, comments: [tailComment] }), registry);
    await flush();
    expect(dom.textContent).toContain(tailMarker);
    expect(dom.textContent).toContain("Check tail");
  });

  it("supports standalone MailDocumentBody with allowPlainText and custom onOpenPicture", async () => {
    const shaPlain = hexHash("7");
    const shaNotes = hexHash("9");
    const shaPic = hexHash("8");
    const onOpenPicture = vi.fn();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes(shaPlain)) {
        return new Response("Plain_release_note without markdown parsing.", { status: 200 });
      }
      return new Response("Markdown release note with [shot](shot.png).", { status: 200 });
    });
    const message: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000214"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "",
      files: [
        makeDocFile("notes.txt", shaPlain, "here", "text/plain"),
        makeDocFile("notes.md", shaNotes, "here", "text/markdown"),
        makeDocFile("shot.png", shaPic, "here", "image/png"),
      ],
      documents: [],
    } as unknown as AgentMailMessage;

    const registry = makeRegistry({
      [shaPlain]: { url: `/assets/${shaPlain}` },
      [shaNotes]: { url: `/assets/${shaNotes}` },
      [shaPic]: { url: `/assets/${shaPic}` },
    });
    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={[message]}
        comments={[]}
        canComment
        onChange={() => true}
      >
        <MailDocumentBody
          environmentId={ENV}
          mailId={MAIL_ID}
          machine="desk"
          message={message}
          fileName="notes.txt"
          allowPlainText
          onOpenPicture={onOpenPicture}
        />
        <MailDocumentBody
          environmentId={ENV}
          mailId={MAIL_ID}
          machine="desk"
          message={message}
          fileName="notes.md"
          allowPlainText
          onOpenPicture={onOpenPicture}
        />
      </MailPinsProvider>,
      registry,
    );
    await flush();

    expect(dom.textContent).toContain("Plain_release_note without markdown parsing.");
    expect(dom.textContent).toContain("Markdown release note");
    const link = dom.querySelector<HTMLAnchorElement>("a");
    expect(link).not.toBeNull();
    await act(async () => {
      link!.click();
    });
    expect(onOpenPicture).toHaveBeenCalledWith(1, "shot.png");
  });
});
