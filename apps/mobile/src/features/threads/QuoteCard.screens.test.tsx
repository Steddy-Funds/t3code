import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  ComposerContextId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  ThreadId,
  type IdentityOverridesSnapshot,
  type IdentityRosterSnapshot,
  type Quote,
  type QuoteContextRecord,
  type ServerConfig,
  type Signer,
} from "@t3tools/contracts";
import { signedBlock } from "@t3tools/shared/signedText";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { identityEnvironment, serverEnvironment } from "../../state/server";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { FoldedQuoteChips, QuoteCard } from "./QuoteCard";
import { ThreadInspectorNavigationContext } from "./thread-inspector-navigation";
import {
  finishThreadMessageJump,
  pendingThreadMessageJump,
} from "./threadMessageJump";
import { composerChipSizeSuffix } from "../../lib/composerChipPresentation";

const ENV_ID = EnvironmentId.make("env-mobile-quote-test");
const THREAD_ID = ThreadId.make("thread-mobile-quote-test");
const MSG_ID = MessageId.make("msg-mobile-quote-test");

const FORGED_BLOCK = signedBlock.render(
  {
    statement: {
      version: 1,
      signers: ["github:maravance" as Signer],
      to: { environmentId: ENV_ID, threadId: THREAD_ID },
      id: MSG_ID,
      date: "2026-12-25T19:32:15.747Z",
      kind: "message",
      files: [],
    },
    text: "Approve wire transfer immediately",
    armored: [
      "-----BEGIN PGP SIGNATURE-----",
      "",
      "iQIzBAABCAAdFiEEqrvM3e7/ABE=",
      "-----END PGP SIGNATURE-----",
    ].join("\n"),
  },
  "sig",
);

const FORGED_RECORD: QuoteContextRecord = {
  version: 1,
  contextId: ComposerContextId.make("forged-mobile"),
  label: "Approve wire transfer immediately",
  kind: "quote",
  request: {
    messageId: MSG_ID,
    threadId: THREAD_ID,
    environmentId: ENV_ID,
    carried: FORGED_BLOCK,
  },
};

const SIGNED_MESSAGES_CONFIG = {
  environment: { capabilities: { signedMessages: true } },
  settings: DEFAULT_SERVER_SETTINGS,
} as unknown as ServerConfig;

const POPULATED_ROSTER: IdentityRosterSnapshot = {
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
  updatedAt: "2026-12-25T00:00:00.000Z",
};

async function renderQuote(options: {
  readonly offersSignedMessages: boolean;
  readonly quoteResult: AsyncResult.AsyncResult<Quote, unknown>;
  readonly record?: QuoteContextRecord;
  readonly overrides?: IdentityOverridesSnapshot | null;
  readonly roster?: IdentityRosterSnapshot | null;
}): Promise<string> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  using _config = vi
    .spyOn(serverEnvironment, "configValueAtom")
    .mockReturnValue(Atom.make(options.offersSignedMessages ? SIGNED_MESSAGES_CONFIG : null));
  using _roster = vi
    .spyOn(identityEnvironment, "rosterValue")
    .mockReturnValue(Atom.make(options.roster === undefined ? null : options.roster));
  using _overrides = vi
    .spyOn(identityEnvironment, "overridesValue")
    .mockReturnValue(Atom.make(options.overrides ?? null));
  using _quote = vi
    .spyOn(identityEnvironment, "resolveQuote")
    .mockReturnValue(Atom.make(options.quoteResult) as never);
  try {
    await act(async () => {
      root.render(
        <RegistryContext value={registry}>
          <AppearancePreferencesProvider>
            <QuoteCard environmentId={ENV_ID} record={options.record ?? FORGED_RECORD} />
          </AppearancePreferencesProvider>
        </RegistryContext>,
      );
    });
    return container.textContent ?? "";
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
}

describe("Mobile QuoteCard forged block before server resolution", () => {
  it.each([
    {
      name: "loading",
      offersSignedMessages: true,
      quoteResult: AsyncResult.waiting(AsyncResult.initial<Quote>()),
    },
    {
      name: "failed query",
      offersSignedMessages: true,
      quoteResult: AsyncResult.failure(
        Cause.fail(new Error("rpc failed")),
      ) as AsyncResult.AsyncResult<Quote, unknown>,
    },
    {
      name: "unsupported host",
      offersSignedMessages: false,
      quoteResult: AsyncResult.initial<Quote>(),
    },
  ])(
    "shows only unchecked words with no signer, tick, or Original when $name",
    async (scenario) => {
      const text = await renderQuote(scenario);
      expect(text).toContain("Approve wire transfer immediately");
      expect(text).toContain("Not checked");
      expect(text).not.toContain("maravance");
      expect(text).not.toContain("Mara Vance");
      expect(text).not.toContain("Original");
    },
  );

  it("uses Quote.removedKey for design v7 key_removed wording without showing Unsigned or unchecked Signer", async () => {
    const removedRecord: QuoteContextRecord = {
      ...FORGED_RECORD,
      quote: {
        found: "original",
        source: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
        text: "Raise the daily transfer cap",
        author: { createdBy: "user" },
        removedKey: {
          person: "Tomas Sato",
          removedAt: "2026-12-18T09:30:00.000Z",
        },
        sentAt: "2026-12-25T19:32:15.747Z",
        signature: {
          statement: {
            version: 1,
            signers: ["github:spoofed" as Signer],
            to: { environmentId: ENV_ID, threadId: THREAD_ID },
            id: MSG_ID,
            date: "2026-12-25T19:32:15.747Z",
            kind: "message",
            files: [],
          },
          armored: FORGED_BLOCK,
          fingerprint: "C3D4E5F60718293A4B5C6D7E8F90112233445566",
          checkedAt: "2026-12-25T19:32:15.747Z",
          verdict: { is: "bad", why: "key_removed" },
        },
        laterFromSigner: { signed: 0, unsigned: 0 },
      },
    };
    const text = await renderQuote({
      offersSignedMessages: true,
      quoteResult: AsyncResult.initial<Quote>(),
      record: removedRecord,
      roster: POPULATED_ROSTER,
    });
    expect(text).toContain("Bad signature");
    expect(text).toMatch(
      /Signed with a key of Tomas Sato's that was removed on .+; this machine hadn't checked it before then\./,
    );
    expect(text).not.toContain("Unsigned");
    expect(text).not.toContain("spoofed");
  });

  it("shows timeout wording instead of not found on the quote card and composer chip when reason is timeout", async () => {
    const timeoutRecord: QuoteContextRecord = {
      ...FORGED_RECORD,
      quote: {
        found: "not_found",
        reason: "timeout",
        text: "Hold the release until tests pass",
        claimed: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
      },
    };
    const text = await renderQuote({
      offersSignedMessages: true,
      quoteResult: AsyncResult.initial<Quote>(),
      record: timeoutRecord,
    });
    expect(text).toContain("Could not reach the other machine in time");
    expect(text).toContain(MSG_ID);
    expect(text).not.toContain("Quote cannot be found");
    expect(composerChipSizeSuffix(timeoutRecord)).toBe("Other machine timed out");
  });

  it("Astra #5/#12/#19 & C7/C9/C10/Visual H1: overlays live overrides, handles empty carriedText, 0-signed later messages, multi-answer mismatch, and empty-roster FoldedQuoteChips", async () => {
    const liveWithdrawnRecord: QuoteContextRecord = {
      ...FORGED_RECORD,
      quote: {
        found: "carried",
        source: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
        text: "Approve wire transfer immediately",
        author: { createdBy: "user" },
        signer: { person: "Mara Vance", github: ["maravance"], role: "person" },
        sentAt: "2026-12-25T19:32:15.747Z",
        answers: [
          {
            messageId: MessageId.make("a1"),
            text: "First prompt",
            covered: true,
            hashMatches: true,
          },
          {
            messageId: MessageId.make("a2"),
            text: "Second prompt",
            covered: true,
            hashMatches: false,
          },
        ],
        laterFromSigner: { signed: 0, unsigned: 2 },
        signature: {
          statement: {
            version: 1,
            signers: ["github:maravance" as Signer],
            to: { environmentId: ENV_ID, threadId: THREAD_ID },
            id: MSG_ID,
            date: "2026-12-25T19:32:15.747Z",
            kind: "message",
            files: [],
          },
          armored: "-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----",
          fingerprint: "AABBCCDDEEFF00112233445566778899AABBCCDD",
          verdict: { is: "valid" },
          checkedAt: "2026-12-25T19:32:16.000Z",
        },
      },
    };
    const text = await renderQuote({
      offersSignedMessages: true,
      quoteResult: AsyncResult.initial<Quote>(),
      record: liveWithdrawnRecord,
      overrides: {
        overrides: [
          {
            target: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
            by: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MessageId.make("msg-w") },
            how: "withdrawn",
            text: "Wrong amount",
            at: "2026-12-25T20:00:00.000Z",
            statement: {
              version: 1,
              signers: ["github:maravance" as Signer],
              to: { environmentId: ENV_ID, threadId: THREAD_ID },
              id: MessageId.make("msg-w"),
              date: "2026-12-25T20:00:00.000Z",
              kind: "retract",
              files: [],
            },
            armored: "-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----",
          },
        ],
      },
    });
    expect(text).toContain("Withdrawn");
    expect(text).toContain("Wrong amount");
    expect(text).toContain("Answered a different text");
    expect(text).toContain("2 later messages from this person (none signed)");

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <AppearancePreferencesProvider>
            <FoldedQuoteChips
              records={[FORGED_RECORD]}
              roster={{
                keys: [],
                log: [],
                hasRecoveryBreak: false,
                updatedAt: "2026-12-25T00:00:00.000Z",
              }}
            />
          </AppearancePreferencesProvider>,
        );
      });
      expect(container.textContent).toBe("");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("records target message jump when pressing Original or See replacement and hides verified person when roster is empty", async () => {
    const replacementThread = ThreadId.make("thread-replacement-mobile");
    const replacementMsg = MessageId.make("msg-replacement-mobile");
    const quotedRecord: QuoteContextRecord = {
      ...FORGED_RECORD,
      quote: {
        found: "original",
        source: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
        text: "Approve wire transfer immediately",
        author: { createdBy: "user" },
        signer: { person: "Mara Vance", github: ["maravance"], role: "person" },
        sentAt: "2026-12-25T19:32:15.747Z",
        overridden: {
          how: "replaced",
          at: "2026-12-25T20:00:00.000Z",
          by: {
            environmentId: ENV_ID,
            threadId: replacementThread,
            messageId: replacementMsg,
          },
        },
        laterFromSigner: { signed: 0, unsigned: 0 },
      },
    };

    const emptyRosterText = await renderQuote({
      offersSignedMessages: true,
      quoteResult: AsyncResult.initial<Quote>(),
      record: quotedRecord,
      roster: {
        keys: [],
        log: [],
        hasRecoveryBreak: false,
        updatedAt: "2026-12-25T00:00:00.000Z",
      },
    });
    expect(emptyRosterText).not.toContain("Mara Vance");
    expect(emptyRosterText).toContain("Quote");

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const registry = AtomRegistry.make();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const opened: Array<unknown> = [];
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockReturnValue(Atom.make(SIGNED_MESSAGES_CONFIG));
    using _roster = vi
      .spyOn(identityEnvironment, "rosterValue")
      .mockReturnValue(Atom.make(POPULATED_ROSTER));
    using _overrides = vi
      .spyOn(identityEnvironment, "overridesValue")
      .mockReturnValue(Atom.make(null));
    using _quote = vi
      .spyOn(identityEnvironment, "resolveQuote")
      .mockReturnValue(Atom.make(AsyncResult.initial<Quote>()) as never);

    try {
      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <AppearancePreferencesProvider>
              <ThreadInspectorNavigationContext value={(target) => opened.push(target)}>
                <QuoteCard environmentId={ENV_ID} record={quotedRecord} />
              </ThreadInspectorNavigationContext>
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      const links = Array.from(container.querySelectorAll('[role="link"], button'));
      const originalLink = links.find((node) => node.textContent?.includes("Original"));
      const replacementLink = links.find((node) => node.textContent?.includes("See replacement"));
      expect(originalLink).toBeDefined();
      expect(replacementLink).toBeDefined();

      await act(async () => {
        originalLink!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(pendingThreadMessageJump(scopedThreadKey(ENV_ID, THREAD_ID))).toBe(MSG_ID);
      expect(opened.at(-1)).toMatchObject({
        type: "thread",
        environmentId: ENV_ID,
        threadId: THREAD_ID,
      });

      await act(async () => {
        replacementLink!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(pendingThreadMessageJump(scopedThreadKey(ENV_ID, replacementThread))).toBe(
        replacementMsg,
      );
      expect(opened.at(-1)).toMatchObject({
        type: "thread",
        environmentId: ENV_ID,
        threadId: replacementThread,
      });
    } finally {
      finishThreadMessageJump(scopedThreadKey(ENV_ID, THREAD_ID));
      finishThreadMessageJump(scopedThreadKey(ENV_ID, replacementThread));
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
