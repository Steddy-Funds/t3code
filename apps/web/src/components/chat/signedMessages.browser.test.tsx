import {
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ThreadId,
  type DesktopIdentityBridge,
  type DesktopLocalCheckResult,
  type DesktopSigningKeysState,
  type IdentityConfirmPayloadResult,
  type IdentityRosterSnapshot,
  type MessageRef,
  type MessageSignature,
  type OverrideRecord,
  type Quote,
  type QuoteContextRecord,
  type Signer,
} from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { createRef, useState } from "react";
import { buildSignedMessageClipboard } from "@t3tools/client-runtime/signed-message-ui";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { signedBlock } from "@t3tools/shared/signedText";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  isMacDesktopSigningAvailable,
  localMessageChecksAtom,
  openOverrideNotifyModal,
  runLocalMessageCheck,
  seededDesktopKeysStateAtom,
  seededIdentityOverridesAtom,
  seededIdentityRosterAtom,
  seededOffersSignedMessagesAtom,
  setComposerSigningNotice,
  useLocalMessageCheck,
  useSignedOnlyRecipient,
} from "../../state/signedMessages";
import { identityEnvironment } from "../../state/identity";
import {
  ComposerContextRecordsContext,
  ComposerContextReferenceChip,
} from "../composerContextPresentation";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { readPastedComposerClipboard } from "../composerInlineTokenPaste";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { MessageIdentityMenu } from "./MessageIdentityMenu";
import { MessagesTimeline } from "./MessagesTimeline";
import { OverrideNotifyDialog, WithdrawMessageDialog } from "./MessageOverrideDialogs";
import { MessageStandingMark } from "./MessageStandingMark";
import { FoldedQuoteChips, QuoteCard } from "./QuoteCard";
import { useSigningComposerBannerItems } from "./SigningComposerBanner";
import { clearThreadMessageJump, pendingThreadMessageJump } from "./threadMessageJump";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";
import type { TimelineEntry } from "../../session-logic";

const ENV_ID = EnvironmentId.make("env-test-signed");
const THREAD_ID = ThreadId.make("thread-test-signed");
const MSG_ID = MessageId.make("msg-test-signed-1");
const REPLACEMENT_MSG_ID = MessageId.make("msg-test-signed-2");
const FP_MARA = "AABBCCDDEEFF00112233445566778899AABBCCDD";
const FP_REMOVED = "11223344556677889900AABBCCDDEEFF11223344";
const FP_UNKNOWN = "99887766554433221100FFEEDDCCBBAA99887766";

const SAMPLE_ARMORED = [
  "-----BEGIN PGP SIGNATURE-----",
  "",
  "iQIzBAABCAAdFiEEqrvM3e7/ABE=",
  "-----END PGP SIGNATURE-----",
].join("\n");

const MARA_KEY = {
  person: "Mara Vance",
  github: ["maravance"],
  role: "person" as const,
  fingerprint: FP_MARA,
  publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\nfake\n-----END PGP PUBLIC KEY BLOCK-----",
  pinnedAt: "2026-12-20T00:00:00.000Z",
  manuallyPinned: true,
};

const REMOVED_KEY = {
  person: "Mara Vance",
  github: ["maravance"],
  role: "person" as const,
  fingerprint: FP_REMOVED,
  publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\nfake\n-----END PGP PUBLIC KEY BLOCK-----",
  pinnedAt: "2026-11-01T00:00:00.000Z",
  removedAt: "2026-12-22T12:00:00.000Z",
  manuallyPinned: true,
};

const ROSTER: IdentityRosterSnapshot = {
  keys: [MARA_KEY, REMOVED_KEY],
  log: [],
  hasRecoveryBreak: false,
  updatedAt: "2026-12-25T00:00:00.000Z",
};

const EMPTY_ROSTER: IdentityRosterSnapshot = {
  keys: [],
  log: [],
  hasRecoveryBreak: false,
  updatedAt: "2026-12-25T00:00:00.000Z",
};

const TARGET_REF: MessageRef = {
  environmentId: ENV_ID,
  threadId: THREAD_ID,
  messageId: MSG_ID,
};

function makeSignature(overrides: Partial<MessageSignature> = {}): MessageSignature {
  return {
    statement: {
      version: 1,
      signers: ["github:maravance" as Signer],
      to: { environmentId: ENV_ID, threadId: THREAD_ID },
      id: MSG_ID,
      date: "2026-12-25T19:32:15.747Z",
      kind: "message",
      files: [],
    },
    armored: SAMPLE_ARMORED,
    fingerprint: FP_MARA,
    verdict: { is: "valid" },
    checkedAt: "2026-12-25T19:32:16.000Z",
    ...overrides,
  };
}

function makeTimelineCtx(
  onOpenThread: TimelineRowSharedState["onOpenThread"] = () => {},
): TimelineRowSharedState {
  return {
    activeThreadEnvironmentId: ENV_ID,
    onOpenThread,
  } as unknown as TimelineRowSharedState;
}

function setup() {
  appAtomRegistry.set(seededIdentityRosterAtom, new Map([[ENV_ID, ROSTER]]));
  appAtomRegistry.set(localMessageChecksAtom, new Map());
  setComposerSigningNotice("route-test", null);
}

function stubDesktopIdentity(checkMessage: DesktopIdentityBridge["checkMessage"]): Disposable {
  const previous = window.desktopBridge;
  const identity = { checkMessage } as unknown as DesktopIdentityBridge;
  window.desktopBridge = {
    ...(previous ?? ({} as NonNullable<typeof window.desktopBridge>)),
    getLocalEnvironmentEnabled: () => false,
    getLocalEnvironmentBootstraps: () => [],
    identity,
  };
  return {
    [Symbol.dispose]() {
      if (previous === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previous;
      }
    },
  };
}

describe("MessageStandingMark (A1, A2, A3, design v7, targetUnchecked)", () => {
  it("hides marks when roster is null or empty and renders accessible marks on a non-empty roster", async () => {
    setup();
    const sig = makeSignature();

    await using hiddenScreen = await render(
      <div>
        <MessageStandingMark
          environmentId={ENV_ID}
          messageRef={TARGET_REF}
          createdBy="user"
          text="Hidden on null roster"
          createdAt="2026-12-25T19:32:15.747Z"
          signature={sig}
          roster={null}
          timestampFormat="12-hour"
        />
        <MessageStandingMark
          environmentId={ENV_ID}
          messageRef={TARGET_REF}
          createdBy="user"
          text="Hidden on empty roster"
          createdAt="2026-12-25T19:32:15.747Z"
          signature={sig}
          roster={EMPTY_ROSTER}
          timestampFormat="12-hour"
        />
      </div>,
    );
    expect(hiddenScreen.container.querySelectorAll("[data-message-standing]")).toHaveLength(0);

    await using screen = await render(
      <div>
        <MessageStandingMark
          environmentId={ENV_ID}
          messageRef={TARGET_REF}
          createdBy="user"
          text="Signed by Mara"
          createdAt="2026-12-25T19:32:15.747Z"
          signature={sig}
          roster={ROSTER}
          timestampFormat="12-hour"
        />
        <MessageStandingMark
          environmentId={ENV_ID}
          messageRef={TARGET_REF}
          createdBy="agent"
          text="From agent"
          createdAt="2026-12-25T19:32:15.747Z"
          roster={ROSTER}
          timestampFormat="12-hour"
        />
        <MessageStandingMark
          environmentId={ENV_ID}
          messageRef={TARGET_REF}
          createdBy="user"
          text="Unsigned user"
          createdAt="2026-12-25T19:32:15.747Z"
          roster={ROSTER}
          timestampFormat="12-hour"
        />
        <MessageStandingMark
          environmentId={ENV_ID}
          messageRef={TARGET_REF}
          createdBy="user"
          text="Tampered"
          createdAt="2026-12-25T19:32:15.747Z"
          signature={makeSignature({ verdict: { is: "bad", why: "mismatch" } })}
          roster={ROSTER}
          timestampFormat="12-hour"
        />
      </div>,
    );

    await expect
      .element(screen.getByRole("button", { name: "Signed by Mara Vance" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Agent message" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Unsigned message" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Bad signature" })).toBeVisible();
  });

  it("shows v7 key_removed wording from roster key and ignores targetUnchecked overrides", async () => {
    setup();
    const removedSig = makeSignature({
      fingerprint: FP_REMOVED,
      verdict: { is: "bad", why: "key_removed" },
    });
    const uncheckedOverride: OverrideRecord = {
      target: TARGET_REF,
      how: "withdrawn",
      by: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: REPLACEMENT_MSG_ID },
      at: "2026-12-25T20:00:00.000Z",
      text: "Should stay hidden",
      statement: removedSig.statement,
      armored: SAMPLE_ARMORED,
      targetUnchecked: true,
    };

    await using screen = await render(
      <MessageStandingMark
        environmentId={ENV_ID}
        messageRef={TARGET_REF}
        createdBy="user"
        text="Signed with removed key"
        createdAt="2026-12-25T19:32:15.747Z"
        signature={removedSig}
        roster={ROSTER}
        override={uncheckedOverride}
        timestampFormat="12-hour"
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Bad signature" }));

    const expectedDate = DateTime.formatIntl(
      DateTime.makeUnsafe(REMOVED_KEY.removedAt),
      new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }),
    );
    await expect
      .element(
        page.getByText(
          `Signed with a key of Mara Vance's that was removed on ${expectedDate}; this machine hadn't checked it before then.`,
        ),
      )
      .toBeVisible();
    expect(page.getByText("Should stay hidden").query()).toBeNull();
  });

  it("offers Add person on an unknown key and runs Check on this Mac locally", async () => {
    setup();
    const unknownSig = makeSignature({
      fingerprint: FP_UNKNOWN,
      verdict: { is: "unknown_key" },
    });
    const checkMessage = vi.fn(async (): Promise<DesktopLocalCheckResult> => ({
      checkedAt: "2026-12-25T19:35:00.000Z",
      fingerprint: FP_UNKNOWN,
      verdict: { is: "bad", why: "mismatch" },
    }));
    using _bridge = stubDesktopIdentity(checkMessage);

    function ConnectedMark() {
      const localCheck = useLocalMessageCheck(
        TARGET_REF,
        unknownSig.armored,
        unknownSig.statement,
        "Unknown signer",
      );
      return (
        <MessageStandingMark
          environmentId={ENV_ID}
          messageRef={TARGET_REF}
          createdBy="user"
          text="Unknown signer"
          createdAt="2026-12-25T19:32:15.747Z"
          signature={unknownSig}
          roster={ROSTER}
          localCheck={localCheck}
          timestampFormat="12-hour"
        />
      );
    }

    await using screen = await render(
      <AppAtomRegistryProvider>
        <ConnectedMark />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Signed by an unknown key" }));
    await expect.element(page.getByRole("button", { name: "Add person" })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Check on this Mac" }));
    expect(checkMessage).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByRole("button", { name: "Bad signature" })).toBeVisible();
  });
});

describe("QuoteCard (A4, design v7)", () => {
  it("renders focus highlight, Compare toggle, withdrawn reason, and not_found state", async () => {
    setup();
    const openThread = vi.fn();
    const quote: Quote = {
      found: "original",
      source: TARGET_REF,
      text: "Approve the release right away",
      carriedText: "Approve the release next week",
      focus: "release right away",
      author: { createdBy: "user" },
      signer: { person: "Mara Vance", github: ["maravance"], role: "person" },
      signature: makeSignature(),
      sentAt: "2026-12-25T19:32:15.747Z",
      overridden: {
        how: "withdrawn",
        by: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: REPLACEMENT_MSG_ID },
        at: "2026-12-25T20:00:00.000Z",
        reason: "Wait for QA sign-off",
      },
      laterFromSigner: { signed: 2, unsigned: 0 },
    };
    const onExpand = vi.fn();
    const record: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote-1"),
      label: "Mara Vance: Approve the release",
      kind: "quote",
      request: { messageId: MSG_ID, threadId: THREAD_ID, environmentId: ENV_ID },
      quote,
    };
    const missingRecord: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote-2"),
      label: "Missing",
      kind: "quote",
      request: { messageId: MessageId.make("msg-missing") },
      quote: {
        found: "not_found",
        text: "Claimed words",
        claimed: {
          environmentId: ENV_ID,
          threadId: THREAD_ID,
          messageId: MessageId.make("msg-missing"),
        },
      },
    };

    await using screen = await render(
      <AppAtomRegistryProvider>
        <TimelineRowCtx value={makeTimelineCtx(openThread)}>
          <QuoteCard record={record} onExpand={onExpand} />
          <QuoteCard record={missingRecord} />
        </TimelineRowCtx>
      </AppAtomRegistryProvider>,
    );

    await expect.element(screen.getByText("Wait for QA sign-off")).toBeVisible();
    await expect.element(screen.getByText("2 later messages there")).toBeVisible();
    const mark = screen.container.querySelector("mark");
    expect(mark?.textContent).toBe("release right away");

    await userEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect(onExpand).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByText("next")).toBeVisible();

    await expect
      .element(screen.getByText("Quote cannot be found for message msg-missing"))
      .toBeVisible();
  });
});

describe("SigningComposerBanner (A6)", () => {
  it("selects the second signed-only recipient when only the first trusts the active key", async () => {
    const other = EnvironmentId.make("second-mail-host");
    using _desktop = stubFullDesktopIdentity({});
    appAtomRegistry.set(seededDesktopKeysStateAtom, MARA_DESKTOP_KEYS);
    appAtomRegistry.set(
      seededIdentityRosterAtom,
      new Map([
        [ENV_ID, ROSTER],
        [other, { ...ROSTER, keys: [REMOVED_KEY] }],
      ]),
    );
    function Recipient() {
      return <span>{useSignedOnlyRecipient([ENV_ID, other])}</span>;
    }
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <Recipient />
        </AppAtomRegistryProvider>,
      );
      await expect.element(screen.getByText(other)).toBeVisible();
      await act(async () => {
        appAtomRegistry.set(
          seededIdentityRosterAtom,
          new Map([
            [ENV_ID, ROSTER],
            [other, ROSTER],
          ]),
        );
      });
      await expect.element(screen.getByText(ENV_ID)).toBeVisible();
    } finally {
      appAtomRegistry.set(seededDesktopKeysStateAtom, null);
      appAtomRegistry.set(seededIdentityRosterAtom, new Map());
    }
  });

  it("renders signing failure actions and signed-only refusal banner with Identity settings link", async () => {
    setup();
    const onRetrySend = vi.fn();
    const onSendUnsigned = vi.fn();

    function BannerHarness() {
      const items = useSigningComposerBannerItems({
        environmentId: ENV_ID,
        routeThreadKey: "route-test",
        onRetrySend,
        onSendUnsigned,
      });
      return <ComposerBannerStack items={items} />;
    }

    await using screen = await render(
      <AppAtomRegistryProvider>
        <BannerHarness />
      </AppAtomRegistryProvider>,
    );

    await act(async () => {
      setComposerSigningNotice("route-test", {
        kind: "signing_failed",
        message: "Touch ID was cancelled.",
        canSendUnsigned: true,
      });
    });
    await expect.element(screen.getByText("Couldn't sign: Touch ID was cancelled.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetrySend).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Send unsigned" }));
    expect(onSendUnsigned).toHaveBeenCalledTimes(1);

    await act(async () => {
      setComposerSigningNotice("route-test", {
        kind: "signing_failed",
        message: "Keychain locked.",
        canSendUnsigned: false,
      });
    });
    await expect.element(screen.getByText("Couldn't sign: Keychain locked.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send unsigned" }).query()).toBeNull();

    await act(async () => {
      setComposerSigningNotice("route-test", {
        kind: "signed_only",
        rejection: { reason: "unsigned" },
      });
    });
    await expect
      .element(screen.getByText("This server only accepts signed messages."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Identity settings" })).toBeVisible();
  });
});

const FP_NORA = "5566778899AABBCCDDEEFF001122334455667788";

const NORA_KEY = {
  person: "Nora Lind",
  github: ["noralind"],
  role: "person" as const,
  fingerprint: FP_NORA,
  publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\nfake-nora\n-----END PGP PUBLIC KEY BLOCK-----",
  pinnedAt: "2026-12-20T00:00:00.000Z",
  manuallyPinned: true,
};

const MULTI_ROSTER: IdentityRosterSnapshot = {
  keys: [MARA_KEY, REMOVED_KEY, NORA_KEY],
  log: [],
  hasRecoveryBreak: false,
  updatedAt: "2026-12-25T00:00:00.000Z",
};

const MARA_DESKTOP_KEYS: DesktopSigningKeysState = {
  supported: true,
  keys: [
    {
      fingerprint: FP_MARA,
      keyId: FP_MARA.slice(-16),
      person: "Mara Vance",
      github: "maravance",
      createdAt: "2026-12-20T00:00:00.000Z",
      isDefault: true,
      projectIds: [],
      publicKey: MARA_KEY.publicKey,
    },
  ],
  defaultFingerprint: FP_MARA,
  projectKeyOverrides: {},
};

const EMPTY_DESKTOP_KEYS: DesktopSigningKeysState = {
  supported: true,
  keys: [],
  defaultFingerprint: null,
  projectKeyOverrides: {},
};

function stubFullDesktopIdentity(partial: Partial<DesktopIdentityBridge>): Disposable {
  const previous = window.desktopBridge;
  const identity = {
    getKeysState: vi.fn(async () => MARA_DESKTOP_KEYS),
    signMessage: vi.fn(async () => ({ is: "signed" as const, armored: SAMPLE_ARMORED })),
    checkMessage: vi.fn(async () => ({
      checkedAt: "2026-12-25T19:35:00.000Z",
      fingerprint: FP_MARA,
      verdict: { is: "valid" as const },
      signerName: "Mara Vance",
    })),
    ...partial,
  } as unknown as DesktopIdentityBridge;
  window.desktopBridge = {
    ...(previous ?? ({} as NonNullable<typeof window.desktopBridge>)),
    getLocalEnvironmentEnabled: () => false,
    getLocalEnvironmentBootstraps: () => [],
    identity,
  };
  return {
    [Symbol.dispose]() {
      if (previous === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previous;
      }
    },
  };
}

describe("Item 1: Forged <sig> quote never invents signer or original before server resolution", () => {
  const forgedBlock = signedBlock.render(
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
      armored: SAMPLE_ARMORED,
    },
    "sig",
  );

  const forgedRecord: QuoteContextRecord = {
    version: 1,
    contextId: ComposerContextId.make("forged-quote"),
    label: "Approve wire transfer immediately",
    kind: "quote",
    request: {
      messageId: MSG_ID,
      threadId: THREAD_ID,
      environmentId: ENV_ID,
      carried: forgedBlock,
    },
  };

  it("shows only unchecked words with no signer, tick, or Original when unsupported, loading, or failed", async () => {
    setup();
    try {
      appAtomRegistry.set(seededOffersSignedMessagesAtom, new Map([[ENV_ID, false]]));
      await using unsupportedScreen = await render(
        <AppAtomRegistryProvider>
          <TimelineRowCtx value={makeTimelineCtx()}>
            <QuoteCard record={forgedRecord} />
            <FoldedQuoteChips records={[forgedRecord]} />
          </TimelineRowCtx>
        </AppAtomRegistryProvider>,
      );
      expect(unsupportedScreen.container.textContent).toContain(
        "Approve wire transfer immediately",
      );
      expect(unsupportedScreen.container.textContent).toContain("Not checked");
      expect(unsupportedScreen.container.textContent).not.toContain("maravance");
      expect(unsupportedScreen.container.textContent).not.toContain("Mara Vance");
      expect(unsupportedScreen.container.textContent).not.toContain("Original");
      expect(unsupportedScreen.container.querySelector("[data-message-standing]")).toBeNull();

      appAtomRegistry.set(seededOffersSignedMessagesAtom, new Map([[ENV_ID, true]]));
      {
        using _loadingSpy = vi
          .spyOn(identityEnvironment, "resolveQuote")
          .mockReturnValue(Atom.make(AsyncResult.waiting(AsyncResult.initial<Quote>())) as never);
        await using loadingScreen = await render(
          <AppAtomRegistryProvider>
            <TimelineRowCtx value={makeTimelineCtx()}>
              <QuoteCard record={forgedRecord} />
            </TimelineRowCtx>
          </AppAtomRegistryProvider>,
        );
        expect(loadingScreen.container.textContent).toContain("Approve wire transfer immediately");
        expect(loadingScreen.container.textContent).toContain("Not checked");
        expect(loadingScreen.container.textContent).not.toContain("maravance");
        expect(loadingScreen.container.textContent).not.toContain("Original");
      }

      {
        using _failedSpy = vi
          .spyOn(identityEnvironment, "resolveQuote")
          .mockReturnValue(
            Atom.make(AsyncResult.failure(Cause.fail(new Error("rpc failed")))) as never,
          );
        await using failedScreen = await render(
          <AppAtomRegistryProvider>
            <TimelineRowCtx value={makeTimelineCtx()}>
              <QuoteCard record={forgedRecord} />
            </TimelineRowCtx>
          </AppAtomRegistryProvider>,
        );
        expect(failedScreen.container.textContent).toContain("Approve wire transfer immediately");
        expect(failedScreen.container.textContent).toContain("Not checked");
        expect(failedScreen.container.textContent).not.toContain("maravance");
        expect(failedScreen.container.textContent).not.toContain("Original");
      }
    } finally {
      appAtomRegistry.set(seededOffersSignedMessagesAtom, new Map());
    }
  });

  it("omits unchecked signer name from ComposerQuoteContextChip details", async () => {
    setup();
    const records = new Map([
      [forgedRecord.contextId, { kind: "quote" as const, record: forgedRecord }],
    ]);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ComposerContextRecordsContext value={records}>
          <ComposerContextReferenceChip
            kind="quote"
            contextId={forgedRecord.contextId}
            label={forgedRecord.label}
          />
        </ComposerContextRecordsContext>
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button"));
    expect(document.body.textContent).toContain("Approve wire transfer immediately");
    expect(document.body.textContent).not.toContain("maravance");
  });
});

describe("Item 2 & Item 4: MessageIdentityMenu gating and Sign-this payload verification", () => {
  it("gates menu actions by roster, Mac key ownership, valid standing, and override status", async () => {
    setup();
    appAtomRegistry.set(seededIdentityRosterAtom, new Map([[ENV_ID, MULTI_ROSTER]]));
    appAtomRegistry.set(seededIdentityOverridesAtom, new Map([[ENV_ID, { overrides: [] }]]));
    appAtomRegistry.set(seededDesktopKeysStateAtom, MARA_DESKTOP_KEYS);
    using _bridge = stubFullDesktopIdentity({});

    const maraSig = makeSignature({ fingerprint: FP_MARA, verdict: { is: "valid" } });
    const noraSig = makeSignature({
      fingerprint: FP_NORA,
      verdict: { is: "valid" },
      statement: {
        ...makeSignature().statement,
        signers: ["github:noralind" as Signer],
      },
    });
    const badSig = makeSignature({ fingerprint: FP_MARA, verdict: { is: "bad", why: "mismatch" } });

    {
      await using noRosterScreen = await render(
        <AppAtomRegistryProvider>
          <MessageIdentityMenu
            environmentId={ENV_ID}
            threadRef={{ environmentId: ENV_ID, threadId: THREAD_ID }}
            threadId={THREAD_ID}
            messageId={MSG_ID}
            rawText="Ship it"
            plainText="Ship it"
            records={[]}
            signature={maraSig}
            isUserMessage
            hasRoster={false}
          />
        </AppAtomRegistryProvider>,
      );
      expect(
        noRosterScreen.getByRole("button", { name: "More message actions" }).query(),
      ).toBeNull();
    }

    {
      await using maraOwnScreen = await render(
        <AppAtomRegistryProvider>
          <MessageIdentityMenu
            environmentId={ENV_ID}
            threadRef={{ environmentId: ENV_ID, threadId: THREAD_ID }}
            threadId={THREAD_ID}
            messageId={MSG_ID}
            rawText="Ship it"
            plainText="Ship it"
            records={[]}
            signature={maraSig}
            isUserMessage
            hasRoster
          />
        </AppAtomRegistryProvider>,
      );
      await userEvent.click(maraOwnScreen.getByRole("button", { name: "More message actions" }));
      await expect.element(page.getByRole("menuitem", { name: "Replace" })).toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: "Withdraw" })).toBeVisible();
      expect(page.getByRole("menuitem", { name: "Sign this" }).query()).toBeNull();
    }

    {
      await using noraScreen = await render(
        <AppAtomRegistryProvider>
          <MessageIdentityMenu
            environmentId={ENV_ID}
            threadRef={{ environmentId: ENV_ID, threadId: THREAD_ID }}
            threadId={THREAD_ID}
            messageId={MSG_ID}
            rawText="Nora said this"
            plainText="Nora said this"
            records={[]}
            signature={noraSig}
            isUserMessage
            hasRoster
          />
        </AppAtomRegistryProvider>,
      );
      await userEvent.click(noraScreen.getByRole("button", { name: "More message actions" }));
      await expect.element(page.getByRole("menuitem", { name: "Copy for gpg" })).toBeVisible();
      expect(page.getByRole("menuitem", { name: "Replace" }).query()).toBeNull();
      expect(page.getByRole("menuitem", { name: "Withdraw" }).query()).toBeNull();
    }

    {
      await using badScreen = await render(
        <AppAtomRegistryProvider>
          <MessageIdentityMenu
            environmentId={ENV_ID}
            threadRef={{ environmentId: ENV_ID, threadId: THREAD_ID }}
            threadId={THREAD_ID}
            messageId={MSG_ID}
            rawText="Tampered"
            plainText="Tampered"
            records={[]}
            signature={badSig}
            isUserMessage
            hasRoster
          />
        </AppAtomRegistryProvider>,
      );
      await userEvent.click(badScreen.getByRole("button", { name: "More message actions" }));
      expect(page.getByRole("menuitem", { name: "Replace" }).query()).toBeNull();
      expect(page.getByRole("menuitem", { name: "Withdraw" }).query()).toBeNull();
      expect(page.getByRole("menuitem", { name: "Sign this" }).query()).toBeNull();
    }

    {
      await using unsignedWithKeyScreen = await render(
        <AppAtomRegistryProvider>
          <MessageIdentityMenu
            environmentId={ENV_ID}
            threadRef={{ environmentId: ENV_ID, threadId: THREAD_ID }}
            threadId={THREAD_ID}
            messageId={MSG_ID}
            sentAt="2026-12-25T19:32:15.747Z"
            rawText="Unsigned note"
            plainText="Unsigned note"
            records={[]}
            signature={undefined}
            isUserMessage
            hasRoster
          />
        </AppAtomRegistryProvider>,
      );
      await userEvent.click(
        unsignedWithKeyScreen.getByRole("button", { name: "More message actions" }),
      );
      await expect.element(page.getByRole("menuitem", { name: "Sign this" })).toBeVisible();
      expect(page.getByRole("menuitem", { name: "Replace" }).query()).toBeNull();
      expect(page.getByRole("menuitem", { name: "Withdraw" }).query()).toBeNull();
    }

    appAtomRegistry.set(seededDesktopKeysStateAtom, EMPTY_DESKTOP_KEYS);
    {
      await using unsignedNoKeyScreen = await render(
        <AppAtomRegistryProvider>
          <MessageIdentityMenu
            environmentId={ENV_ID}
            threadRef={{ environmentId: ENV_ID, threadId: THREAD_ID }}
            threadId={THREAD_ID}
            messageId={MSG_ID}
            sentAt="2026-12-25T19:32:15.747Z"
            rawText="Unsigned note"
            plainText="Unsigned note"
            records={[]}
            signature={undefined}
            isUserMessage
            hasRoster
          />
        </AppAtomRegistryProvider>,
      );
      expect(
        unsignedNoKeyScreen.getByRole("button", { name: "More message actions" }).query(),
      ).toBeNull();
    }

    appAtomRegistry.set(seededDesktopKeysStateAtom, MARA_DESKTOP_KEYS);
    appAtomRegistry.set(
      seededIdentityOverridesAtom,
      new Map([
        [
          ENV_ID,
          {
            overrides: [
              {
                target: TARGET_REF,
                how: "withdrawn",
                by: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: REPLACEMENT_MSG_ID },
                at: "2026-12-25T20:00:00.000Z",
                text: "Withdrawn",
                statement: maraSig.statement,
                armored: SAMPLE_ARMORED,
              },
            ],
          },
        ],
      ]),
    );
    {
      await using withdrawnScreen = await render(
        <AppAtomRegistryProvider>
          <MessageIdentityMenu
            environmentId={ENV_ID}
            threadRef={{ environmentId: ENV_ID, threadId: THREAD_ID }}
            threadId={THREAD_ID}
            messageId={MSG_ID}
            rawText="Ship it"
            plainText="Ship it"
            records={[]}
            signature={maraSig}
            isUserMessage
            hasRoster
          />
        </AppAtomRegistryProvider>,
      );
      await userEvent.click(withdrawnScreen.getByRole("button", { name: "More message actions" }));
      expect(page.getByRole("menuitem", { name: "Replace" }).query()).toBeNull();
      expect(page.getByRole("menuitem", { name: "Withdraw" }).query()).toBeNull();
    }
    appAtomRegistry.set(seededDesktopKeysStateAtom, null);
    appAtomRegistry.set(seededIdentityOverridesAtom, new Map());
  });

  it("refuses Sign this without signing when server returns other words or another message id", async () => {
    setup();
    appAtomRegistry.set(seededIdentityRosterAtom, new Map([[ENV_ID, MULTI_ROSTER]]));
    appAtomRegistry.set(seededDesktopKeysStateAtom, MARA_DESKTOP_KEYS);
    const signMessage = vi.fn(async () => ({ is: "signed" as const, armored: SAMPLE_ARMORED }));
    using confirmSpy = vi
      .spyOn(identityEnvironment.confirmMessage, "run")
      .mockImplementation(() => Effect.succeed({} as never));
    using _bridge = stubFullDesktopIdentity({ signMessage });

    const expectedSentAt = "2026-12-25T19:32:15.747Z";
    const badPayloads: ReadonlyArray<IdentityConfirmPayloadResult> = [
      {
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        messageId: MSG_ID,
        text: "DIFFERENT WORDS FROM SERVER",
        sentAt: expectedSentAt,
        files: [],
      },
      {
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        messageId: MessageId.make("msg-other"),
        text: "Original unsigned text",
        sentAt: expectedSentAt,
        files: [],
      },
      {
        environmentId: ENV_ID,
        threadId: ThreadId.make("thread-other"),
        messageId: MSG_ID,
        text: "Original unsigned text",
        sentAt: expectedSentAt,
        files: [],
      },
      {
        environmentId: EnvironmentId.make("env-other"),
        threadId: THREAD_ID,
        messageId: MSG_ID,
        text: "Original unsigned text",
        sentAt: expectedSentAt,
        files: [],
      },
      {
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        messageId: MSG_ID,
        text: "Original unsigned text",
        sentAt: "2026-12-25T20:00:00.000Z",
        files: [],
      },
    ];

    try {
      for (const badPayload of badPayloads) {
        using _getPayload = vi
          .spyOn(identityEnvironment.getConfirmPayload, "run")
          .mockImplementation(() => Effect.succeed(badPayload));
        await using screen = await render(
          <AppAtomRegistryProvider>
            <MessageIdentityMenu
              environmentId={ENV_ID}
              threadRef={{ environmentId: ENV_ID, threadId: THREAD_ID }}
              threadId={THREAD_ID}
              messageId={MSG_ID}
              sentAt={expectedSentAt}
              rawText="Original unsigned text"
              plainText="Original unsigned text"
              records={[]}
              signature={undefined}
              isUserMessage
              hasRoster
            />
          </AppAtomRegistryProvider>,
        );
        await userEvent.click(screen.getByRole("button", { name: "More message actions" }));
        await userEvent.click(page.getByRole("menuitem", { name: "Sign this" }));
        expect(signMessage).not.toHaveBeenCalled();
        expect(confirmSpy).not.toHaveBeenCalled();
      }
    } finally {
      appAtomRegistry.set(seededDesktopKeysStateAtom, null);
    }
  });
});

describe("Item 3 & Item 5: Mac local signer name and OverrideNotifyDialog states", () => {
  it.each(["message", "mail-reply"] as const)(
    "checks the original %s text on the Mac without sending the server roster",
    async (kind) => {
      setup();
      const displayed = "Server says bad, Mac says Local Mac Mara";
      const original = kind === "mail-reply" ? "Answer (Deploy?): Yes" : displayed;
      const badServerSig = makeSignature({
        verdict: { is: "bad", why: "mismatch" },
        statement: { ...makeSignature().statement, kind },
        ...(kind === "mail-reply" ? { signedText: original } : {}),
      });
      const checkMessage = vi.fn<DesktopIdentityBridge["checkMessage"]>(
        async (): Promise<DesktopLocalCheckResult> => ({
          checkedAt: "2026-12-25T19:35:00.000Z",
          fingerprint: FP_MARA,
          verdict: { is: "valid" },
          signerName: "Local Mac Mara",
        }),
      );
      using _bridge = stubDesktopIdentity(checkMessage);

      function ConnectedMark() {
        const localCheck = useLocalMessageCheck(
          TARGET_REF,
          badServerSig.armored,
          badServerSig.statement,
          original,
        );
        return (
          <MessageStandingMark
            environmentId={ENV_ID}
            messageRef={TARGET_REF}
            createdBy="user"
            text={displayed}
            createdAt="2026-12-25T19:32:15.747Z"
            signature={badServerSig}
            roster={ROSTER}
            localCheck={localCheck}
            timestampFormat="12-hour"
          />
        );
      }

      await using screen = await render(
        <AppAtomRegistryProvider>
          <ConnectedMark />
        </AppAtomRegistryProvider>,
      );

      await userEvent.click(screen.getByRole("button", { name: "Bad signature" }));
      await userEvent.click(page.getByRole("button", { name: "Check on this Mac" }));

      expect(checkMessage).toHaveBeenCalledTimes(1);
      const checkArg = checkMessage.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
      expect(checkArg).toBeDefined();
      expect("roster" in checkArg).toBe(false);
      expect(checkArg.text).toBe(original);
      await expect.element(page.getByText(/Local Mac Mara/)).toBeVisible();
    },
  );

  it("shows error with Retry on failed overrideHolders, badges idle threads as Idle, and marks alreadyNotified", async () => {
    setup();
    let attempt = 0;
    using _holders = vi.spyOn(identityEnvironment.overrideHolders, "run").mockImplementation(() => {
      attempt += 1;
      if (attempt === 1) {
        return Effect.fail(new Error("rpc unavailable") as never);
      }
      return Effect.succeed({
        holders: [
          {
            environmentId: ENV_ID,
            threadId: ThreadId.make("thread-idle"),
            title: "Idle rollout thread",
            active: false,
            settled: false,
            alreadyNotified: true,
          },
          {
            environmentId: ENV_ID,
            threadId: ThreadId.make("thread-running"),
            title: "Running review thread",
            active: true,
            settled: false,
            alreadyNotified: false,
          },
        ],
      });
    });

    try {
      openOverrideNotifyModal({ environmentId: ENV_ID, target: TARGET_REF, kind: "retract" });
      await using _screen = await render(
        <AppAtomRegistryProvider>
          <OverrideNotifyDialog />
        </AppAtomRegistryProvider>,
      );

      await expect
        .element(page.getByText("Could not load threads that quote this message."))
        .toBeVisible();
      expect(page.getByText("No other threads quote this message.").query()).toBeNull();

      await userEvent.click(page.getByRole("button", { name: "Retry" }));
      await expect.element(page.getByText("Idle rollout thread")).toBeVisible();
      await expect.element(page.getByText("Idle", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Notified", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Running", { exact: true })).toBeVisible();
      expect(page.getByText("Waiting", { exact: true }).query()).toBeNull();
    } finally {
      openOverrideNotifyModal(null);
    }
  });

  it("renders Quote.removedKey design v7 wording on a key_removed quote card and popover even without local roster entry", async () => {
    setup();
    appAtomRegistry.set(seededIdentityRosterAtom, new Map([[ENV_ID, ROSTER]]));
    const removedQuote: Quote = {
      found: "original",
      source: TARGET_REF,
      text: "Raise the daily transfer cap to $50,000",
      author: { createdBy: "user" },
      removedKey: {
        person: "Tomas Sato",
        removedAt: "2026-12-18T09:30:00.000Z",
      },
      sentAt: "2026-12-25T19:32:15.747Z",
      signature: makeSignature({
        fingerprint: "C3D4E5F60718293A4B5C6D7E8F90112233445566",
        verdict: { is: "bad", why: "key_removed" },
        statement: {
          ...makeSignature().statement,
          signers: ["github:spoofed" as Signer],
        },
      }),
      laterFromSigner: { signed: 0, unsigned: 0 },
    };
    const record: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote-removed-key"),
      label: "Raise the daily transfer cap",
      kind: "quote",
      request: {
        messageId: MSG_ID,
        threadId: THREAD_ID,
        environmentId: ENV_ID,
      },
      quote: removedQuote,
    };

    await using screen = await render(
      <AppAtomRegistryProvider>
        <TimelineRowCtx value={makeTimelineCtx()}>
          <QuoteCard record={record} />
        </TimelineRowCtx>
      </AppAtomRegistryProvider>,
    );

    await expect.element(screen.getByRole("button", { name: "Bad signature" })).toBeVisible();
    await expect
      .element(
        screen.getByText(
          /Signed with a key of Tomas Sato's that was removed on .+; this machine hadn't checked it before then\./,
        ),
      )
      .toBeVisible();
    expect(screen.getByText("Unsigned", { exact: true }).query()).toBeNull();
    expect(screen.getByText(/spoofed/).query()).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Bad signature" }));
    await expect
      .element(
        page
          .getByText(
            /Signed with a key of Tomas Sato's that was removed on .+; this machine hadn't checked it before then\./,
          )
          .nth(1),
      )
      .toBeVisible();
  });

  it("shows agent standing and hides Sign this when context.editedByAgent is true", async () => {
    setup();
    using _bridge = stubFullDesktopIdentity({});
    appAtomRegistry.set(seededDesktopKeysStateAtom, MARA_DESKTOP_KEYS);
    const onSignMessage = vi.fn();

    await using screen = await render(
      <AppAtomRegistryProvider>
        <MessageStandingMark
          environmentId={ENV_ID}
          messageRef={TARGET_REF}
          createdBy="user"
          editedByAgent={true}
          text="Rewritten by agent"
          createdAt="2026-12-25T19:32:15.747Z"
          roster={ROSTER}
          timestampFormat="24-hour"
          onSignMessage={onSignMessage}
        />
        <MessageIdentityMenu
          environmentId={ENV_ID}
          threadRef={{ environmentId: ENV_ID, threadId: THREAD_ID }}
          threadId={THREAD_ID}
          messageId={MSG_ID}
          rawText="Rewritten by agent"
          plainText="Rewritten by agent"
          sentAt="2026-12-25T19:32:15.747Z"
          records={[]}
          isUserMessage={true}
          editedByAgent={true}
          hasRoster={true}
        />
      </AppAtomRegistryProvider>,
    );

    const mark = screen.getByRole("button", { name: "Agent message" });
    await expect.element(mark).toBeVisible();
    await expect.element(mark).toHaveAttribute("data-message-standing", "agent");
    expect(screen.getByRole("button", { name: "More message actions" }).query()).toBeNull();

    await userEvent.click(mark);
    await expect.element(page.getByText("Agent", { exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: "Sign this" }).query()).toBeNull();
  });

  it("shows timeout wording instead of not found on quote cards, folded chips, and composer chips", async () => {
    setup();
    appAtomRegistry.set(seededIdentityRosterAtom, new Map([[ENV_ID, ROSTER]]));
    const timeoutRecord: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote-timeout-1"),
      kind: "quote",
      label: "Quoted message",
      request: {
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        messageId: MSG_ID,
      },
      quote: {
        found: "not_found",
        reason: "timeout",
        text: "Hold the release until tests pass",
        claimed: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
      },
    };
    const draftRecords = new Map([
      [timeoutRecord.contextId, { kind: "quote" as const, record: timeoutRecord }],
    ]);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <TimelineRowCtx value={makeTimelineCtx()}>
          <QuoteCard record={timeoutRecord} />
          <FoldedQuoteChips records={[timeoutRecord]} />
          <ComposerContextRecordsContext value={draftRecords}>
            <ComposerContextReferenceChip
              kind="quote"
              contextId={timeoutRecord.contextId}
              label={timeoutRecord.label}
              onRemove={() => {}}
            />
          </ComposerContextRecordsContext>
        </TimelineRowCtx>
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(
        screen.getByText(`Could not reach the other machine in time to check message ${MSG_ID}`),
      )
      .toBeVisible();
    await expect.element(screen.getByText("Timed out", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Quoted message · Other machine timed out"))
      .toBeVisible();
    expect(screen.getByText(/Quote cannot be found/).query()).toBeNull();
    expect(screen.getByText("Not found", { exact: true }).query()).toBeNull();
  });

  it("Astra #13 & C5/Astra #15: gates Mac signing to darwin and keys local checks by full text/statement/armored", async () => {
    setup();
    const prevBridge = window.desktopBridge;
    try {
      (window as unknown as { desktopBridge?: unknown }).desktopBridge = {
        getClientPlatform: () => "linux",
        identity: { getKeysState: async () => MARA_DESKTOP_KEYS },
      };
      expect(isMacDesktopSigningAvailable()).toBe(false);

      (window as unknown as { desktopBridge?: unknown }).desktopBridge = {
        getClientPlatform: () => "win32",
        identity: { getKeysState: async () => MARA_DESKTOP_KEYS },
      };
      expect(isMacDesktopSigningAvailable()).toBe(false);

      (window as unknown as { desktopBridge?: unknown }).desktopBridge = {
        getClientPlatform: () => "darwin",
        identity: {
          getKeysState: async () => MARA_DESKTOP_KEYS,
          checkMessage: async (input: { text: string }) => ({
            checkedAt: "2026-12-26T00:00:00.000Z",
            fingerprint: FP_MARA,
            verdict:
              input.text === "Original text"
                ? ({ is: "valid" } as const)
                : ({ is: "bad", why: "mismatch" } as const),
          }),
        },
      };
      expect(isMacDesktopSigningAvailable()).toBe(true);

      const sig = makeSignature();
      await runLocalMessageCheck({
        ref: TARGET_REF,
        statement: sig.statement,
        text: "Original text",
        armored: sig.armored,
      });
      await runLocalMessageCheck({
        ref: TARGET_REF,
        statement: sig.statement,
        text: "Edited text",
        armored: sig.armored,
      });
      expect(appAtomRegistry.get(localMessageChecksAtom).size).toBe(2);
    } finally {
      (window as unknown as { desktopBridge?: unknown }).desktopBridge = prevBridge;
    }
  });

  it("Visual H1/C6 & H2/H3/C7/M6/C9/C10/Astra #5,#6,#11,#12,#19: QuoteCard and FoldedQuoteChips regressions", async () => {
    setup();
    appAtomRegistry.set(seededIdentityRosterAtom, new Map([[ENV_ID, EMPTY_ROSTER]]));
    const quoteRecord: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote-empty-roster"),
      kind: "quote",
      label: "Ship v2",
      request: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
      quote: {
        found: "original",
        source: TARGET_REF,
        text: "do not deploy",
        carriedText: "",
        author: { createdBy: "user" },
        signer: { person: "Mara Vance", github: ["maravance"], role: "person" },
        sentAt: "2026-12-25T19:32:15.747Z",
        signature: makeSignature(),
        laterFromSigner: { signed: 0, unsigned: 2 },
        answers: [
          {
            messageId: MessageId.make("ans-1"),
            text: "First question",
            covered: true,
            hashMatches: true,
          },
          {
            messageId: MessageId.make("ans-2"),
            text: "Altered question",
            covered: true,
            hashMatches: false,
          },
        ],
      },
    };
    await using emptyScreen = await render(
      <AppAtomRegistryProvider>
        <TimelineRowCtx value={makeTimelineCtx()}>
          <FoldedQuoteChips records={[quoteRecord]} />
          <QuoteCard record={quoteRecord} />
        </TimelineRowCtx>
      </AppAtomRegistryProvider>,
    );
    expect(emptyScreen.container.querySelector("[data-quote-standing]")).toBeNull();
    expect(emptyScreen.container.querySelector("[data-message-standing]")).toBeNull();
    expect(emptyScreen.container.textContent).not.toContain("Mara Vance");
    expect(emptyScreen.container.textContent).toContain("Quote");

    appAtomRegistry.set(seededIdentityRosterAtom, new Map());
    await using nullRosterScreen = await render(
      <AppAtomRegistryProvider>
        <TimelineRowCtx value={makeTimelineCtx()}>
          <QuoteCard record={quoteRecord} />
        </TimelineRowCtx>
      </AppAtomRegistryProvider>,
    );
    expect(nullRosterScreen.container.querySelector("[data-quote-standing]")).toBeNull();
    expect(nullRosterScreen.container.textContent).not.toContain("Mara Vance");

    appAtomRegistry.set(seededIdentityRosterAtom, new Map([[ENV_ID, ROSTER]]));
    const liveOverride: OverrideRecord = {
      target: TARGET_REF,
      by: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: REPLACEMENT_MSG_ID },
      how: "withdrawn",
      at: "2026-12-26T00:10:00.000Z",
      text: "Hold off",
      statement: { ...makeSignature().statement, kind: "retract" },
      armored: SAMPLE_ARMORED,
    };
    appAtomRegistry.set(
      seededIdentityOverridesAtom,
      new Map([[ENV_ID, { overrides: [liveOverride] }]]),
    );

    const carriedBadRecord: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote-carried-bad"),
      kind: "quote",
      label: "Carried bad",
      request: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: REPLACEMENT_MSG_ID },
      quote: {
        found: "carried",
        source: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: REPLACEMENT_MSG_ID },
        text: "Carried text",
        author: { createdBy: "user" },
        sentAt: "2026-12-25T19:32:15.747Z",
        signature: makeSignature({ verdict: { is: "bad", why: "mismatch" } }),
        laterFromSigner: { signed: 0, unsigned: 2 },
      },
    };

    await using screen = await render(
      <AppAtomRegistryProvider>
        <TimelineRowCtx value={makeTimelineCtx()}>
          <QuoteCard record={quoteRecord} />
          <QuoteCard record={carriedBadRecord} />
        </TimelineRowCtx>
      </AppAtomRegistryProvider>,
    );

    await expect.element(screen.getByText("Withdrawn", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("2 later unsigned messages there").first()).toBeVisible();
    await expect.element(screen.getByText("Altered question")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Compare" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Compare" }));
    await expect.element(screen.getByText("do not deploy").nth(1)).toBeVisible();
    expect(screen.getByText(/0 later messages there/).query()).toBeNull();
  });

  it("Visual H2/M7/M1/M3/M11/M15: Withdraw form layout, own key mark, short fp, Replaces link, signing banner", async () => {
    setup();
    using _bridge = stubFullDesktopIdentity({});
    const FP_NORA = "223344556677889900112233445566778899AABB";
    const multiRoster: IdentityRosterSnapshot = {
      ...ROSTER,
      keys: [
        ...ROSTER.keys,
        {
          person: "Nora Lind",
          github: ["noralind"],
          role: "person",
          fingerprint: FP_NORA,
          publicKey: MARA_KEY.publicKey,
          pinnedAt: "2026-12-20T00:00:00.000Z",
          manuallyPinned: true,
        },
      ],
    };
    appAtomRegistry.set(seededIdentityRosterAtom, new Map([[ENV_ID, multiRoster]]));
    appAtomRegistry.set(seededDesktopKeysStateAtom, MARA_DESKTOP_KEYS);

    const replacesRecord: OverrideRecord = {
      target: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MessageId.make("msg-prev") },
      by: TARGET_REF,
      how: "replaced",
      at: "2026-12-26T00:00:00.000Z",
      text: "Updated words",
      statement: makeSignature().statement,
      armored: SAMPLE_ARMORED,
    };

    const routeKey = `${ENV_ID}:${THREAD_ID}`;
    setComposerSigningNotice(routeKey, {
      kind: "signing_failed",
      message: "Touch ID cancelled",
      canSendUnsigned: true,
    });

    {
      await using dialogScreen = await render(
        <AppAtomRegistryProvider>
          <WithdrawMessageDialog
            open={true}
            onOpenChange={() => {}}
            environmentId={ENV_ID}
            target={TARGET_REF}
            messagePreview="Original message"
          />
        </AppAtomRegistryProvider>,
      );

      const withdrawForm = page.getByRole("dialog").element().querySelector("form");
      expect(withdrawForm?.className).toContain("contents");
      const reasonInput = page.getByLabelText("Reason (optional)").element() as HTMLInputElement;
      expect(reasonInput.placeholder).toBe("");
      void dialogScreen;
    }

    function Harness() {
      const items = useSigningComposerBannerItems({
        environmentId: ENV_ID,
        routeThreadKey: routeKey,
        onRetrySend: () => {},
        onSendUnsigned: () => {},
      });
      return (
        <>
          <ComposerBannerStack items={items} />
          <MessageStandingMark
            environmentId={ENV_ID}
            messageRef={TARGET_REF}
            createdBy="user"
            text="Own message"
            createdAt="2026-12-25T19:32:15.747Z"
            signature={makeSignature({
              statement: {
                ...makeSignature().statement,
                kind: "confirm",
                sent: "2026-12-25T19:32:15.747Z",
                date: "2026-12-25T19:32:20.000Z",
              },
            })}
            roster={multiRoster}
            replaces={replacesRecord}
            timestampFormat="24-hour"
            onOpenMessageRef={() => {}}
          />
        </>
      );
    }

    await using screen = await render(
      <AppAtomRegistryProvider>
        <Harness />
      </AppAtomRegistryProvider>,
    );

    const ownMark = screen.getByRole("button", { name: "Signed by Mara Vance" });
    expect(ownMark.element().textContent?.trim()).toBe("");

    await expect.element(screen.getByText(/Couldn't sign: Touch ID cancelled/)).toBeVisible();
    const bannerButtons = Array.from(screen.container.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(bannerButtons.indexOf("Try again")).toBeGreaterThan(
      bannerButtons.indexOf("Send unsigned"),
    );

    await userEvent.click(ownMark);
    await expect.element(page.getByText("6677 8899 AABB CCDD")).toBeVisible();
    await expect.element(page.getByText("Replaces an earlier message")).toBeVisible();
    await expect.element(page.getByText("Sent", { exact: true })).toBeVisible();
  });

  it("M3: extracts signed blocks before restoring HTML links outside them in browser DOM", () => {
    setup();
    const block = signedBlock.render(
      {
        statement: {
          version: 1,
          signers: ["github:maravance" as Signer],
          to: { environmentId: ENV_ID, threadId: THREAD_ID },
          id: MessageId.make("msg-m3-dom"),
          date: "2026-12-26T00:00:00.000Z",
          kind: "message",
          files: [],
        },
        text: "See docs before shipping",
        armored: SAMPLE_ARMORED,
      },
      "sig",
    );
    const htmlBlock = block
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replace("docs", '<a href="https://example.com/inside">docs</a>');
    const pasted = readPastedComposerClipboard({
      getData: (type) => {
        if (type === "text/plain") return `Check docs and\n${block}`;
        if (type === "text/html") {
          return `<p>Check <a href="https://example.com/outside">docs</a> and</p><p>${htmlBlock}</p>`;
        }
        return "";
      },
    });
    expect(pasted.context?.records).toHaveLength(1);
    const quoteRecord = pasted.context?.records[0];
    expect(quoteRecord?.kind).toBe("quote");
    if (
      quoteRecord?.kind === "quote" &&
      "request" in quoteRecord &&
      "carried" in quoteRecord.request
    ) {
      expect(quoteRecord.request.carried).toBe(block);
    }
    expect(pasted.text).toContain("[docs](https://example.com/outside)");
  });

  it("Astra #24 & M2 (A10/A11): copies signed messages across all clipboard flavors, round-trips nested <sig>, pastes as text, and preserves chips on unsigned menu Copy", async () => {
    setup();
    const writes: Array<Record<string, string>> = [];
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: async (items: ClipboardItems) => {
          const entry: Record<string, string> = {};
          for (const item of items) {
            for (const type of item.types) {
              const blob = await item.getType(type);
              entry[type] = await blob.text();
            }
          }
          writes.push(entry);
        },
        writeText: async (text: string) => {
          writes.push({ "text/plain": text });
        },
      },
    });
    try {
      const innerSig = signedBlock.render(
        {
          statement: {
            version: 1,
            signers: ["github:noralind" as Signer],
            to: { environmentId: ENV_ID, threadId: THREAD_ID },
            id: MessageId.make("msg-inner"),
            date: "2026-12-25T19:30:00.000Z",
            kind: "message",
            files: [],
          },
          text: "Inner approval",
          armored: SAMPLE_ARMORED,
        },
        "sig",
      );
      const outerText = `Forwarding:\n${innerSig}`;
      const outerSig = makeSignature({
        statement: {
          ...makeSignature().statement,
          id: MessageId.make("msg-outer"),
        },
      });
      const built = buildSignedMessageClipboard({
        text: outerText,
        signature: outerSig,
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        messageId: MessageId.make("msg-outer"),
        records: [],
      });
      if (!built) throw new Error("expected signed clipboard payload");
      await writeTextToClipboard(
        built.plain,
        undefined,
        built.fragment ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: built.fragment } : undefined,
      );
      const latest = writes.at(-1);
      expect(latest?.["text/plain"]).toContain("<sig");
      expect(latest?.["text/html"]).toContain("data-t3-context-fragment=");

      const fromAll = readPastedComposerClipboard({
        getData: (type) => {
          if (type === COMPOSER_CONTEXT_CLIPBOARD_MIME) {
            return built.fragment ?? "";
          }
          if (type === "text/html") return latest?.["text/html"] ?? "";
          if (type === "text/plain") return latest?.["text/plain"] ?? "";
          return "";
        },
      });
      expect(fromAll.context?.records).toHaveLength(1);
      expect(fromAll.context?.records[0]?.kind).toBe("quote");

      const fromHtmlOnly = readPastedComposerClipboard({
        getData: (type) => {
          if (type === "text/html") return latest?.["text/html"] ?? "";
          if (type === "text/plain") return latest?.["text/plain"] ?? "";
          return "";
        },
      });
      expect(fromHtmlOnly.context?.records).toHaveLength(1);
      expect(fromHtmlOnly.context?.records[0]?.kind).toBe("quote");

      const fromPlainOnly = readPastedComposerClipboard({
        getData: (type) => (type === "text/plain" ? (latest?.["text/plain"] ?? "") : ""),
      });
      expect(fromPlainOnly.context?.records).toHaveLength(1);
      expect(fromPlainOnly.context?.records[0]?.kind).toBe("quote");

      const asText = readPastedComposerClipboard(
        {
          getData: (type) => (type === "text/plain" ? (latest?.["text/plain"] ?? "") : ""),
        },
        true,
      );
      expect(asText.context).toBeNull();
      expect(asText.text).not.toContain("BEGIN PGP SIGNATURE");
      expect(asText.text).toContain("Forwarding:");

      const threadRecord = {
        version: 1 as const,
        kind: "thread" as const,
        contextId: ComposerContextId.make("thread_ctx-unsigned"),
        label: "Spec thread",
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        title: "Spec thread",
      };
      const unsignedCopyText = `See [Spec thread](t3-context://v1/thread/${threadRecord.contextId})`;
      const unsignedFragment = {
        version: 1 as const,
        source: { environmentId: ENV_ID, messageId: MSG_ID },
        records: [threadRecord],
      };

      appAtomRegistry.set(seededIdentityOverridesAtom, new Map([[ENV_ID, { overrides: [] }]]));
      appAtomRegistry.set(seededDesktopKeysStateAtom, MARA_DESKTOP_KEYS);
      using _bridge = stubFullDesktopIdentity({});

      await using screen = await render(
        <AppAtomRegistryProvider>
          <MessageIdentityMenu
            environmentId={ENV_ID}
            threadRef={null}
            threadId={THREAD_ID}
            messageId={MSG_ID}
            rawText={unsignedCopyText}
            plainText="See Spec thread"
            copyText={unsignedCopyText}
            contextClipboardFragment={encodeComposerContextFragment(unsignedFragment)}
            sentAt="2026-12-25T19:32:15.747Z"
            records={[threadRecord]}
            isUserMessage
            hasRoster
          />
        </AppAtomRegistryProvider>,
      );

      writes.length = 0;
      await userEvent.click(screen.getByRole("button", { name: "More message actions" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Copy" }));
      await expect.poll(() => writes.length).toBeGreaterThan(0);
      expect(writes.at(-1)?.["text/plain"]).toBe(unsignedCopyText);
      expect(writes.at(-1)?.["text/html"]).toContain("data-t3-context-fragment=");
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(navigator, "clipboard", originalDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  });

  it("jumps to the target message on Original click, paging earlier history when unloaded and highlighting briefly", async () => {
    setup();
    clearThreadMessageJump();
    appAtomRegistry.set(seededIdentityRosterAtom, new Map([[ENV_ID, ROSTER]]));

    const targetId = MessageId.make("msg-jump-target");
    const missingId = MessageId.make("msg-jump-missing");
    const routeKey = `${ENV_ID}:${THREAD_ID}`;

    const makeEntry = (
      id: MessageId,
      text: string,
      createdAt: string,
      records: QuoteContextRecord[] = [],
    ): TimelineEntry => ({
      id,
      kind: "message",
      createdAt,
      message: {
        id,
        runId: null,
        role: "user",
        text,
        createdAt,
        updatedAt: createdAt,
        streaming: false,
        ...(records.length > 0 ? { context: { version: 1, records } } : {}),
      },
    });

    const targetQuoteRecord: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote-jump-target"),
      kind: "quote",
      label: "Ship the release",
      request: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: targetId },
      quote: {
        found: "original",
        source: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: targetId },
        text: "Ship the release after staging passes",
        author: { createdBy: "user" },
        signer: { person: "Mara Vance", github: ["maravance"], role: "person" },
        sentAt: "2026-12-25T10:00:00.000Z",
        signature: makeSignature(),
        laterFromSigner: { signed: 0, unsigned: 0 },
      },
    };
    const missingQuoteRecord: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote-jump-missing"),
      kind: "quote",
      label: "Missing message",
      request: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: missingId },
      quote: {
        found: "original",
        source: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: missingId },
        text: "This message was removed from history",
        author: { createdBy: "user" },
        signer: { person: "Mara Vance", github: ["maravance"], role: "person" },
        sentAt: "2026-12-25T10:01:00.000Z",
        signature: makeSignature(),
        laterFromSigner: { signed: 0, unsigned: 0 },
      },
    };

    const earlierEntries: ReadonlyArray<TimelineEntry> = [
      makeEntry(targetId, "Ship the release after staging passes", "2026-12-25T10:00:00.000Z"),
      ...Array.from({ length: 12 }, (_, idx) =>
        makeEntry(
          MessageId.make(`msg-filler-${idx}`),
          `Filler message ${idx} with enough text to push the list past one viewport.`,
          `2026-12-25T10:${String(idx + 2).padStart(2, "0")}:00.000Z`,
        ),
      ),
    ];

    const latestEntry = makeEntry(
      MessageId.make("msg-latest-quoting"),
      `${formatComposerContextReference(targetQuoteRecord)}\n${formatComposerContextReference(missingQuoteRecord)}\nPlease confirm both.`,
      "2026-12-25T10:30:00.000Z",
      [targetQuoteRecord, missingQuoteRecord],
    );

    const loadCalls: Array<string | undefined> = [];
    const listRef = createRef<LegendListRef | null>();

    function JumpHarness() {
      const [loadedEarlier, setLoadedEarlier] = useState(false);
      const entries = loadedEarlier ? [...earlierEntries, latestEntry] : [latestEntry];
      return (
        <div className="h-[320px] w-[640px]">
          <MessagesTimeline
            listRef={listRef}
            timelineEntries={entries}
            isWorking={false}
            latestRun={null}
            turnDiffSummaries={[]}
            runs={[]}
            routeThreadKey={routeKey}
            onOpenThread={() => {}}
            supportsConversationRollback={false}
            onRevertToTurnCount={() => {}}
            isRevertingCheckpoint={false}
            onImageExpand={() => {}}
            activeThreadEnvironmentId={ENV_ID}
            markdownCwd={undefined}
            resolvedTheme="light"
            timestampFormat="24-hour"
            workspaceRoot={undefined}
            anchorMessageId={null}
            onAnchorReady={() => {}}
            onAnchorSizeChanged={() => {}}
            contentInsetEndAdjustment={0}
            emptyPlaceholderInset={0}
            liveFollowEnabled={false}
            onIsAtEndChange={() => {}}
            historyControls={{
              hasMoreHistory: !loadedEarlier,
              loading: false,
              error: null,
              onLoadEarlier: (throughEntryId) => {
                loadCalls.push(throughEntryId);
                setLoadedEarlier(true);
              },
            }}
          />
        </div>
      );
    }

    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <JumpHarness />
        </AppAtomRegistryProvider>,
      );

      const originalButtons = screen.getByRole("button", { name: "Original" });
      await expect.element(originalButtons.first()).toBeVisible();
      await userEvent.click(originalButtons.first());

      await expect.poll(() => loadCalls).toEqual([targetId]);
      await expect
        .element(
          page.elementLocator(
            screen.container.querySelector(
              `[data-message-id="${targetId}"][data-message-jump-highlight="true"]`,
            ) as HTMLElement,
          ),
        )
        .toBeVisible();
      expect(pendingThreadMessageJump(routeKey)).toBeNull();

      await userEvent.click(screen.getByRole("button", { name: "Original" }).nth(1));
      await expect.poll(() => pendingThreadMessageJump(routeKey)).toBeNull();
    } finally {
      clearThreadMessageJump();
    }
  });
});
