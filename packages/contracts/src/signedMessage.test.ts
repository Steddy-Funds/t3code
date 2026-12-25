import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  CLIENT_GUARDED_RPC_SCOPES,
  CommandId,
  ComposerContextClipboardFragment,
  DEFAULT_SERVER_SETTINGS,
  DesktopSignMessageInput,
  EnvironmentId,
  ExecutionEnvironmentCapabilities,
  IdentityAppendRosterEntryInput,
  IdentitySyncRosterInput,
  MessageId,
  MessageSignature,
  OrchestrationV2Command,
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
  OrchestrationV2ThreadLaunchInput,
  OrchestrationV2TurnItemJson,
  OrchestratorMcpCreateThreadRequest,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadSendInput,
  OverrideRecord,
  PeerAttestedQuote,
  ProjectId,
  RosterEntry,
  ServerSettings,
  SIGNATURE_PROBLEMS,
  SIGNED_STATEMENT_KINDS,
  SignedFileRef,
  SignedStatement,
  ThreadId,
  WS_METHODS,
  messageStanding,
  requiredScopesForServerSettingsPatch,
} from "./index.ts";

const SHA_A = "a".repeat(64);
const ENV_1 = EnvironmentId.make("env-1");
const THREAD_1 = ThreadId.make("thread-1");
const MSG_1 = MessageId.make("msg-1");

const OlderFragmentSchema = Schema.Struct({
  version: Schema.Literal(1),
  source: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: Schema.optional(ThreadId),
    messageId: Schema.optional(MessageId),
  }),
  records: Schema.Array(Schema.Unknown),
});

const decodeStatement = Schema.decodeUnknownSync(SignedStatement);
const decodeRosterEntry = Schema.decodeUnknownSync(RosterEntry);
const decodeFileRef = Schema.decodeUnknownSync(SignedFileRef);
const decodeOverrideRecord = Schema.decodeUnknownSync(OverrideRecord);
const decodePeerAttestedQuote = Schema.decodeUnknownSync(PeerAttestedQuote);
const decodeAppendRosterEntry = Schema.decodeUnknownSync(IdentityAppendRosterEntryInput);
const decodeSyncRoster = Schema.decodeUnknownSync(IdentitySyncRosterInput);
const decodeMessageSignature = Schema.decodeUnknownSync(MessageSignature);
const decodeConversationMessage = Schema.decodeUnknownSync(OrchestrationV2ConversationMessageJson);
const decodeTurnItem = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);
const decodeLaunchInput = Schema.decodeUnknownSync(OrchestrationV2ThreadLaunchInput);
const decodeCapabilities = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeThreadSend = Schema.decodeUnknownSync(OrchestratorMcpThreadSendInput);
const decodeDelegateTask = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeThreadRead = Schema.decodeUnknownSync(OrchestratorMcpThreadReadInput);
const decodeFragment = Schema.decodeUnknownSync(ComposerContextClipboardFragment);
const decodeOlderFragment = Schema.decodeUnknownSync(OlderFragmentSchema);
const decodeDesktopSignInput = Schema.decodeUnknownSync(DesktopSignMessageInput);

const sampleStatement = {
  version: 1 as const,
  signers: ["github:octocat"],
  to: { environmentId: ENV_1, threadId: THREAD_1 },
  id: MSG_1,
  date: "2026-12-25T19:32:15.747Z",
  kind: "message" as const,
  files: [],
};

const sampleSignature = {
  statement: sampleStatement,
  armored: "-----BEGIN PGP SIGNATURE-----\n\nAAAA\n=AAAA\n-----END PGP SIGNATURE-----",
  fingerprint: "0123456789ABCDEF0123456789ABCDEF01234567",
  checkedAt: "2026-12-25T19:32:16.000Z",
  verdict: { is: "valid" as const },
};

describe("signedMessage & identity contracts (A1, A2)", () => {
  it("accepts all eight SignedStatement kinds including mail-reply", () => {
    expect(SIGNED_STATEMENT_KINDS).toEqual([
      "message",
      "edit",
      "answer",
      "approval",
      "schedule",
      "mail-reply",
      "confirm",
      "retract",
    ]);
    for (const kind of SIGNED_STATEMENT_KINDS) {
      const parsed = decodeStatement({ ...sampleStatement, kind });
      expect(parsed.kind).toBe(kind);
    }
  });

  it("accepts person, agent and swarm roles and explicit pinned vs signed RosterEntry variants", () => {
    const pub = "-----BEGIN PGP PUBLIC KEY BLOCK-----\n...\n-----END PGP PUBLIC KEY BLOCK-----";
    const createdAt = "2026-12-25T19:00:00.000Z";
    for (const role of ["person", "agent", "swarm"] as const) {
      const pinned = decodeRosterEntry({
        kind: "key-add",
        pinned: true,
        person: "Test User",
        github: ["octocat"],
        role,
        publicKey: pub,
        createdAt,
        signedBy: null,
        armored: null,
      });
      expect(pinned.role).toBe(role);
      expect(pinned.pinned).toBe(true);

      const signed = decodeRosterEntry({
        kind: "key-remove",
        person: "Test User",
        github: ["octocat"],
        role,
        publicKey: pub,
        createdAt,
        signedBy: "0123456789ABCDEF0123456789ABCDEF01234567",
        armored: "-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----",
      });
      expect(signed.role).toBe(role);
      expect(signed.kind).toBe("key-remove");
    }

    expect(() =>
      decodeRosterEntry({
        kind: "key-remove",
        pinned: true,
        person: "Test User",
        github: ["octocat"],
        role: "person",
        publicKey: pub,
        createdAt,
        signedBy: null,
        armored: null,
      }),
    ).toThrow();
    expect(() =>
      decodeRosterEntry({
        kind: "key-add",
        person: "Test User",
        github: ["octocat"],
        role: "person",
        publicKey: pub,
        createdAt,
        signedBy: "",
        armored: "",
      }),
    ).toThrow();
    expect(() =>
      decodeRosterEntry({
        kind: "key-add",
        pinned: true,
        person: "Test User",
        github: ["octocat"],
        role: "person",
        publicKey: pub,
        signedBy: null,
        armored: null,
      }),
    ).toThrow();
  });

  it("preserves leading and trailing spaces in SignedFileRef.name and carries signed text on OverrideRecord", () => {
    const fileRef = decodeFileRef({
      sha256: SHA_A,
      name: " leading and trailing .txt ",
    });
    expect(fileRef.name).toBe(" leading and trailing .txt ");
    expect(() => decodeFileRef({ sha256: SHA_A, name: "   " })).toThrow();

    const override = decodeOverrideRecord({
      target: { environmentId: ENV_1, threadId: THREAD_1, messageId: MSG_1 },
      by: { environmentId: ENV_1, threadId: THREAD_1, messageId: MessageId.make("msg-2") },
      how: "withdrawn",
      at: "2026-12-25T20:00:00.000Z",
      text: "changed my mind",
      statement: { ...sampleStatement, kind: "retract" },
      armored: sampleSignature.armored,
    });
    expect(override.text).toBe("changed my mind");
  });

  it("carries typed signedOnly rejection on dispatch and launch errors and keeps PeerAttestedQuote out of MCP schemas", () => {
    const dispatchErr = new OrchestrationV2DispatchCommandError({
      commandId: CommandId.make("cmd-1"),
      commandType: "message.dispatch",
      message: "Signed messages only.",
      signedOnly: { reason: "bad_signature", problem: "mismatch" },
    });
    expect(dispatchErr.signedOnly).toEqual({ reason: "bad_signature", problem: "mismatch" });

    const launchErr = new OrchestrationV2ThreadLaunchError({
      commandId: CommandId.make("cmd-2"),
      projectId: ProjectId.make("proj-1"),
      message: "Signed messages only.",
      signedOnly: { reason: "unsigned" },
    });
    expect(launchErr.signedOnly).toEqual({ reason: "unsigned" });

    const peerQuote = decodePeerAttestedQuote({
      source: { environmentId: ENV_1, threadId: THREAD_1, messageId: MSG_1 },
      text: "unsigned original",
      author: { createdBy: "user" },
      sentAt: "2026-12-25T19:00:00.000Z",
    });
    expect("attestedBy" in peerQuote).toBe(false);

    for (const mcpSchema of [
      OrchestratorMcpThreadSendInput,
      OrchestratorMcpDelegateTaskInput,
      OrchestratorMcpCreateThreadRequest,
    ]) {
      const json = JSON.stringify(Schema.toJsonSchemaDocument(mcpSchema));
      expect(json).not.toContain("attestedBy");
      expect(json).not.toContain("PeerAttestedQuote");
    }
  });

  it("computes messageStanding and never grants person standing to agent or swarm keys", () => {
    const validSig = decodeMessageSignature(sampleSignature);
    const badSig = decodeMessageSignature({
      ...sampleSignature,
      verdict: { is: "bad", why: SIGNATURE_PROBLEMS[1] },
    });
    const unknownSig = decodeMessageSignature({
      ...sampleSignature,
      verdict: { is: "unknown_key" },
    });

    expect(
      messageStanding(
        { createdBy: "user", signature: validSig },
        { keys: [{ fingerprint: validSig.fingerprint, role: "person" }] },
      ),
    ).toBe("person");
    expect(
      messageStanding(
        { createdBy: "user", signature: validSig },
        { keys: [{ fingerprint: validSig.fingerprint, role: "agent" }] },
      ),
    ).toBe("agent");
    expect(
      messageStanding(
        { createdBy: "user", signature: validSig },
        { keys: [{ fingerprint: validSig.fingerprint, role: "swarm" }] },
      ),
    ).toBe("agent");
    expect(
      messageStanding(
        { createdBy: "user", signature: unknownSig },
        { keys: [{ fingerprint: validSig.fingerprint, role: "person" }] },
      ),
    ).toBe("unsigned");
    expect(
      messageStanding(
        { createdBy: "user", signature: badSig },
        { keys: [{ fingerprint: validSig.fingerprint, role: "person" }] },
      ),
    ).toBe("bad_signature");
    expect(messageStanding({ createdBy: "agent" }, { keys: [] })).toBe("agent");
    expect(messageStanding({ createdBy: "user" }, { keys: [] })).toBe("unsigned");
  });

  it("decodes legacy stored messages, turn items, commands, settings and capabilities without new fields", () => {
    const legacyMessage = decodeConversationMessage({
      createdBy: "user",
      creationSource: "web",
      id: "msg-legacy",
      threadId: "thread-legacy",
      runId: null,
      nodeId: null,
      role: "user",
      text: "hello",
      attachments: [],
      streaming: false,
      createdAt: "2026-12-25T19:00:00.000Z",
      updatedAt: "2026-12-25T19:00:00.000Z",
    });
    expect(legacyMessage.signature).toBeUndefined();
    expect(legacyMessage.clientSurface).toBeUndefined();

    const legacyTurnItem = decodeTurnItem({
      createdBy: "user",
      creationSource: "web",
      id: "item-legacy",
      threadId: "thread-legacy",
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      type: "user_message",
      messageId: "msg-legacy",
      inputIntent: "turn_start",
      text: "hello",
      attachments: [],
      startedAt: null,
      completedAt: null,
      createdAt: "2026-12-25T19:00:00.000Z",
      updatedAt: "2026-12-25T19:00:00.000Z",
    });
    expect(legacyTurnItem.type).toBe("user_message");
    if (legacyTurnItem.type === "user_message") {
      expect(legacyTurnItem.signature).toBeUndefined();
      expect(legacyTurnItem.clientSurface).toBeUndefined();
    }

    const legacyDispatch = decodeCommand({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: "cmd-1",
      threadId: "thread-1",
      messageId: "msg-1",
      text: "hello",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    expect(legacyDispatch.type).toBe("message.dispatch");

    const legacyLaunch = decodeLaunchInput({
      commandId: "cmd-2",
      projectId: "proj-1",
      title: "Legacy launch",
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { text: "hi", attachments: [] },
    });
    expect(legacyLaunch.initialMessage?.signature).toBeUndefined();

    const legacyCaps = decodeCapabilities({});
    expect(legacyCaps.signedMessages).toBeUndefined();

    const legacySettings = decodeServerSettings({});
    expect(legacySettings.signedMessagesOnly).toBe(false);
    expect(DEFAULT_SERVER_SETTINGS.signedMessagesOnly).toBe(false);
  });

  it("decodes MCP quotes & signed options and clipboard fragment quote while staying backward compatible", () => {
    const send = decodeThreadSend({
      threadId: "thread-1",
      message: "please review",
      quotes: [{ messageId: "msg-1", focus: "put the composer on the side" }],
    });
    expect(send.quotes).toHaveLength(1);

    const delegate = decodeDelegateTask({
      task: "implement this",
      quotes: [{ carried: "<sig>..." }],
    });
    expect(delegate.quotes).toHaveLength(1);

    const read = decodeThreadRead({
      threadId: "thread-1",
      signed: "gpg",
    });
    expect(read.signed).toBe("gpg");

    const fragment = decodeFragment({
      version: 1,
      source: { environmentId: "env-1", threadId: "thread-1", messageId: "msg-1" },
      records: [],
      quote: { messageId: "msg-1", threadId: "thread-1", environmentId: "env-1", carried: "<sig>" },
    });
    expect(fragment.quote).toBeDefined();

    const legacyDecoded = decodeOlderFragment(JSON.parse(JSON.stringify(fragment)));
    expect(legacyDecoded).toEqual({
      version: 1,
      source: { environmentId: "env-1", threadId: "thread-1", messageId: "msg-1" },
      records: [],
    });
    expect("quote" in legacyDecoded).toBe(false);
  });

  it("guards pinning with access:write, signedMessagesOnly with settings:write, and requires structured sign input", () => {
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.identityPinFirst]).toBe(AuthAccessWriteScope);
    expect(requiredScopesForServerSettingsPatch({ signedMessagesOnly: true })).toEqual([
      AuthSettingsWriteScope,
    ]);

    const signInput = decodeDesktopSignInput({
      statement: { ...sampleStatement, contextSha256: SHA_A },
      text: "structured only",
    });
    expect(signInput.statement.version).toBe(1);
    expect(() => decodeDesktopSignInput({ rawBytes: "deadbeef" })).toThrow();

    const pinnedEntry = {
      kind: "key-add",
      pinned: true,
      person: "Alice",
      github: ["alice"],
      role: "person",
      publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\n...\n-----END PGP PUBLIC KEY BLOCK-----",
      createdAt: "2026-12-25T19:00:00.000Z",
      signedBy: null,
      armored: null,
    };
    expect(() => decodeAppendRosterEntry({ entry: pinnedEntry })).toThrow();
    expect(() => decodeSyncRoster({ entries: [pinnedEntry] })).toThrow();
  });
});
