import {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
  ProjectId,
  ThreadId,
  type DesktopLocalCheckResult,
  type IdentityRosterSnapshot,
  type MessageRef,
  type MessageSignature,
  type OverrideRecord,
  type Quote,
  type RosterKey,
  type SignedStatement,
  type Signer,
} from "@t3tools/contracts";
import { shouldRetryThreadOutboxDelivery } from "./state/threadOutbox.ts";
import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { armorSignature, signedBlock } from "@t3tools/shared/signedText";
import * as DateTime from "effect/DateTime";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  buildGpgBlock,
  signedBodyText,
  buildSignedMessageClipboard,
  canBackSignMessage,
  canMacKeyPersonSignTarget,
  checkedOverrides,
  diffQuotedWords,
  extractPastedSignedQuotes,
  extractSignedOnlyRejection,
  findMacSigningKeyForTarget,
  findOverriddenByMessage,
  findOverrideForMessage,
  formatFingerprint,
  formatQuoteChipLabel,
  formatShortFingerprint,
  inspectQuoteAnswers,
  isOwnDesktopKey,
  quoteCardStanding,
  resolveMessageStandingDisplay,
  resolveQuoteProofDisplay,
  resolveSigningSendState,
  signatureProblemMessage,
  signedOnlyRejectionMessage,
  splitUserMessageQuotes,
  validateConfirmPayload,
} from "./signedMessageUi.ts";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");
const MSG_ID = MessageId.make("msg-1");
const REPLACEMENT_MSG_ID = MessageId.make("msg-2");
const FP_MARA = "AABBCCDD11223344556677889900AABBCCDD1122";
const FP_OTHER = "11223344556677889900AABBCCDD112233445566";
const SAMPLE_SIG_BYTES = Uint8Array.from({ length: 64 }, (_, index) => (index * 29 + 7) & 0xff);
const SAMPLE_ARMORED = armorSignature(Buffer.from(SAMPLE_SIG_BYTES).toString("base64"));

const MARA_KEY: RosterKey = {
  fingerprint: FP_MARA,
  person: "Mara Vance",
  github: ["maravance"],
  role: "person",
  publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\n...\n-----END PGP PUBLIC KEY BLOCK-----",
  pinnedAt: "2026-12-01T10:00:00.000Z",
  manuallyPinned: true,
};

const REMOVED_KEY: RosterKey = {
  ...MARA_KEY,
  removedAt: "2026-12-20T15:30:00.000Z",
};

const ROSTER: IdentityRosterSnapshot = {
  keys: [MARA_KEY],
  log: [],
  hasRecoveryBreak: false,
  updatedAt: "2026-12-20T15:30:00.000Z",
};

const EMPTY_ROSTER: IdentityRosterSnapshot = {
  keys: [],
  log: [],
  hasRecoveryBreak: false,
  updatedAt: null,
};

function makeStatement(overrides: Partial<SignedStatement> = {}): SignedStatement {
  return {
    version: 1,
    signers: ["github:maravance" as Signer],
    to: { environmentId: ENV_ID, threadId: THREAD_ID },
    id: MSG_ID,
    date: "2026-12-25T19:32:15.747Z",
    kind: "message",
    files: [],
    ...overrides,
  };
}

function makeSignature(overrides: Partial<MessageSignature> = {}): MessageSignature {
  return {
    statement: makeStatement(),
    armored: SAMPLE_ARMORED,
    fingerprint: FP_MARA,
    verdict: { is: "valid" },
    checkedAt: "2026-12-25T19:32:16.000Z",
    ...overrides,
  };
}

const TARGET_REF: MessageRef = {
  environmentId: ENV_ID,
  threadId: THREAD_ID,
  messageId: MSG_ID,
};

const REPLACEMENT_REF: MessageRef = {
  environmentId: ENV_ID,
  threadId: THREAD_ID,
  messageId: REPLACEMENT_MSG_ID,
};

describe("composer signing", () => {
  const key = {
    is: "available",
    fingerprint: formatFingerprint(FP_MARA.toLowerCase()),
    signers: ["github:MaraVance"],
  } as const;
  const strict = { offersSignedMessages: true, signedMessagesOnly: true, key, roster: ROSTER };
  const permissive = { ...strict, signedMessagesOnly: false };

  it("requires an active person with the complete fingerprint and matching GitHub account", () => {
    expect(resolveSigningSendState(strict)).toEqual({
      status: "signed",
      signingFingerprint: FP_MARA,
    });
    for (const roster of [
      null,
      EMPTY_ROSTER,
      { keys: [REMOVED_KEY] },
      { keys: [{ ...MARA_KEY, role: "agent" as const }] },
      { keys: [{ ...MARA_KEY, github: ["different"] }] },
      { keys: [{ ...MARA_KEY, fingerprint: FP_OTHER }] },
      { keys: [{ ...MARA_KEY, fingerprint: FP_MARA.slice(-16) }] },
    ]) {
      expect(resolveSigningSendState({ ...strict, roster }).status).toBe("blocked");
    }
    const short = { ...key, fingerprint: FP_MARA.slice(-16) };
    expect(
      resolveSigningSendState({
        ...strict,
        key: short,
        roster: { keys: [{ ...MARA_KEY, fingerprint: short.fingerprint }] },
      }).status,
    ).toBe("blocked");
    expect(resolveSigningSendState({ ...strict, key: { ...key, signers: [] } }).status).toBe(
      "blocked",
    );
    expect(
      mSource(signedOnlyRejectionMessage({ reason: "unsigned" }, { isMobile: true })),
    ).toContain("Identity");
  });

  it("distinguishes signed but untrusted from absent keys, unknown trust and unsupported hosts", () => {
    const absent = { is: "unavailable", why: "no_key" } as const;
    expect(resolveSigningSendState({ ...permissive, roster: EMPTY_ROSTER })).toEqual({
      status: "untrusted",
      signingFingerprint: FP_MARA,
    });
    expect(resolveSigningSendState({ ...permissive, roster: null }).status).toBe("signed");
    expect(resolveSigningSendState({ ...permissive, key: absent }).status).toBe("unsigned");
    expect(resolveSigningSendState({ ...strict, key: absent }).status).toBe("blocked");
    expect(resolveSigningSendState({ ...strict, offersSignedMessages: false }).status).toBe(
      "blocked",
    );
    expect(resolveSigningSendState({ ...permissive, offersSignedMessages: false }).status).toBe(
      "unsigned",
    );
  });

  it("blocks sending quietly while keys load on permissive hosts", () => {
    expect(resolveSigningSendState({ ...permissive, key: "loading" })).toMatchObject({
      status: "blocked",
      showAlert: false,
    });
    expect(resolveSigningSendState({ ...strict, key: "loading" })).toMatchObject({
      status: "blocked",
      showAlert: true,
    });
  });

  it("never treats loading, storage errors or a stale key selection as no key", () => {
    for (const unavailable of [
      "loading",
      "error",
      { is: "failed", message: "Key lost" },
    ] as const) {
      expect(resolveSigningSendState({ ...permissive, key: unavailable }).status).toBe("blocked");
      expect(resolveSigningSendState({ ...strict, key: unavailable }).status).toBe("blocked");
    }
  });
});

describe("resolveMessageStandingDisplay", () => {
  it("hides marks when the roster is unknown (null) or empty", () => {
    const sig = makeSignature();
    expect(
      resolveMessageStandingDisplay({
        message: { createdBy: "user", signature: sig },
        roster: null,
      }).visible,
    ).toBe(false);

    expect(
      resolveMessageStandingDisplay({
        message: { createdBy: "user", signature: sig },
        roster: EMPTY_ROSTER,
      }).visible,
    ).toBe(false);
  });

  it("resolves person, agent, unsigned, and bad_signature standings on a non-empty roster", () => {
    const personDisplay = resolveMessageStandingDisplay({
      message: { createdBy: "user", signature: makeSignature() },
      roster: ROSTER,
    });
    expect(personDisplay.visible).toBe(true);
    expect(personDisplay.effectiveStanding).toBe("person");
    expect(personDisplay.rosterKey?.person).toBe("Mara Vance");

    const agentDisplay = resolveMessageStandingDisplay({
      message: { createdBy: "agent" },
      roster: ROSTER,
    });
    expect(agentDisplay.visible).toBe(true);
    expect(agentDisplay.effectiveStanding).toBe("agent");

    const unsignedDisplay = resolveMessageStandingDisplay({
      message: { createdBy: "user" },
      roster: ROSTER,
    });
    expect(unsignedDisplay.visible).toBe(true);
    expect(unsignedDisplay.effectiveStanding).toBe("unsigned");

    const badDisplay = resolveMessageStandingDisplay({
      message: {
        createdBy: "user",
        signature: makeSignature({ verdict: { is: "bad", why: "mismatch" } }),
      },
      roster: ROSTER,
    });
    expect(badDisplay.visible).toBe(true);
    expect(badDisplay.effectiveStanding).toBe("bad_signature");
  });

  it("implements all 4 rows of the Mac local check comparison table", () => {
    const validSig = makeSignature();
    const badSig = makeSignature({ verdict: { is: "bad", why: "mismatch" } });

    const macOk: DesktopLocalCheckResult = {
      checkedAt: "2026-12-25T19:33:00.000Z",
      verdict: { is: "valid" },
      fingerprint: FP_MARA,
      signerName: "Mara Vance",
      signerGithub: ["maravance"],
    };
    const macBad: DesktopLocalCheckResult = {
      checkedAt: "2026-12-25T19:33:00.000Z",
      verdict: { is: "bad", why: "mismatch" },
      fingerprint: FP_MARA,
    };
    const macUnknown: DesktopLocalCheckResult = {
      checkedAt: "2026-12-25T19:33:00.000Z",
      verdict: { is: "unknown_key" },
      fingerprint: FP_OTHER,
    };

    const okOk = resolveMessageStandingDisplay({
      message: { createdBy: "user", signature: validSig },
      roster: ROSTER,
      localCheck: macOk,
    });
    expect(okOk.macComparison).toBe("matches");
    expect(okOk.effectiveStanding).toBe("person");

    const okBad = resolveMessageStandingDisplay({
      message: { createdBy: "user", signature: validSig },
      roster: ROSTER,
      localCheck: macBad,
    });
    expect(okBad.macComparison).toBe("mac_disagrees_bad");
    expect(okBad.effectiveStanding).toBe("bad_signature");

    const badOk = resolveMessageStandingDisplay({
      message: { createdBy: "user", signature: badSig },
      roster: ROSTER,
      localCheck: macOk,
    });
    expect(badOk.macComparison).toBe("server_disagrees_bad");
    expect(badOk.effectiveStanding).toBe("bad_signature");

    const okUnknown = resolveMessageStandingDisplay({
      message: { createdBy: "user", signature: validSig },
      roster: ROSTER,
      localCheck: macUnknown,
    });
    expect(okUnknown.macComparison).toBe("mac_unknown_key");
    expect(okUnknown.effectiveStanding).toBe("person");
  });
});

describe("unchecked override filtering (targetUnchecked)", () => {
  const checkedRecord: OverrideRecord = {
    target: TARGET_REF,
    how: "replaced",
    by: REPLACEMENT_REF,
    at: "2026-12-25T20:00:00.000Z",
    text: "Clarified scope",
    statement: makeStatement({ id: REPLACEMENT_MSG_ID, overrides: TARGET_REF }),
    armored: SAMPLE_ARMORED,
  };
  const uncheckedRecord: OverrideRecord = {
    ...checkedRecord,
    targetUnchecked: true,
  };

  it("ignores override records marked targetUnchecked across all helpers", () => {
    expect(checkedOverrides([uncheckedRecord])).toEqual([]);
    expect(findOverrideForMessage([uncheckedRecord], TARGET_REF)).toBeNull();
    expect(findOverriddenByMessage([uncheckedRecord], REPLACEMENT_REF)).toBeNull();

    const display = resolveMessageStandingDisplay({
      message: { createdBy: "user", signature: makeSignature() },
      roster: ROSTER,
      override: uncheckedRecord,
      replaces: uncheckedRecord,
    });
    expect(display.override).toBeNull();
    expect(display.replaces).toBeNull();
  });

  it("applies the same override record when targetUnchecked is absent", () => {
    expect(checkedOverrides([checkedRecord])).toEqual([checkedRecord]);
    expect(findOverrideForMessage([checkedRecord], TARGET_REF)).toEqual(checkedRecord);
    expect(findOverriddenByMessage([checkedRecord], REPLACEMENT_REF)).toEqual(checkedRecord);

    const display = resolveMessageStandingDisplay({
      message: { createdBy: "user", signature: makeSignature() },
      roster: ROSTER,
      override: checkedRecord,
      replaces: checkedRecord,
    });
    expect(display.override).toEqual(checkedRecord);
    expect(display.replaces).toEqual(checkedRecord);
  });
});

describe("signatureProblemMessage for key_removed (design v7)", () => {
  it("uses the roster key person and formatted removal date when available", () => {
    const expectedDate = DateTime.formatIntl(
      DateTime.makeUnsafe(REMOVED_KEY.removedAt!),
      new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }),
    );
    const resolved = mSource(signatureProblemMessage("key_removed", REMOVED_KEY, "en-US"));
    expect(resolved).toBe(
      `Signed with a key of Mara Vance's that was removed on ${expectedDate}; this machine hadn't checked it before then.`,
    );
  });

  it("falls back cleanly when no roster key or no removedAt date is available", () => {
    const fallback =
      "Signed with a key that was removed; this machine hadn't checked it before then.";
    expect(mSource(signatureProblemMessage("key_removed"))).toBe(fallback);
    expect(mSource(signatureProblemMessage("key_removed", null))).toBe(fallback);
    expect(mSource(signatureProblemMessage("key_removed", MARA_KEY, "en-US"))).toBe(fallback);
    expect(
      mSource(signedOnlyRejectionMessage({ reason: "bad_signature", problem: "key_removed" })),
    ).toBe(fallback);
  });
});

describe("signed clipboard, paste extraction, and Gate 8 nested <sig> round-trip", () => {
  it("builds 3-layer signed clipboard payload and gpg block for signed messages, null for unsigned", () => {
    expect(
      buildSignedMessageClipboard({
        text: "Ship it",
        signature: undefined,
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        messageId: MSG_ID,
      }),
    ).toBeNull();

    const sig = makeSignature();
    const clip = buildSignedMessageClipboard({
      text: "Ship it",
      signature: sig,
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      messageId: MSG_ID,
    });
    expect(clip).not.toBeNull();
    expect(clip!.plain).toContain("<sig");
    expect(clip!.plain).toContain("Ship it");
    expect(clip!.fragment).not.toBeNull();

    const decoded = decodeComposerContextFragment(clip!.fragment!);
    expect(decoded?.quote).toBeDefined();
    if (decoded?.quote && "messageId" in decoded.quote) {
      expect(decoded.quote.carried).toBe(clip!.plain);
      expect(decoded.quote.messageId).toBe(MSG_ID);
    } else {
      throw new Error("Expected carried quote in clipboard fragment");
    }

    const gpg = buildGpgBlock({ text: "Ship it", signature: sig });
    expect(gpg).toContain("-----BEGIN PGP SIGNED MESSAGE-----");
    expect(gpg).toContain("Ship it");
    expect(gpg).toContain("-----END PGP SIGNATURE-----");
  });

  it("local checking and both clipboard formats use the signed mail body across wrapper changes", () => {
    const original = makeSignature();
    const signature: MessageSignature = {
      ...original,
      statement: { ...original.statement, kind: "mail-reply" },
      signedText: "Answer (Send now?): Yes",
    };
    for (const text of ["First wrapper", "A later wrapper"]) {
      const clip = buildSignedMessageClipboard({
        text,
        signature,
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        messageId: MSG_ID,
      });
      expect(signedBodyText(text, signature)).toBe(signature.signedText);
      expect(signedBodyText(text, original)).toBe(text);
      for (const block of [clip?.plain, buildGpgBlock({ text, signature })]) {
        expect(block).toContain(signature.signedText);
        expect(block).not.toContain(text);
      }
    }
  });

  it("extracts a pasted <sig> or gpg block (even inside prose) into an inline quote chip", () => {
    const sig = makeSignature();
    const block = signedBlock.render(
      { statement: sig.statement, text: "Approve the release", armored: sig.armored },
      "sig",
    );
    let seq = 0;
    const extracted = extractPastedSignedQuotes({
      text: `Please follow this:\n${block}\nThanks!`,
      fragment: null,
      plainTextOnly: false,
      makeContextId: () => `ctx-${++seq}`,
    });
    expect(extracted.matched).toBe(true);
    expect(extracted.records).toHaveLength(1);
    expect(extracted.text).toContain("Please follow this:");
    expect(extracted.text).toContain("Thanks!");

    const split = splitUserMessageQuotes(extracted.text, extracted.records);
    expect(split.quotes).toHaveLength(1);
    expect(split.quotes[0]?.source.length).toBeGreaterThan(0);

    const gpg = buildGpgBlock({ text: "Approve the release", signature: sig })!;
    const fromGpg = extractPastedSignedQuotes({
      text: gpg,
      fragment: null,
      plainTextOnly: false,
      makeContextId: () => `gpg-${++seq}`,
    });
    expect(fromGpg.matched).toBe(true);
    expect(fromGpg.records).toHaveLength(1);

    const stripped = extractPastedSignedQuotes({
      text: `Note:\n${block}`,
      fragment: null,
      plainTextOnly: true,
      makeContextId: () => `plain-${++seq}`,
    });
    expect(stripped.matched).toBe(true);
    expect(stripped.records).toHaveLength(0);
    expect(stripped.text).toBe("Note:\nApprove the release");
  });

  it("Gate 8: preserves a <sig> whose own words contain a nested <sig> as one single valid chip", () => {
    const innerSig = makeSignature({
      statement: makeStatement({ id: MessageId.make("inner-msg") }),
    });
    const innerBlock = signedBlock.render(
      { statement: innerSig.statement, text: "Inner words", armored: innerSig.armored },
      "sig",
    );
    const outerSig = makeSignature({
      statement: makeStatement({ id: MessageId.make("outer-msg") }),
    });
    const outerBlock = signedBlock.render(
      { statement: outerSig.statement, text: innerBlock, armored: outerSig.armored },
      "sig",
    );

    const extracted = extractPastedSignedQuotes({
      text: outerBlock,
      fragment: null,
      plainTextOnly: false,
      makeContextId: () => "outer-chip",
    });
    expect(extracted.matched).toBe(true);
    expect(extracted.records).toHaveLength(1);
    const record = extracted.records[0]!;
    expect("carried" in record.request).toBe(true);
    if ("carried" in record.request && record.request.carried !== undefined) {
      const parsed = signedBlock.find(record.request.carried);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]?.words).toBe(innerBlock);
      expect(parsed[0]?.statement.id).toBe("outer-msg");
    } else {
      throw new Error("Expected carried signed block on pasted quote record");
    }
  });
});

describe("formatting and quoteCardStanding helpers", () => {
  it("formats fingerprints in 4-char uppercase groups", () => {
    expect(formatFingerprint("aabbccdd11223344")).toBe("AABB CCDD 1122 3344");
  });

  it("computes quote card standing from quote state and roster", () => {
    const notFound: Quote = { found: "not_found", text: "Missing message" };
    expect(quoteCardStanding(notFound, ROSTER)).toBe("not_found");

    const signedOriginal: Quote = {
      found: "original",
      source: TARGET_REF,
      text: "Hello",
      author: { createdBy: "user" },
      signature: makeSignature(),
      sentAt: "2026-12-25T19:32:15.747Z",
      laterFromSigner: { signed: 0, unsigned: 0 },
    };
    expect(quoteCardStanding(signedOriginal, ROSTER)).toBe("person");
  });

  it("uses Quote.removedKey for design v7 key_removed wording without treating the person as a valid signer", () => {
    const removedQuote: Extract<Quote, { found: "original" }> = {
      found: "original",
      source: TARGET_REF,
      text: "Raise the daily transfer cap",
      author: { createdBy: "user" },
      removedKey: {
        person: "Tomas Sato",
        removedAt: "2026-12-18T09:30:00.000Z",
      },
      signature: makeSignature({
        fingerprint: "9999999999999999999999999999999999999999",
        verdict: { is: "bad", why: "key_removed" },
      }),
      sentAt: "2026-12-25T19:32:15.747Z",
      laterFromSigner: { signed: 0, unsigned: 0 },
    };

    const resolved = resolveQuoteProofDisplay(removedQuote, ROSTER);
    expect(resolved.display.effectiveStanding).toBe("bad_signature");
    expect(resolved.display.rosterKey).toBeNull();
    expect(resolved.removedKey).toEqual({
      person: "Tomas Sato",
      removedAt: "2026-12-18T09:30:00.000Z",
    });

    const msgText = mSource(signatureProblemMessage("key_removed", resolved.removedKey, "en-US"));
    expect(msgText).toContain("Tomas Sato");
    expect(msgText).toContain("Dec 18, 2026");
    expect(msgText).toContain("this machine hadn't checked it before then.");
  });

  it("Item 8: formats quote chip labels from words only without unchecked signer names", () => {
    expect(formatQuoteChipLabel("Approve the release right away")).toBe(
      "Approve the release right away",
    );
    const sig = makeSignature();
    const block = signedBlock.render(
      { statement: sig.statement, text: "Approve the release", armored: sig.armored },
      "sig",
    );
    const extracted = extractPastedSignedQuotes({
      text: block,
      fragment: null,
      plainTextOnly: false,
      makeContextId: () => "chip-1",
    });
    expect(extracted.records[0]?.label).toBe("Approve the release");
    expect(extracted.records[0]?.label).not.toContain("maravance");
  });

  it("Item 2: validates confirm payload fields strictly against the message on screen", () => {
    const expected = {
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      messageId: MSG_ID,
      text: "Original words",
      sentAt: "2026-12-25T19:32:15.747Z",
      attachmentCount: 0,
    };
    const base = {
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      messageId: MSG_ID,
      text: "Original words",
      sentAt: "2026-12-25T19:32:15.747Z",
      files: [],
    };
    expect(validateConfirmPayload(expected, base)).toEqual({ ok: true });
    expect(validateConfirmPayload(expected, { ...base, text: "Altered words" })).toEqual({
      ok: false,
      mismatch: "text",
    });
    expect(validateConfirmPayload(expected, { ...base, messageId: REPLACEMENT_MSG_ID })).toEqual({
      ok: false,
      mismatch: "message",
    });
    expect(validateConfirmPayload({ ...expected, attachmentCount: 1 }, base)).toEqual({
      ok: false,
      mismatch: "attachments",
    });
  });

  it("Item 4: matches Mac key person to target signer across replaced keys and rejects other people", () => {
    const replacedMaraKey: RosterKey = {
      ...MARA_KEY,
      fingerprint: FP_OTHER,
    };
    const multiRoster: IdentityRosterSnapshot = {
      keys: [
        REMOVED_KEY,
        replacedMaraKey,
        {
          fingerprint: "5566778899AABBCCDDEEFF001122334455667788",
          person: "Nora Lind",
          github: ["noralind"],
          role: "person",
          publicKey: MARA_KEY.publicKey,
          pinnedAt: "2026-12-01T10:00:00.000Z",
          manuallyPinned: true,
        },
      ],
      log: [],
      hasRecoveryBreak: false,
      updatedAt: "2026-12-20T15:30:00.000Z",
    };
    const macWithReplacedMaraKey = {
      supported: true,
      keys: [
        {
          fingerprint: FP_OTHER,
          keyId: FP_OTHER.slice(-16),
          person: "Mara Vance",
          github: "maravance",
          publicKey: MARA_KEY.publicKey,
          createdAt: "2026-12-21T00:00:00.000Z",
          isDefault: true,
          projectIds: [],
        },
      ],
      defaultFingerprint: FP_OTHER,
      projectKeyOverrides: {},
    };
    expect(
      canMacKeyPersonSignTarget({
        signature: makeSignature({ fingerprint: FP_MARA, verdict: { is: "valid" } }),
        roster: multiRoster,
        desktopKeys: macWithReplacedMaraKey,
      }),
    ).toBe(true);
    expect(
      canMacKeyPersonSignTarget({
        signature: makeSignature({
          fingerprint: "5566778899AABBCCDDEEFF001122334455667788",
          verdict: { is: "valid" },
        }),
        roster: multiRoster,
        desktopKeys: macWithReplacedMaraKey,
      }),
    ).toBe(false);
    expect(
      canMacKeyPersonSignTarget({
        signature: makeSignature({ fingerprint: FP_MARA, verdict: { is: "bad", why: "mismatch" } }),
        roster: multiRoster,
        desktopKeys: macWithReplacedMaraKey,
      }),
    ).toBe(false);
  });
});

describe("Piece 4 integration: editedByAgent and typed signedOnly errors", () => {
  it("never shows the user's mark when context.editedByAgent is true", () => {
    const unsignedAgentEdited = resolveMessageStandingDisplay({
      message: {
        createdBy: "user",
        context: { editedByAgent: true },
      },
      roster: ROSTER,
    });
    expect(unsignedAgentEdited.visible).toBe(true);
    expect(unsignedAgentEdited.effectiveStanding).toBe("agent");
    expect(unsignedAgentEdited.rosterKey).toBeNull();

    const badSigAgentEdited = resolveMessageStandingDisplay({
      message: {
        createdBy: "user",
        editedByAgent: true,
        signature: makeSignature({ verdict: { is: "bad", why: "mismatch" } }),
      },
      roster: ROSTER,
    });
    expect(badSigAgentEdited.effectiveStanding).toBe("bad_signature");
  });

  it("extracts typed signedOnly rejections from dispatch and launch errors without retrying outbox", () => {
    const dispatchErr = new OrchestrationV2DispatchCommandError({
      commandId: CommandId.make("cmd-signed-only"),
      commandType: "queued-run.edit",
      message: "Signed only",
      signedOnly: { reason: "unknown_key" },
    });
    const launchErr = new OrchestrationV2ThreadLaunchError({
      commandId: CommandId.make("cmd-launch-signed-only"),
      projectId: ProjectId.make("project-1"),
      message: "Signed only",
      signedOnly: { reason: "bad_signature", problem: "mismatch" },
    });

    expect(extractSignedOnlyRejection(dispatchErr)).toEqual({ reason: "unknown_key" });
    expect(extractSignedOnlyRejection(launchErr)).toEqual({
      reason: "bad_signature",
      problem: "mismatch",
    });
    expect(shouldRetryThreadOutboxDelivery(dispatchErr)).toBe(false);
    expect(shouldRetryThreadOutboxDelivery(launchErr)).toBe(false);
  });
});

describe("Review findings regression guards (Cluster A)", () => {
  it("C4/M1/Astra #8: rejects removed or other-person local keys and picks the qualifying active key", () => {
    const FP_NORA = "BBBB2222BBBB2222BBBB2222BBBB2222BBBB2222";
    const FP_MARA_NEW = "CCCC3333CCCC3333CCCC3333CCCC3333CCCC3333";
    const roster = {
      keys: [
        REMOVED_KEY,
        {
          ...MARA_KEY,
          fingerprint: FP_MARA_NEW,
          github: ["mara-work"],
        },
        {
          ...MARA_KEY,
          fingerprint: FP_NORA,
          person: "Nora Lind",
          github: ["nora-lind"],
        },
      ],
    };

    const onlyRemoved = {
      supported: true,
      keys: [
        {
          fingerprint: REMOVED_KEY.fingerprint,
          keyId: REMOVED_KEY.fingerprint.slice(-16),
          person: "Mara Vance",
          github: "mara-vance",
          publicKey: "PUB",
          createdAt: "2026-12-20T00:00:00.000Z",
          isDefault: true,
          projectIds: [],
        },
      ],
      defaultFingerprint: REMOVED_KEY.fingerprint,
      projectKeyOverrides: {},
    };
    expect(
      findMacSigningKeyForTarget({
        roster,
        desktopKeys: onlyRemoved,
        signature: makeSignature({ fingerprint: REMOVED_KEY.fingerprint }),
      }),
    ).toBeNull();
    expect(
      canMacKeyPersonSignTarget({
        roster,
        desktopKeys: onlyRemoved,
        signature: makeSignature({ fingerprint: REMOVED_KEY.fingerprint }),
      }),
    ).toBe(false);

    const noraDefaultWithMaraActive = {
      supported: true,
      keys: [
        {
          fingerprint: FP_NORA,
          keyId: FP_NORA.slice(-16),
          person: "Nora Lind",
          github: "nora-lind",
          publicKey: "PUB-N",
          createdAt: "2026-12-20T00:00:00.000Z",
          isDefault: true,
          projectIds: [],
        },
        {
          fingerprint: FP_MARA_NEW,
          keyId: FP_MARA_NEW.slice(-16),
          person: "Mara Vance",
          github: "mara-work",
          publicKey: "PUB-M2",
          createdAt: "2026-12-21T00:00:00.000Z",
          isDefault: false,
          projectIds: [],
        },
      ],
      defaultFingerprint: FP_NORA,
      projectKeyOverrides: {},
    };
    const chosen = findMacSigningKeyForTarget({
      roster,
      desktopKeys: noraDefaultWithMaraActive,
      signature: makeSignature({ fingerprint: REMOVED_KEY.fingerprint }),
    });
    expect(chosen?.fingerprint).toBe(FP_MARA_NEW);
  });

  it("Astra #7: unknown server verdict with bad or valid Mac verdict never claims server verified", () => {
    const unknownSig = makeSignature({ verdict: { is: "unknown_key" } });
    const badMac = resolveMessageStandingDisplay({
      message: { createdBy: "user", signature: unknownSig },
      roster: ROSTER,
      localCheck: {
        checkedAt: "2026-12-26T00:00:00.000Z",
        fingerprint: FP_MARA,
        verdict: { is: "bad", why: "mismatch" },
      },
    });
    expect(badMac.macComparison).toBe("server_unknown_mac_bad");
    expect(badMac.effectiveStanding).toBe("bad_signature");

    const validMac = resolveMessageStandingDisplay({
      message: { createdBy: "user", signature: unknownSig },
      roster: ROSTER,
      localCheck: {
        checkedAt: "2026-12-26T00:00:00.000Z",
        fingerprint: FP_MARA,
        verdict: { is: "valid" },
        signerName: "Mara Vance",
      },
    });
    expect(validMac.macComparison).toBe("server_unknown_mac_valid");
    expect(validMac.effectiveStanding).toBe("unsigned");
  });

  it("Astra #9: canBackSignMessage mirrors BackSigning eligibility and excludes T3-composed text", () => {
    const base = {
      id: MSG_ID,
      role: "user" as const,
      streaming: false,
      createdBy: "user" as const,
      creationSource: "web" as const,
      text: "Hello world",
    };
    expect(canBackSignMessage(base)).toBe(true);
    expect(
      canBackSignMessage({
        ...base,
        context: {
          quickAction: { id: "go", label: "Go" },
        },
      }),
    ).toBe(false);
    expect(
      canBackSignMessage({
        ...base,
        context: { typedLength: 5 },
      }),
    ).toBe(false);
    expect(
      canBackSignMessage({
        ...base,
        creationSource: "server",
      }),
    ).toBe(false);
    expect(
      canBackSignMessage({
        ...base,
        id: MessageId.make("async-answer:123"),
      }),
    ).toBe(false);
    expect(
      canBackSignMessage({
        ...base,
        id: MessageId.make("approval:123"),
      }),
    ).toBe(false);
    expect(
      canBackSignMessage({
        ...base,
        id: MessageId.make("approval-feedback:123"),
      }),
    ).toBe(false);
    expect(
      canBackSignMessage({
        ...base,
        id: MessageId.make("mail-reply:123"),
      }),
    ).toBe(false);
  });

  it("C7/M6/Astra #12: diffQuotedWords marks removals, reorderings, repeats, and empty carried text", () => {
    const removal = diffQuotedWords("do not deploy", "do deploy");
    expect(removal.some((part) => part.kind === "removed" && part.text.includes("not"))).toBe(true);

    const reorder = diffQuotedWords("pay Ann not Bob", "pay Bob not Ann");
    expect(reorder.some((part) => part.kind === "removed")).toBe(true);
    expect(reorder.some((part) => part.kind === "added")).toBe(true);

    const emptied = diffQuotedWords("Keep originals", "");
    expect(emptied).toEqual([{ kind: "removed", text: "Keep originals" }]);
  });

  it("Astra #19 & C10: inspectQuoteAnswers separates uncovered answers from checked hashes and picks the warning answer", () => {
    const res = inspectQuoteAnswers([
      { messageId: MessageId.make("a1"), text: "First question", covered: true, hashMatches: true },
      {
        messageId: MessageId.make("a2"),
        text: "Second mismatched question",
        covered: true,
        hashMatches: false,
      },
    ]);
    expect(res.hasMismatch).toBe(true);
    expect(res.hasUncovered).toBe(false);
    expect(res.primaryAnswer?.messageId).toBe(MessageId.make("a2"));

    const uncovered = inspectQuoteAnswers([
      { messageId: MessageId.make("a3"), text: "Uncovered reply", covered: false },
    ]);
    expect(uncovered.hasUncovered).toBe(true);
    expect(uncovered.hasUncheckedHash).toBe(false);

    const unavailableHash = inspectQuoteAnswers([
      { messageId: MessageId.make("a4"), text: "[Unavailable]", covered: true },
    ]);
    expect(unavailableHash.hasUncovered).toBe(false);
    expect(unavailableHash.hasUncheckedHash).toBe(true);
  });

  it("Visual H1/M3/Low2 & H2/Astra #5/#6: empty roster hides person quote mark, short fp formats 16 chars, quote display applies local check and live override", () => {
    const quote = {
      found: "original" as const,
      source: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
      text: "Ship it",
      author: { createdBy: "user" as const },
      sentAt: "2026-12-25T10:00:00.000Z",
      signer: { person: "Mara Vance", github: ["mara-vance"], role: "person" as const },
      signature: makeSignature(),
      laterFromSigner: { signed: 0, unsigned: 0 },
    };
    expect(quoteCardStanding(quote, { keys: [] })).toBe("unsigned");
    expect(quoteCardStanding(quote, null)).toBe("unsigned");
    expect(resolveQuoteProofDisplay(quote, { keys: [] }).display).toMatchObject({
      visible: false,
      effectiveStanding: "unsigned",
      rosterKey: null,
    });
    expect(resolveQuoteProofDisplay(quote, null).display).toMatchObject({
      visible: false,
      effectiveStanding: "unsigned",
      rosterKey: null,
    });
    expect(formatShortFingerprint(FP_MARA)).toBe("9900 AABB CCDD 1122");
    expect(
      isOwnDesktopKey(
        {
          keys: [
            {
              fingerprint: FP_MARA,
              keyId: FP_MARA.slice(-16),
              person: "Mara Vance",
              github: "maravance",
              publicKey: "PUB",
              createdAt: "2026-12-20T00:00:00.000Z",
              isDefault: true,
              projectIds: [],
            },
          ],
        },
        FP_MARA,
      ),
    ).toBe(true);
    expect(mSource(signatureProblemMessage("mismatch"))).toBe(
      "The words or the signature changed after signing",
    );

    const liveOverride: OverrideRecord = {
      target: quote.source,
      by: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MessageId.make("m-retract") },
      how: "withdrawn",
      at: "2026-12-26T00:00:00.000Z",
      text: "Superseded",
      statement: { ...makeSignature().statement, kind: "retract" },
      armored: "ARMOR",
    };
    const resolved = resolveQuoteProofDisplay(quote, ROSTER, {
      localCheck: {
        checkedAt: "2026-12-26T00:00:00.000Z",
        fingerprint: FP_MARA,
        verdict: { is: "bad", why: "mismatch" },
      },
      liveOverride,
    });
    expect(resolved.display.effectiveStanding).toBe("bad_signature");
    expect(resolved.display.macComparison).toBe("mac_disagrees_bad");
    expect(resolved.display.override?.how).toBe("withdrawn");
  });
});
