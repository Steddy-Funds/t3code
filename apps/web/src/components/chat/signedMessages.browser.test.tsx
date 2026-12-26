import {
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ThreadId,
  type DesktopIdentityBridge,
  type DesktopLocalCheckResult,
  type IdentityRosterSnapshot,
  type MessageRef,
  type MessageSignature,
  type OverrideRecord,
  type Quote,
  type QuoteContextRecord,
  type Signer,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  localMessageChecksAtom,
  seededIdentityRosterAtom,
  setComposerSigningNotice,
  useLocalMessageCheck,
} from "../../state/signedMessages";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { MessageStandingMark } from "./MessageStandingMark";
import { QuoteCard } from "./QuoteCard";
import { useSigningComposerBannerItems } from "./SigningComposerBanner";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";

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
        screen.getByText(
          `Signed with a key of Mara Vance's that was removed on ${expectedDate}; this machine hadn't checked it before then.`,
        ),
      )
      .toBeVisible();
    expect(screen.getByText("Should stay hidden").query()).toBeNull();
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
      const localCheck = useLocalMessageCheck(TARGET_REF, unknownSig.armored);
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
    await expect.element(screen.getByRole("button", { name: "Add person" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Check on this Mac" }));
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
          <QuoteCard record={record} />
          <QuoteCard record={missingRecord} />
        </TimelineRowCtx>
      </AppAtomRegistryProvider>,
    );

    await expect.element(screen.getByText("Wait for QA sign-off")).toBeVisible();
    await expect.element(screen.getByText("2 later messages there")).toBeVisible();
    const mark = screen.container.querySelector("mark");
    expect(mark?.textContent).toBe("release right away");

    await userEvent.click(screen.getByRole("button", { name: "Compare" }));
    await expect.element(screen.getByText("next")).toBeVisible();

    await expect
      .element(screen.getByText("Quote cannot be found for message msg-missing"))
      .toBeVisible();
  });
});

describe("SigningComposerBanner (A6)", () => {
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
    await expect.element(screen.getByText("Touch ID was cancelled.")).toBeVisible();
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
    await expect.element(screen.getByText("Keychain locked.")).toBeVisible();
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
