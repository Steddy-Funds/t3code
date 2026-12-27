import { RegistryContext } from "@effect/atom-react";
import * as runtimeState from "@t3tools/client-runtime/state/runtime";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import {
  ComposerContextId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  FireDeliveryId,
  MailId,
  MessageId,
  ThreadId,
  type ComposerContextRecord,
  type IdentityRosterSnapshot,
  type QuoteContextRecord,
  type ServerConfig,
  type ViewContextRecord,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentPresentations } from "../../state/presentation";
import { identityEnvironment, serverEnvironment } from "../../state/server";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { LinkedThreadEntry } from "../threads/LinkedThreadSheet";
import { FiredMessageDetails } from "../threads/MessageStandingMark";
import {
  ThreadInspectorNavigationContext,
  type ThreadInspectorTarget,
} from "../threads/thread-inspector-navigation";
import { finishThreadMessageJump, pendingThreadMessageJump } from "../threads/threadMessageJump";
import { FiredViewChip } from "./FiredViewChip";
import { firedMessageContext, firedMessageWords, firedScreenshotsLeftOut } from "./firedMessage";

const ENV_ID = EnvironmentId.make("env-mobile-fired-test");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote-fired-test");
const THREAD_ID = ThreadId.make("thread-fired-origin");
const MSG_ID = MessageId.make("msg-fired-origin");

const SIGNED_MESSAGES_CONFIG = {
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

describe("mobile fired message helpers and sheets", () => {
  it("strips view and image context reference tokens from fired message words while keeping other refs", () => {
    const raw = [
      "[Release captain](t3-context://v1/view/view_1) [window-1.png](t3-context://v1/image/img_1)",
      "The photo picker should remember the last album [app.ts](t3-context://v1/mention/m_1).",
    ].join("\n");
    expect(firedMessageWords(raw)).toBe(
      "The photo picker should remember the last album [app.ts](t3-context://v1/mention/m_1).",
    );
    expect(firedMessageWords("Plain fired text")).toBe("Plain fired text");

    const filtered = firedMessageContext({
      version: 1,
      records: [
        {
          version: 1,
          contextId: ComposerContextId.make("quote_1"),
          kind: "quote",
          label: "Quote",
          request: { messageId: MSG_ID },
        },
        {
          version: 1,
          contextId: ComposerContextId.make("view_1"),
          kind: "view",
          label: "Release captain",
          payload: { page: "thread" },
        },
        {
          version: 1,
          contextId: ComposerContextId.make("m_1"),
          kind: "mention",
          label: "app.ts",
          path: "src/app.ts",
        },
      ],
    });
    expect(filtered?.records.map((record) => record.kind)).toEqual(["mention"]);
  });

  it("opens a sheet from FiredViewChip showing readView rows and falls back to quote chips", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const viewRecord: ViewContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("view_1"),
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
        terminal: { focused: true },
        threadsInView: [
          {
            environmentId: ENV_ID,
            threadId: ThreadId.make("thread-release"),
            title: "Release captain",
            where: "main",
          },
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
        leftOut: ["Side workspace"],
      },
    };
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <AppearancePreferencesProvider>
            <FiredViewChip records={[viewRecord]} summaries={undefined} />
          </AppearancePreferencesProvider>,
        );
      });
      const chip = container.querySelector('[role="button"][aria-label="Release captain"]');
      expect(chip).not.toBeNull();
      expect(container.querySelector("[data-form-sheet]")).toBeNull();

      await act(async () => {
        chip!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const sheet = container.querySelector("[data-form-sheet]");
      expect(sheet).not.toBeNull();
      const text = sheet!.textContent ?? "";
      expect(text).toContain("In view");
      expect(text).toContain("Two things are open for 2.4");
      expect(text).toContain("Mail");
      expect(text).toContain("Photo sizing");
      expect(text).toContain("From");
      expect(text).toContain("Photo upload");
      expect(text).toContain("Page");
      expect(text).toContain("thread");
      expect(text).toContain("Side panel");
      expect(text).toContain("Diff");
      expect(text).toContain("Terminal");
      expect(text).toContain("In focus");
      expect(text).toContain("Other threads");
      expect(text).toContain("Import checker");
      expect(text).toContain("Last link");
      expect(text).toContain("https://example.com/recipes/photo-limits");
      expect(text).toContain("Left out");
      expect(text).toContain("Side workspace");

      await act(async () => {
        root.render(
          <AppearancePreferencesProvider>
            <FiredViewChip
              records={[] as readonly ComposerContextRecord[]}
              summaries={[{ kind: "view", label: "Fallback view", content: "Mailbox summary" }]}
            />
          </AppearancePreferencesProvider>,
        );
      });
      const fallbackChip = container.querySelector('[role="button"][aria-label="Fallback view"]');
      expect(fallbackChip).not.toBeNull();
      await act(async () => {
        fallbackChip!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(container.querySelector("[data-form-sheet]")?.textContent).toContain(
        "Mailbox summary",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("shows Screenshots: X of Y left out in FiredMessageDetails and opens the fired thread", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const registry = AtomRegistry.make();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const opened: ThreadInspectorTarget[] = [];
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockReturnValue(Atom.make(SIGNED_MESSAGES_CONFIG));
    using _roster = vi.spyOn(identityEnvironment, "rosterValue").mockReturnValue(Atom.make(ROSTER));
    using _overrides = vi
      .spyOn(identityEnvironment, "overridesValue")
      .mockReturnValue(Atom.make(null));

    const record: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote_fired"),
      kind: "quote",
      label: "Message",
      request: { messageId: MSG_ID },
      quote: {
        found: "original",
        source: { environmentId: REMOTE_ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
        text: "[Release captain](t3-context://v1/view/v1)\nRemember the last album.",
        author: { createdBy: "user" },
        signer: { person: "Mara Vance", github: ["maravance"], role: "person" },
        sentAt: "2026-12-26T18:10:00.000Z",
        laterFromSigner: { signed: 0, unsigned: 0 },
        signature: {
          statement: {
            version: 1,
            signers: ["github:maravance"],
            to: { environmentId: REMOTE_ENV_ID, threadId: THREAD_ID },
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
      },
      fired: {
        by: { environmentId: REMOTE_ENV_ID, threadId: THREAD_ID, title: "Fired capture" },
        deliveryId: FireDeliveryId.make("del-1"),
        note: "Matched photo upload.",
        screenshots: { passed: 1, of: 3 },
        leftOut: [
          { name: "window-1.png", sha256: "a".repeat(64) },
          { name: "window-3.png", sha256: "b".repeat(64) },
        ],
      },
    };
    const { fired } = resolveUserMessagePresentation({
      role: "user",
      createdBy: "agent",
      text: "[Message](t3-context://v1/quote/quote_fired)",
      context: { records: [record] },
    });
    expect(firedScreenshotsLeftOut(fired!, 1)).toEqual({ leftOut: 2, total: 3 });

    try {
      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <AppearancePreferencesProvider>
              <ThreadInspectorNavigationContext value={(target) => opened.push(target)}>
                <FiredMessageDetails environmentId={ENV_ID} fired={fired!} pictureCount={1} />
              </ThreadInspectorNavigationContext>
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });
      const trigger = container.querySelector('[role="button"][aria-label="Fire and forget"]');
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const sheet = container.querySelector("[data-form-sheet]");
      expect(sheet).not.toBeNull();
      expect(sheet!.textContent).toContain("Mara Vance");
      expect(sheet!.textContent).toContain("Fired capture");
      expect(sheet!.textContent).toContain("Matched photo upload.");
      expect(sheet!.textContent).toContain("Screenshots: 2 of 3 left out");

      const leftOutButton = Array.from(sheet!.querySelectorAll('[role="button"]')).find((node) =>
        node.textContent?.includes("Screenshots: 2 of 3 left out"),
      );
      expect(leftOutButton).toBeDefined();
      await act(async () => {
        leftOutButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(pendingThreadMessageJump(scopedThreadKey(REMOTE_ENV_ID, THREAD_ID))).toBe(MSG_ID);
      expect(opened.at(-1)).toMatchObject({
        type: "thread",
        environmentId: REMOTE_ENV_ID,
        threadId: THREAD_ID,
      });
    } finally {
      finishThreadMessageJump(scopedThreadKey(REMOTE_ENV_ID, THREAD_ID));
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("resolves peer link names asynchronously before opening a linked fired thread on a cold connection", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const registry = AtomRegistry.make();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const opened: ThreadInspectorTarget[] = [];
    const linkedCapableConfig = {
      environment: { capabilities: { signedMessages: true, peerLinks: true } },
      settings: DEFAULT_SERVER_SETTINGS,
    } as unknown as ServerConfig;
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockReturnValue(Atom.make(linkedCapableConfig));
    using _roster = vi.spyOn(identityEnvironment, "rosterValue").mockReturnValue(Atom.make(ROSTER));
    using _overrides = vi
      .spyOn(identityEnvironment, "overridesValue")
      .mockReturnValue(Atom.make(null));
    using _presentations = vi
      .spyOn(environmentPresentations, "presentationAtom")
      .mockImplementation((envId: EnvironmentId) =>
        Atom.make(
          envId === ENV_ID
            ? ({
                connection: { phase: "connected" },
                serverConfig: linkedCapableConfig,
              } as never)
            : null,
        ),
      );
    let resolveLinks!: (value: {
      readonly _tag: "Success";
      readonly value: {
        readonly links: ReadonlyArray<{
          readonly environmentId: EnvironmentId;
          readonly label: string;
        }>;
      };
    }) => void;
    const pendingLinks = new Promise<{
      readonly _tag: "Success";
      readonly value: {
        readonly links: ReadonlyArray<{
          readonly environmentId: EnvironmentId;
          readonly label: string;
        }>;
      };
    }>((resolve) => {
      resolveLinks = resolve;
    });
    using _query = vi
      .spyOn(runtimeState, "executeAtomQuery")
      .mockReturnValue(pendingLinks as never);

    const replacementMsgId = MessageId.make("msg-replacement-1");
    const replacementThreadId = ThreadId.make("thread-replacement-1");
    const record: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote_cold_peer"),
      kind: "quote",
      label: "Message",
      request: { messageId: MSG_ID },
      quote: {
        found: "original",
        source: { environmentId: REMOTE_ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
        text: "Move this to the other machine.",
        author: { createdBy: "user" },
        signer: { person: "Mara Vance", github: ["maravance"], role: "person" },
        sentAt: "2026-12-26T18:10:00.000Z",
        laterFromSigner: { signed: 0, unsigned: 0 },
        overridden: {
          how: "replaced",
          at: "2026-12-26T18:12:00.000Z",
          by: {
            environmentId: ENV_ID,
            threadId: replacementThreadId,
            messageId: replacementMsgId,
          },
        },
        signature: {
          statement: {
            version: 1,
            signers: ["github:maravance"],
            to: { environmentId: REMOTE_ENV_ID, threadId: THREAD_ID },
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
      },
      fired: {
        by: { environmentId: REMOTE_ENV_ID, threadId: THREAD_ID, title: "Remote fire" },
        deliveryId: FireDeliveryId.make("del-cold-peer"),
        screenshots: { passed: 0, of: 2 },
        leftOut: [
          { name: "window-1.png", sha256: "a".repeat(64) },
          { name: "window-2.png", sha256: "b".repeat(64) },
        ],
      },
    };
    const { fired } = resolveUserMessagePresentation({
      role: "user",
      createdBy: "agent",
      text: "[Message](t3-context://v1/quote/quote_cold_peer)",
      context: { records: [record] },
    });

    try {
      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <AppearancePreferencesProvider>
              <ThreadInspectorNavigationContext value={(target) => opened.push(target)}>
                <FiredMessageDetails environmentId={ENV_ID} fired={fired!} pictureCount={0} />
              </ThreadInspectorNavigationContext>
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      expect(container.textContent).toContain("Replaced");
      const seeReplacement = Array.from(container.querySelectorAll('[role="link"]')).find((node) =>
        node.textContent?.includes("See replacement"),
      );
      expect(seeReplacement).toBeDefined();
      await act(async () => {
        seeReplacement!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(opened.at(-1)).toMatchObject({
        type: "thread",
        environmentId: ENV_ID,
        threadId: replacementThreadId,
      });

      const trigger = container.querySelector('[role="button"][aria-label="Fire and forget"]');
      await act(async () => {
        trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const sheet = container.querySelector("[data-form-sheet]")!;
      const leftOutButton = Array.from(sheet.querySelectorAll('[role="button"]')).find((node) =>
        node.textContent?.includes("Screenshots: 2 of 2 left out"),
      );
      expect(leftOutButton).toBeDefined();
      const beforeTapCount = opened.length;
      await act(async () => {
        leftOutButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(opened).toHaveLength(beforeTapCount);

      await act(async () => {
        resolveLinks({
          _tag: "Success",
          value: { links: [{ environmentId: REMOTE_ENV_ID, label: "Office Mac" }] },
        });
        await Promise.resolve();
      });

      expect(opened.at(-1)).toEqual({
        type: "linkedThread",
        environmentId: REMOTE_ENV_ID,
        threadId: THREAD_ID,
        linked: {
          viaEnvironmentId: ENV_ID,
          label: "Office Mac",
          title: "Remote fire",
        },
      });
    } finally {
      finishThreadMessageJump(scopedThreadKey(REMOTE_ENV_ID, THREAD_ID));
      finishThreadMessageJump(scopedThreadKey(ENV_ID, replacementThreadId));
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renders unsigned and unknown-key deliveries as QuoteCards instead of raw quote links in LinkedThreadEntry", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const registry = AtomRegistry.make();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockReturnValue(Atom.make(SIGNED_MESSAGES_CONFIG));
    using _roster = vi.spyOn(identityEnvironment, "rosterValue").mockReturnValue(Atom.make(ROSTER));
    using _overrides = vi
      .spyOn(identityEnvironment, "overridesValue")
      .mockReturnValue(Atom.make(null));

    const unknownKeyRecord: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote_unknown_key"),
      kind: "quote",
      label: "Quote msg-unknown",
      request: { messageId: MSG_ID },
      quote: {
        found: "not_found",
        text: "Please check this change.",
        claimed: { environmentId: REMOTE_ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
      },
    };
    const unknownEntry: Extract<ThreadFeedEntry, { type: "message" }> = {
      type: "message",
      id: "linked-unknown-key",
      createdAt: "2026-12-26T18:15:00.000Z",
      message: {
        id: MessageId.make("msg-linked-unknown"),
        role: "user",
        createdBy: "agent",
        runId: null,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        text: "Screenshots: 2 of 3 left out\n[Quote msg-unknown](t3-context://v1/quote/quote_unknown_key)",
        createdAt: "2026-12-26T18:15:00.000Z",
        updatedAt: "2026-12-26T18:15:00.000Z",
        streaming: false,
        attachments: [],
        context: { version: 1, records: [unknownKeyRecord] },
      },
    };

    try {
      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <AppearancePreferencesProvider>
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
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      const rendered = container.textContent ?? "";
      expect(rendered).toContain("Quote cannot be found");
      expect(rendered).toContain("Please check this change.");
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
