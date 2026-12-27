import { RegistryContext } from "@effect/atom-react";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import {
  ChatAttachmentId,
  ComposerContextId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  FireDeliveryId,
  MailId,
  MessageId,
  ThreadId,
  type IdentityRosterSnapshot,
  type QuoteContextRecord,
  type ServerConfig,
  type ThreadPlace,
  type ViewContextRecord,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { identityEnvironment, serverEnvironment } from "../../state/server.ts";
import { FiredMessageDetails, FiredViewChip, firedMessageWords } from "./FiredMessage.tsx";
import { LinkedThreadEntry } from "./LinkedThreadScreen.tsx";
import { TimelineContext, TimelineEntry, type TimelineActions } from "./Timeline.tsx";

const ENV_ID = EnvironmentId.make("env-nitro-fired-test");
const REMOTE_ENV_ID = EnvironmentId.make("env-nitro-remote-test");
const THREAD_ID = ThreadId.make("thread-nitro-target");
const FIRED_THREAD_ID = ThreadId.make("thread-nitro-fired");
const MSG_ID = MessageId.make("msg-nitro-fired");

const SIGNED_CONFIG = {
  environment: { capabilities: { signedMessages: true } },
  settings: DEFAULT_SERVER_SETTINGS,
} as unknown as ServerConfig;

const ROSTER: IdentityRosterSnapshot = {
  keys: [
    {
      person: "Mara Vance",
      github: ["maravance"],
      role: "person",
      fingerprint: "AABBCCDDEEFF00112233445566778899AABBCCDD",
      publicKey: "PUB",
      pinnedAt: "2026-12-20T00:00:00.000Z",
      manuallyPinned: true,
    },
  ],
  log: [],
  hasRecoveryBreak: false,
  updatedAt: "2026-12-26T00:00:00.000Z",
};

const ACTIONS: TimelineActions = {
  threadRef: { environmentId: ENV_ID, threadId: THREAD_ID },
  workspaceRoot: null,
  canQuote: false,
  onQuote: () => {},
  copyWorkRow: () => {},
  toggleRow: () => {},
  toggleGroup: () => {},
  openAgents: () => {},
  toggleFold: () => {},
  loadEarlier: () => {},
};

const VIEW_RECORD: ViewContextRecord = {
  version: 1,
  contextId: ComposerContextId.make("view_nitro"),
  kind: "view",
  label: "Release captain",
  payload: {
    takenAt: "2026-12-26T12:00:00.000Z",
    client: "desktop",
    inFront: true,
    page: "thread",
    thread: {
      environmentId: ENV_ID,
      threadId: ThreadId.make("thread-release"),
      title: "Release captain",
      atEnd: false,
      messageIds: [MSG_ID],
      startsWith: "Two things are open for 2.4",
    },
    mail: {
      mailId: MailId.make("7a9851c6-2855-406e-809b-a1fc02e35bcd"),
      title: "Photo sizing",
      from: {
        environmentId: ENV_ID,
        threadId: ThreadId.make("thread-photo"),
        title: "Photo upload",
      },
    },
    side: { focused: false, fullScreen: false, showing: "Diff" },
    terminal: { focused: false },
    threadsInView: [
      {
        environmentId: ENV_ID,
        threadId: ThreadId.make("thread-import"),
        title: "Import checker",
        where: "window",
      },
    ],
    lastLink: {
      url: "https://example.com/recipes/photo-limits",
      at: "2026-12-26T12:00:00.000Z",
    },
    leftOut: ["Terminal"],
  },
};

function makeFiredQuoteRecord(
  options: { readonly forwardedOnly?: boolean } = {},
): QuoteContextRecord {
  return {
    version: 1,
    contextId: ComposerContextId.make("quote_nitro"),
    kind: "quote",
    label: "Message",
    request: { messageId: MSG_ID },
    quote: {
      found: "original",
      source: { environmentId: REMOTE_ENV_ID, threadId: FIRED_THREAD_ID, messageId: MSG_ID },
      text: "[Release captain](t3-context://v1/view/view_nitro) [window-2.png](t3-context://v1/image/img_2)\nThe photo picker should remember the last album.",
      author: { createdBy: "user" },
      signer: options.forwardedOnly
        ? undefined
        : { person: "Mara Vance", github: ["maravance"], role: "person" },
      sentAt: "2026-12-26T18:10:00.000Z",
      laterFromSigner: { signed: 0, unsigned: 0 },
      ...(options.forwardedOnly
        ? {}
        : {
            signature: {
              statement: {
                version: 1,
                signers: ["github:maravance"],
                to: { environmentId: REMOTE_ENV_ID, threadId: FIRED_THREAD_ID },
                id: MSG_ID,
                date: "2026-12-26T18:10:00.000Z",
                kind: "message",
                files: [],
              },
              armored: "-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----",
              fingerprint: "AABBCCDDEEFF00112233445566778899AABBCCDD",
              verdict: { is: "valid" },
              checkedAt: "2026-12-26T18:10:01.000Z",
            },
          }),
    },
    ...(options.forwardedOnly
      ? { forwardedFire: true as const }
      : {
          fired: {
            by: {
              environmentId: REMOTE_ENV_ID,
              threadId: FIRED_THREAD_ID,
              title: "Fired capture",
            },
            deliveryId: FireDeliveryId.make("del-nitro-1"),
            note: "Matched photo upload.",
            screenshots: { passed: 1, of: 3 },
            leftOut: [
              { name: "window-1.png", sha256: "a".repeat(64) },
              { name: "window-3.png", sha256: "b".repeat(64) },
            ],
          },
        }),
  };
}

describe("mobile-nitro fired message timeline and sheets", () => {
  it("strips view and image context refs from fired user bubbles, renders attachments above the bubble, and keeps unsigned remote forwards as quote cards", async () => {
    expect(
      firedMessageWords(
        "[Release captain](t3-context://v1/view/view_nitro) [window-2.png](t3-context://v1/image/img_2)\nRemember the album.",
      ),
    ).toBe("Remember the album.");

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const registry = AtomRegistry.make();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockReturnValue(Atom.make(SIGNED_CONFIG));
    using _roster = vi.spyOn(identityEnvironment, "rosterValue").mockReturnValue(Atom.make(ROSTER));
    using _overrides = vi
      .spyOn(identityEnvironment, "overridesValue")
      .mockReturnValue(Atom.make(null));

    const firedEntry: Extract<ThreadFeedEntry, { type: "message" }> = {
      type: "message",
      id: "msg-row-fired",
      createdAt: "2026-12-26T18:10:05.000Z",
      message: {
        id: MessageId.make("msg-delivered-fired"),
        role: "user",
        createdBy: "agent",
        runId: null,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        text: "Screenshots: 2 of 3 left out\n[Message](t3-context://v1/quote/quote_nitro)",
        createdAt: "2026-12-26T18:10:05.000Z",
        updatedAt: "2026-12-26T18:10:05.000Z",
        streaming: false,
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make("att-2"),
            name: "window-2.png",
            mimeType: "image/png",
            sizeBytes: 128,
          },
        ],
        context: {
          version: 1,
          records: [makeFiredQuoteRecord(), VIEW_RECORD],
        },
      },
    };

    const unsignedForwardEntry: Extract<ThreadFeedEntry, { type: "message" }> = {
      type: "message",
      id: "msg-row-unsigned",
      createdAt: "2026-12-26T18:11:00.000Z",
      message: {
        id: MessageId.make("msg-delivered-unsigned"),
        role: "user",
        createdBy: "agent",
        runId: null,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        text: "[Message](t3-context://v1/quote/quote_nitro)",
        createdAt: "2026-12-26T18:11:00.000Z",
        updatedAt: "2026-12-26T18:11:00.000Z",
        streaming: false,
        attachments: [],
        context: {
          version: 1,
          records: [makeFiredQuoteRecord({ forwardedOnly: true })],
        },
      },
    };

    try {
      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <TimelineContext value={ACTIONS}>
              <TimelineEntry
                row={{
                  entry: firedEntry,
                  expandedRowIds: [],
                  showAssistantMeta: false,
                  compactionActive: false,
                }}
              />
            </TimelineContext>
          </RegistryContext>,
        );
      });

      const rendered = container.textContent ?? "";
      expect(rendered).toContain("The photo picker should remember the last album.");
      expect(rendered).not.toContain("t3-context://");
      expect(rendered).not.toContain("window-2.png");
      expect(rendered).not.toContain("Sent by T3 Code");
      expect(rendered).toContain("Release captain");
      expect(rendered).toContain("Fire and forget");
      expect(rendered).not.toContain("Original");

      const spans = Array.from(container.querySelectorAll("span"));
      const wordsNode = spans.find(
        (node) => node.textContent === "The photo picker should remember the last album.",
      );
      expect(wordsNode).toBeDefined();
      let outer: HTMLElement | null = wordsNode!.parentElement;
      while (outer && !outer.textContent?.includes("Fire and forget")) {
        outer = outer.parentElement;
      }
      expect(outer).not.toBeNull();
      const children = Array.from(outer!.children);
      const bubbleIndex = children.findIndex((child) => child.contains(wordsNode!));
      const viewIndex = children.findIndex((child) =>
        child.textContent?.includes("Release captain"),
      );
      const markIndex = children.findIndex((child) =>
        child.textContent?.includes("Fire and forget"),
      );
      expect(bubbleIndex).toBe(1);
      expect(children[0]!.textContent).toBe("");
      expect(viewIndex).toBeGreaterThan(bubbleIndex);
      expect(markIndex).toBeGreaterThan(bubbleIndex);

      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <TimelineContext value={ACTIONS}>
              <TimelineEntry
                row={{
                  entry: {
                    ...firedEntry,
                    message: { ...firedEntry.message, attachments: [] },
                  },
                  expandedRowIds: [],
                  showAssistantMeta: false,
                  compactionActive: false,
                }}
              />
            </TimelineContext>
          </RegistryContext>,
        );
      });

      const wordsWithoutPictures = Array.from(container.querySelectorAll("span")).find(
        (node) => node.textContent === "The photo picker should remember the last album.",
      );
      expect(wordsWithoutPictures).toBeDefined();
      let outerWithoutPictures: HTMLElement | null = wordsWithoutPictures!.parentElement;
      while (
        outerWithoutPictures &&
        !outerWithoutPictures.textContent?.includes("Fire and forget")
      ) {
        outerWithoutPictures = outerWithoutPictures.parentElement;
      }
      expect(
        Array.from(outerWithoutPictures!.children).findIndex((child) =>
          child.contains(wordsWithoutPictures!),
        ),
      ).toBe(0);

      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <TimelineContext value={ACTIONS}>
              <TimelineEntry
                row={{
                  entry: unsignedForwardEntry,
                  expandedRowIds: [],
                  showAssistantMeta: false,
                  compactionActive: false,
                }}
              />
            </TimelineContext>
          </RegistryContext>,
        );
      });

      const unsignedRendered = container.textContent ?? "";
      expect(unsignedRendered).not.toContain("Fire and forget");
      expect(unsignedRendered).toContain("Unsigned");
      expect(unsignedRendered).toContain("Original");
    } finally {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("opens native sheets for FiredViewChip and FiredMessageDetails and navigates to the fired thread on left-out press", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const registry = AtomRegistry.make();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const opened: ThreadPlace[] = [];
    using _overrides = vi
      .spyOn(identityEnvironment, "overridesValue")
      .mockReturnValue(Atom.make(null));

    const quoteRecord = makeFiredQuoteRecord();
    const fired = {
      text: quoteRecord.quote!.text,
      focus: undefined,
      firedAt: "2026-12-26T18:10:00.000Z",
      from: quoteRecord.fired!.by,
      note: quoteRecord.fired!.note,
      deliveryId: quoteRecord.fired!.deliveryId,
      screenshots: quoteRecord.fired!.screenshots,
      leftOut: quoteRecord.fired!.leftOut,
      quote: quoteRecord.quote as Exclude<
        NonNullable<QuoteContextRecord["quote"]>,
        { found: "not_found" }
      >,
    };

    try {
      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <FiredViewChip records={[VIEW_RECORD]} summaries={undefined} />
            <FiredMessageDetails
              environmentId={ENV_ID}
              fired={fired}
              pictureCount={1}
              roster={ROSTER}
              onOpenFiredThread={(place) => opened.push(place)}
            />
          </RegistryContext>,
        );
      });

      const viewChipButton = Array.from(container.querySelectorAll('[role="button"]')).find(
        (node) => node.textContent?.includes("Release captain"),
      );
      expect(viewChipButton).toBeDefined();
      await act(async () => {
        viewChipButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      const bodyAfterView = document.body.textContent ?? "";
      expect(bodyAfterView).toContain("Two things are open for 2.4");
      expect(bodyAfterView).toContain("Photo sizing");
      expect(bodyAfterView).toContain("Photo upload");
      expect(bodyAfterView).toContain("Diff");
      expect(bodyAfterView).toContain("Open");
      expect(bodyAfterView).toContain("Import checker");
      expect(bodyAfterView).toContain("https://example.com/recipes/photo-limits");
      expect(bodyAfterView).toContain("Terminal");

      const fireButton = Array.from(container.querySelectorAll('[role="button"]')).find((node) =>
        node.textContent?.includes("Fire and forget"),
      );
      expect(fireButton).toBeDefined();
      await act(async () => {
        fireButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      const bodyAfterDetails = document.body.textContent ?? "";
      expect(bodyAfterDetails).toContain("Fired");
      expect(bodyAfterDetails).toContain("Passed on by");
      expect(bodyAfterDetails).toContain("Fired capture");
      expect(bodyAfterDetails).toContain("Signed");
      expect(bodyAfterDetails).toContain("Mara Vance");
      expect(bodyAfterDetails).toContain("Agent’s note");
      expect(bodyAfterDetails).toContain("Matched photo upload.");
      expect(bodyAfterDetails).toContain("Screenshots: 2 of 3 left out");

      const leftOutButton = Array.from(document.body.querySelectorAll('[role="button"]')).find(
        (node) => node.textContent?.includes("Screenshots: 2 of 3 left out"),
      );
      expect(leftOutButton).toBeDefined();
      await act(async () => {
        leftOutButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(opened).toEqual([
        { environmentId: REMOTE_ENV_ID, threadId: FIRED_THREAD_ID, title: "Fired capture" },
      ]);
    } finally {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps withdrawal and replacement status visible beside the standing mark with a replacement link", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const registry = AtomRegistry.make();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const openedRefs: Array<{
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
    }> = [];
    using _overrides = vi
      .spyOn(identityEnvironment, "overridesValue")
      .mockReturnValue(Atom.make(null));

    const replacementRef = {
      environmentId: ENV_ID,
      threadId: ThreadId.make("thread-nitro-replacement"),
      messageId: MessageId.make("msg-nitro-replacement"),
    };
    const baseRecord = makeFiredQuoteRecord();
    const replacedQuote = {
      ...(baseRecord.quote as Exclude<
        NonNullable<QuoteContextRecord["quote"]>,
        { found: "not_found" }
      >),
      overridden: {
        how: "replaced" as const,
        at: "2026-12-26T18:15:00.000Z",
        by: replacementRef,
      },
    };
    const firedBase = {
      text: replacedQuote.text,
      focus: undefined,
      firedAt: "2026-12-26T18:10:00.000Z",
      from: baseRecord.fired!.by,
      note: undefined,
      deliveryId: baseRecord.fired!.deliveryId,
      screenshots: undefined,
      leftOut: undefined,
      quote: replacedQuote,
    };

    try {
      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <FiredMessageDetails
              environmentId={ENV_ID}
              fired={firedBase}
              roster={ROSTER}
              onOpenMessageRef={(ref) => openedRefs.push(ref)}
            />
          </RegistryContext>,
        );
      });

      expect(container.textContent).toContain("Replaced");
      const seeReplacement = Array.from(container.querySelectorAll('[role="button"]')).find(
        (node) => node.textContent?.includes("See replacement"),
      );
      expect(seeReplacement).toBeDefined();
      await act(async () => {
        seeReplacement!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(openedRefs).toEqual([replacementRef]);

      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <FiredMessageDetails
              environmentId={ENV_ID}
              fired={{
                ...firedBase,
                quote: {
                  ...replacedQuote,
                  overridden: {
                    how: "withdrawn",
                    at: "2026-12-26T18:16:00.000Z",
                    by: replacementRef,
                  },
                },
              }}
              roster={ROSTER}
              onOpenMessageRef={(ref) => openedRefs.push(ref)}
            />
          </RegistryContext>,
        );
      });

      expect(container.textContent).toContain("Withdrawn");
      expect(container.textContent).not.toContain("See replacement");
    } finally {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renders unknown-key and unsigned deliveries as QuoteCards instead of raw quote links in LinkedThreadEntry", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const registry = AtomRegistry.make();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockReturnValue(Atom.make(SIGNED_CONFIG));
    using _roster = vi.spyOn(identityEnvironment, "rosterValue").mockReturnValue(Atom.make(ROSTER));
    using _overrides = vi
      .spyOn(identityEnvironment, "overridesValue")
      .mockReturnValue(Atom.make(null));

    const unknownRecord: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote_linked_unknown"),
      kind: "quote",
      label: "Quote msg-unknown",
      request: { messageId: MSG_ID },
      quote: {
        found: "not_found",
        text: "Untrusted linked words.",
        claimed: { environmentId: REMOTE_ENV_ID, threadId: FIRED_THREAD_ID, messageId: MSG_ID },
      },
    };
    const unknownEntry: Extract<ThreadFeedEntry, { type: "message" }> = {
      type: "message",
      id: "nitro-linked-unknown",
      createdAt: "2026-12-26T18:20:00.000Z",
      message: {
        id: MessageId.make("msg-nitro-linked-unknown"),
        role: "user",
        createdBy: "agent",
        runId: null,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        text: "Screenshots: 2 of 3 left out\n[Quote msg-unknown](t3-context://v1/quote/quote_linked_unknown)",
        createdAt: "2026-12-26T18:20:00.000Z",
        updatedAt: "2026-12-26T18:20:00.000Z",
        streaming: false,
        attachments: [],
        context: { version: 1, records: [unknownRecord] },
      },
    };

    try {
      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <LinkedThreadEntry
              entry={unknownEntry}
              target={{
                viaEnvironmentId: ENV_ID,
                environmentId: REMOTE_ENV_ID,
                threadId: THREAD_ID,
                label: "Office Mac",
                title: "Linked target",
              }}
            />
          </RegistryContext>,
        );
      });

      const rendered = container.textContent ?? "";
      expect(rendered).toContain("Quote cannot be found");
      expect(rendered).toContain("Untrusted linked words.");
      expect(rendered).not.toContain("t3-context://");
      expect(rendered).not.toContain("Fire and forget");
    } finally {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
