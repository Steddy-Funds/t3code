import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  Signer,
  ThreadId,
  TurnItemId,
  type ChatAttachment,
  type IdentityRosterSnapshot,
  type MessageSignature,
  type OrchestrationV2ConversationMessage,
  type RosterKey,
  type SignedMessageSubmission,
  type SignedStatement,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { armorSignature, buildSignedText, sha256Hex } from "@t3tools/shared/signedText";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { attachmentRelativePath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BackSigning from "./BackSigning.ts";
import * as IdentityRoster from "./IdentityRoster.ts";
import * as SignatureCheck from "./SignatureCheck.ts";

const LOCAL_ENV = EnvironmentId.make("env:local-backsign");
const PROJECT_A = ProjectId.make("project:a");
const PROJECT_B = ProjectId.make("project:b");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const DRIVER = ProviderDriverKind.make("codex");
const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "gpt-5.4" };

const AKIVA_FP = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const AGENT_FP = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const REMOVED_FP = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const UNKNOWN_FP = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";

function makeRosterKey(input: {
  readonly fingerprint: string;
  readonly person: string;
  readonly github: ReadonlyArray<string>;
  readonly role: "person" | "agent" | "swarm";
  readonly removedAt?: IsoDateTime;
}): RosterKey {
  return {
    fingerprint: input.fingerprint,
    person: input.person,
    github: [...input.github],
    role: input.role,
    publicKey: `-----BEGIN PGP PUBLIC KEY BLOCK-----\n${input.fingerprint}\n-----END PGP PUBLIC KEY BLOCK-----`,
    pinnedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    ...(input.removedAt === undefined ? {} : { removedAt: input.removedAt }),
    manuallyPinned: true,
  };
}

function makeFakeArmored(fingerprint: string, statement: SignedStatement, text: string): string {
  const digest = sha256Hex(buildSignedText(statement, text));
  const payload = Buffer.from(`v1:${fingerprint}:${digest}`, "utf8").toString("base64");
  return armorSignature(payload);
}

function parseFakeArmored(
  armored: string,
): { readonly fingerprint: string; readonly digest: string } | null {
  try {
    const lines = armored
      .replace(/\r\n/g, "\n")
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("-----") && !line.startsWith("="));
    const decoded = Buffer.from(lines.join(""), "base64").toString("utf8");
    const match = /^v1:([0-9A-F]{40}):([0-9a-f]{64})$/i.exec(decoded);
    if (match === null) return null;
    return { fingerprint: match[1]!.toUpperCase(), digest: match[2]! };
  } catch {
    return null;
  }
}

const DEFAULT_KEYS: ReadonlyArray<RosterKey> = [
  makeRosterKey({
    fingerprint: AKIVA_FP,
    person: "Akiva",
    github: ["akiva-work"],
    role: "person",
  }),
  makeRosterKey({
    fingerprint: AGENT_FP,
    person: "Bot",
    github: ["bot"],
    role: "agent",
  }),
  makeRosterKey({
    fingerprint: REMOVED_FP,
    person: "Akiva",
    github: ["akiva-old"],
    role: "person",
    removedAt: IsoDateTime.make("2026-12-20T00:00:00.000Z"),
  }),
];

function makeHarness() {
  return Effect.gen(function* () {
    const rosterRef = yield* SubscriptionRef.make<IdentityRosterSnapshot>({
      keys: [...DEFAULT_KEYS],
      log: [],
      hasRecoveryBreak: false,
      updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    });

    const rosterLayer = Layer.succeed(
      IdentityRoster.IdentityRoster,
      IdentityRoster.IdentityRoster.of({
        current: SubscriptionRef.get(rosterRef),
        changes: SubscriptionRef.changes(rosterRef),
        pinFirst: () => SubscriptionRef.get(rosterRef),
        append: () => SubscriptionRef.get(rosterRef),
        sync: () =>
          SubscriptionRef.get(rosterRef).pipe(
            Effect.map((roster) => ({ added: 0, rejected: 0, roster })),
          ),
      }),
    );

    const signatureCheckLayer = Layer.succeed(
      SignatureCheck.SignatureCheck,
      SignatureCheck.SignatureCheck.of({
        check: (submission: SignedMessageSubmission, text: string) =>
          Effect.gen(function* () {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            const parsed = parseFakeArmored(submission.armored);
            if (parsed === null) {
              return {
                statement: submission.statement,
                armored: submission.armored,
                fingerprint: "",
                checkedAt: nowIso,
                verdict: { is: "bad" as const, why: "unreadable" as const },
              };
            }
            const expectedDigest = sha256Hex(buildSignedText(submission.statement, text));
            const roster = yield* SubscriptionRef.get(rosterRef);
            const key = roster.keys.find(
              (candidate) => candidate.fingerprint.toUpperCase() === parsed.fingerprint,
            );
            if (key === undefined) {
              return {
                statement: submission.statement,
                armored: submission.armored,
                fingerprint: parsed.fingerprint,
                checkedAt: nowIso,
                verdict: { is: "unknown_key" as const },
              };
            }
            if (parsed.digest !== expectedDigest) {
              return {
                statement: submission.statement,
                armored: submission.armored,
                fingerprint: parsed.fingerprint,
                checkedAt: nowIso,
                verdict: { is: "bad" as const, why: "mismatch" as const },
              };
            }
            return {
              statement: submission.statement,
              armored: submission.armored,
              fingerprint: parsed.fingerprint,
              checkedAt: nowIso,
              verdict: { is: "valid" as const },
            };
          }),
        recheckUnknown: () => Effect.succeed(0),
        recheckRemoved: () => Effect.succeed(0),
      }),
    );

    const adapter = {
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die("No provider process needed"),
    } as ProviderAdapter.ProviderAdapter["Service"];

    const layerDatabase = SqlitePersistence.layerMemory;
    const layerOrchestration = ProviderReplayHarness.layerWithRegistry(
      { name: "backsigning-test" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    );
    const layerProjection = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(layerDatabase),
    );
    const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "backsigning-test-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(LOCAL_ENV),
      getDescriptor: Effect.die("unused"),
    });

    const baseLayer = Layer.mergeAll(
      layerDatabase,
      layerProjection,
      layerOrchestration,
      layerConfig,
      layerEnv,
      NodeServices.layer,
      rosterLayer,
      signatureCheckLayer,
    );
    const fullLayer = BackSigning.layer.pipe(Layer.provideMerge(baseLayer));
    return { fullLayer };
  });
}

const seedThread = (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly deleted?: boolean;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`cmd:create:${input.id}`),
      threadId: input.id,
      projectId: input.projectId,
      title: input.title,
      modelSelection: MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    if (input.deleted) {
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`cmd:delete:${input.id}`),
        threadId: input.id,
      });
    }
  });

const seedMessageWithTurnItem = (message: OrchestrationV2ConversationMessage) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      commandId: CommandId.make(`cmd:seed-msg:${message.id}`),
      events: [
        {
          id: EventId.make(`evt:seed-msg:${message.id}`),
          type: "message.updated",
          threadId: message.threadId,
          occurredAt: message.createdAt,
          payload: message,
        },
        ...(message.role === "user"
          ? [
              {
                id: EventId.make(`evt:seed-item:${message.id}`),
                type: "turn-item.updated" as const,
                threadId: message.threadId,
                occurredAt: message.createdAt,
                payload: {
                  id: TurnItemId.make(`item:${message.id}`),
                  threadId: message.threadId,
                  runId: null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  parentItemId: null,
                  nativeItemRef: null,
                  ordinal: 1,
                  type: "user_message" as const,
                  status: "completed" as const,
                  title: null,
                  startedAt: message.createdAt,
                  completedAt: message.createdAt,
                  messageId: message.id,
                  text: message.text,
                  attachments: message.attachments,
                  ...(message.context === undefined ? {} : { context: message.context }),
                  ...(message.signature === undefined ? {} : { signature: message.signature }),
                  createdBy: message.createdBy,
                  creationSource: message.creationSource,
                  inputIntent: "turn_start" as const,
                  updatedAt: message.updatedAt,
                },
              },
            ]
          : []),
      ],
    });
  });

function utc(iso: string) {
  return Option.getOrThrow(DateTime.make(iso));
}

describe("BackSigning (Piece 6: A6, A7)", () => {
  it.effect(
    "A6: confirmPayload hashes stored files/chips, confirm attaches via real message.signature.attach without changing time/order/unread, and refuses tampering or ineligible messages",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const backSigning = yield* BackSigning.BackSigning;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const thread1 = ThreadId.make("thread:confirm-1");
          const thread2 = ThreadId.make("thread:confirm-2");
          yield* seedThread({ id: thread1, projectId: PROJECT_A, title: "Confirm One" });
          yield* seedThread({ id: thread2, projectId: PROJECT_A, title: "Confirm Two" });

          const attachment: ChatAttachment = {
            type: "file",
            id: "thread-confirm-1-11111111-1111-4111-8111-111111111111-txt",
            name: "spec.txt",
            mimeType: "text/plain",
            sizeBytes: 12,
          };
          const relPath = attachmentRelativePath(attachment)!;
          yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
          const fileBytes = new TextEncoder().encode("hello bytes!");
          yield* fs.writeFile(path.join(config.attachmentsDir, relPath), fileBytes);

          const sentAtIso = IsoDateTime.make("2026-12-24T12:34:56.789Z");
          const msgId = MessageId.make("msg:to-confirm");
          yield* seedMessageWithTurnItem({
            id: msgId,
            threadId: thread1,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Please ship the release",
            attachments: [attachment],
            context: {
              version: 1,
              records: [
                {
                  version: 1,
                  contextId: ComposerContextId.make("file-ctx-1"),
                  label: "spec.txt",
                  kind: "file",
                  attachmentId: attachment.id,
                  name: attachment.name,
                  mimeType: attachment.mimeType,
                  sizeBytes: attachment.sizeBytes,
                },
                {
                  version: 1,
                  contextId: ComposerContextId.make("mention-ctx-1"),
                  label: "README.md",
                  kind: "mention",
                  path: "README.md",
                },
              ],
            },
            streaming: false,
            createdAt: utc(sentAtIso),
            updatedAt: utc(sentAtIso),
          });

          const guestMsgId = MessageId.make("msg:guest");
          yield* seedMessageWithTurnItem({
            id: guestMsgId,
            threadId: thread1,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Guest message",
            attachments: [],
            context: {
              version: 1,
              guest: {
                guestMessageId: GuestMessageId.make("guest-msg-1"),
                name: "Guest",
                text: "Guest message",
              },
              records: [],
            },
            streaming: false,
            createdAt: utc("2026-12-24T12:35:00.000Z"),
            updatedAt: utc("2026-12-24T12:35:00.000Z"),
          });

          const agentEditedMsgId = MessageId.make("msg:agent-edited");
          yield* seedMessageWithTurnItem({
            id: agentEditedMsgId,
            threadId: thread1,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Edited by agent",
            attachments: [],
            context: { version: 1, typedLength: 0, records: [] },
            streaming: false,
            createdAt: utc("2026-12-24T12:36:00.000Z"),
            updatedAt: utc("2026-12-24T12:36:00.000Z"),
          });

          const payload = yield* backSigning.confirmPayload({
            threadId: thread1,
            messageId: msgId,
          });
          expect(payload.environmentId).toBe(LOCAL_ENV);
          expect(payload.text).toBe("Please ship the release");
          expect(payload.sentAt).toBe(sentAtIso);
          expect(payload.files).toEqual([{ sha256: sha256Hex(fileBytes), name: "spec.txt" }]);
          expect(payload.contextSha256).toBeDefined();

          const validStatement: SignedStatement = {
            version: 1,
            signers: [Signer.make("github:akiva-work")],
            to: { environmentId: LOCAL_ENV, threadId: thread1 },
            id: msgId,
            date: IsoDateTime.make("2026-12-25T15:00:00.000Z"),
            kind: "confirm",
            sent: payload.sentAt,
            files: payload.files,
            ...(payload.contextSha256 === undefined
              ? {}
              : { contextSha256: payload.contextSha256 }),
          };

          const tamperedTextErr = yield* Effect.flip(
            backSigning.confirm({
              statement: validStatement,
              armored: makeFakeArmored(AKIVA_FP, validStatement, "Tampered release text"),
              text: "Tampered release text",
            }),
          );
          expect(tamperedTextErr.code).toBe("verification_failed");

          const wrongTimeStmt: SignedStatement = {
            ...validStatement,
            sent: IsoDateTime.make("2026-12-24T12:34:57.000Z"),
          };
          const wrongTimeErr = yield* Effect.flip(
            backSigning.confirm({
              statement: wrongTimeStmt,
              armored: makeFakeArmored(AKIVA_FP, wrongTimeStmt, payload.text),
              text: payload.text,
            }),
          );
          expect(wrongTimeErr.code).toBe("verification_failed");

          const wrongThreadStmt: SignedStatement = {
            ...validStatement,
            to: { environmentId: LOCAL_ENV, threadId: thread2 },
          };
          const wrongThreadErr = yield* Effect.flip(
            backSigning.confirm({
              statement: wrongThreadStmt,
              armored: makeFakeArmored(AKIVA_FP, wrongThreadStmt, payload.text),
              text: payload.text,
            }),
          );
          expect(wrongThreadErr.code).toBe("not_found");

          const wrongFileStmt: SignedStatement = {
            ...validStatement,
            files: [{ sha256: sha256Hex("other bytes"), name: "spec.txt" }],
          };
          const wrongFileErr = yield* Effect.flip(
            backSigning.confirm({
              statement: wrongFileStmt,
              armored: makeFakeArmored(AKIVA_FP, wrongFileStmt, payload.text),
              text: payload.text,
            }),
          );
          expect(wrongFileErr.code).toBe("verification_failed");

          const wrongContextStmt: SignedStatement = {
            ...validStatement,
            contextSha256: sha256Hex("wrong-chips"),
          };
          const wrongContextErr = yield* Effect.flip(
            backSigning.confirm({
              statement: wrongContextStmt,
              armored: makeFakeArmored(AKIVA_FP, wrongContextStmt, payload.text),
              text: payload.text,
            }),
          );
          expect(wrongContextErr.code).toBe("verification_failed");

          const guestConfirmStmt: SignedStatement = {
            version: 1,
            signers: [Signer.make("github:akiva-work")],
            to: { environmentId: LOCAL_ENV, threadId: thread1 },
            id: guestMsgId,
            date: IsoDateTime.make("2026-12-25T15:00:00.000Z"),
            kind: "confirm",
            sent: IsoDateTime.make("2026-12-24T12:35:00.000Z"),
            files: [],
          };
          const guestErr = yield* Effect.flip(
            backSigning.confirm({
              statement: guestConfirmStmt,
              armored: makeFakeArmored(AKIVA_FP, guestConfirmStmt, "Guest message"),
              text: "Guest message",
            }),
          );
          expect(guestErr.code).toBe("permission_denied");

          const agentEditedStmt: SignedStatement = {
            ...guestConfirmStmt,
            id: agentEditedMsgId,
            sent: IsoDateTime.make("2026-12-24T12:36:00.000Z"),
          };
          const agentEditedErr = yield* Effect.flip(
            backSigning.confirm({
              statement: agentEditedStmt,
              armored: makeFakeArmored(AKIVA_FP, agentEditedStmt, "Edited by agent"),
              text: "Edited by agent",
            }),
          );
          expect(agentEditedErr.code).toBe("permission_denied");

          const agentKeyErr = yield* Effect.flip(
            backSigning.confirm({
              statement: validStatement,
              armored: makeFakeArmored(AGENT_FP, validStatement, payload.text),
              text: payload.text,
            }),
          );
          expect(agentKeyErr.code).toBe("permission_denied");

          const removedKeyErr = yield* Effect.flip(
            backSigning.confirm({
              statement: validStatement,
              armored: makeFakeArmored(REMOVED_FP, validStatement, payload.text),
              text: payload.text,
            }),
          );
          expect(removedKeyErr.code).toBe("verification_failed");

          const unknownKeyErr = yield* Effect.flip(
            backSigning.confirm({
              statement: validStatement,
              armored: makeFakeArmored(UNKNOWN_FP, validStatement, payload.text),
              text: payload.text,
            }),
          );
          expect(unknownKeyErr.code).toBe("verification_failed");

          const shellBefore = yield* projections.getThreadShell(thread1);
          const beforeRecords = yield* projections.getThreadRecords(thread1, [
            "messages",
            "turnItems",
          ]);
          const msgBefore = beforeRecords.messages.find((m) => m.id === msgId)!;

          const confirmed = yield* backSigning.confirm({
            statement: validStatement,
            armored: makeFakeArmored(AKIVA_FP, validStatement, payload.text),
            text: payload.text,
          });
          expect(confirmed.signature.verdict).toEqual({ is: "valid" });
          expect(confirmed.signature.fingerprint).toBe(AKIVA_FP);

          const shellAfter = yield* projections.getThreadShell(thread1);
          const afterRecords = yield* projections.getThreadRecords(thread1, [
            "messages",
            "turnItems",
          ]);
          const msgAfter = afterRecords.messages.find((m) => m.id === msgId)!;
          const itemAfter = afterRecords.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === msgId,
          );

          expect(msgAfter.signature).toEqual(confirmed.signature);
          expect(itemAfter?.type === "user_message" ? itemAfter.signature : undefined).toEqual(
            confirmed.signature,
          );
          expect(msgAfter.createdAt).toEqual(msgBefore.createdAt);
          expect(msgAfter.updatedAt).toEqual(msgBefore.updatedAt);
          expect(shellAfter?.updatedAt).toEqual(shellBefore?.updatedAt);
          expect(shellAfter?.lastVisitedAt).toEqual(shellBefore?.lastVisitedAt);
          expect(afterRecords.messages.map((m) => m.id)).toEqual(
            beforeRecords.messages.map((m) => m.id),
          );

          const duplicateErr = yield* Effect.flip(
            backSigning.confirm({
              statement: validStatement,
              armored: makeFakeArmored(AKIVA_FP, validStatement, payload.text),
              text: payload.text,
            }),
          );
          expect(duplicateErr.code).toBe("invalid_input");
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "A7: unsigned pages newest-first via indexed query, strictly excludes guests/scheduled/agent-edited/T3-composed/signed/deleted, and exposes no count or bulk signing",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const backSigning = yield* BackSigning.BackSigning;

          const threadA = ThreadId.make("thread:unsigned-a");
          const threadB = ThreadId.make("thread:unsigned-b");
          const deletedThread = ThreadId.make("thread:unsigned-deleted");

          yield* seedThread({ id: threadA, projectId: PROJECT_A, title: "Alpha" });
          yield* seedThread({ id: threadB, projectId: PROJECT_B, title: "Beta" });
          yield* seedThread({
            id: deletedThread,
            projectId: PROJECT_A,
            title: "Deleted",
            deleted: true,
          });

          const eligible: ReadonlyArray<{
            readonly id: MessageId;
            readonly threadId: ThreadId;
            readonly at: string;
            readonly text: string;
            readonly source: "web" | "mobile";
          }> = [
            {
              id: MessageId.make("msg:u1"),
              threadId: threadA,
              at: "2026-12-25T10:01:00.000Z",
              text: "First",
              source: "web",
            },
            {
              id: MessageId.make("msg:u2"),
              threadId: threadB,
              at: "2026-12-25T10:02:00.000Z",
              text: "Second",
              source: "mobile",
            },
            {
              id: MessageId.make("msg:u3a"),
              threadId: threadA,
              at: "2026-12-25T10:03:00.000Z",
              text: "Third A",
              source: "web",
            },
            {
              id: MessageId.make("msg:u3b"),
              threadId: threadA,
              at: "2026-12-25T10:03:00.000Z",
              text: "Third B",
              source: "web",
            },
            {
              id: MessageId.make("msg:u4"),
              threadId: threadB,
              at: "2026-12-25T10:04:00.000Z",
              text: "Fourth",
              source: "web",
            },
          ];

          for (const item of eligible) {
            yield* seedMessageWithTurnItem({
              id: item.id,
              threadId: item.threadId,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: item.source,
              clientSurface: item.source,
              text: item.text,
              attachments: [],
              streaming: false,
              createdAt: utc(item.at),
              updatedAt: utc(item.at),
            });
          }

          const signedStmt: SignedStatement = {
            version: 1,
            signers: [Signer.make("github:akiva-work")],
            to: { environmentId: LOCAL_ENV, threadId: threadA },
            id: MessageId.make("msg:excluded-signed"),
            date: IsoDateTime.make("2026-12-25T10:05:00.000Z"),
            kind: "message",
            files: [],
          };
          const signedSig: MessageSignature = {
            statement: signedStmt,
            armored: makeFakeArmored(AKIVA_FP, signedStmt, "Already signed"),
            fingerprint: AKIVA_FP,
            checkedAt: IsoDateTime.make("2026-12-25T10:05:00.000Z"),
            verdict: { is: "valid" },
          };

          const excluded: ReadonlyArray<OrchestrationV2ConversationMessage> = [
            {
              id: MessageId.make("msg:excluded-signed"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: "Already signed",
              attachments: [],
              signature: signedSig,
              streaming: false,
              createdAt: utc("2026-12-25T10:05:00.000Z"),
              updatedAt: utc("2026-12-25T10:05:00.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-guest"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: "Guest ask",
              attachments: [],
              context: {
                version: 1,
                guest: {
                  guestMessageId: GuestMessageId.make("g-1"),
                  name: "Guest",
                  text: "Guest ask",
                },
                records: [],
              },
              streaming: false,
              createdAt: utc("2026-12-25T10:06:00.000Z"),
              updatedAt: utc("2026-12-25T10:06:00.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-scheduled"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              scheduledTaskId: ScheduledTaskId.make("sched-1"),
              text: "Nightly check",
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:07:00.000Z"),
              updatedAt: utc("2026-12-25T10:07:00.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-agent-edited"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: "Untyped text",
              attachments: [],
              context: { version: 1, typedLength: 0, records: [] },
              streaming: false,
              createdAt: utc("2026-12-25T10:08:00.000Z"),
              updatedAt: utc("2026-12-25T10:08:00.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-edited-by-agent"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: "Agent rewrote this prompt",
              attachments: [],
              context: { version: 1, editedByAgent: true, records: [] },
              streaming: false,
              createdAt: utc("2026-12-25T10:08:30.000Z"),
              updatedAt: utc("2026-12-25T10:08:30.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-t3-notification"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "agent",
              creationSource: "server",
              notification: {
                source: { kind: "system" },
                outcome: "updated",
                summary: "System notice",
              },
              text: "System notice",
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:09:00.000Z"),
              updatedAt: utc("2026-12-25T10:09:00.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-idle-compact"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              idleCompaction: "beforeCacheExpires",
              text: "/compact",
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:10:00.000Z"),
              updatedAt: utc("2026-12-25T10:10:00.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-workflow"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              workflowScript: true,
              text: "workflow()",
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:11:00.000Z"),
              updatedAt: utc("2026-12-25T10:11:00.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-bootstrap"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:12:00.000Z"),
              updatedAt: utc("2026-12-25T10:12:00.000Z"),
            },
            {
              id: MessageId.make("async-answer:excluded"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: "Auto answer",
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:13:00.000Z"),
              updatedAt: utc("2026-12-25T10:13:00.000Z"),
            },
            {
              id: MessageId.make("approval:excluded"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: "Approve",
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:13:30.000Z"),
              updatedAt: utc("2026-12-25T10:13:30.000Z"),
            },
            {
              id: MessageId.make("mail-reply:excluded"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: "Mail reply",
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:14:00.000Z"),
              updatedAt: utc("2026-12-25T10:14:00.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-deleted-thread"),
              threadId: deletedThread,
              runId: null,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: "Deleted thread message",
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:15:00.000Z"),
              updatedAt: utc("2026-12-25T10:15:00.000Z"),
            },
            {
              id: MessageId.make("msg:excluded-assistant"),
              threadId: threadA,
              runId: null,
              nodeId: null,
              role: "assistant",
              createdBy: "agent",
              creationSource: "provider",
              text: "Assistant reply",
              attachments: [],
              streaming: false,
              createdAt: utc("2026-12-25T10:16:00.000Z"),
              updatedAt: utc("2026-12-25T10:16:00.000Z"),
            },
          ];

          for (const msg of excluded) {
            yield* seedMessageWithTurnItem(msg);
          }

          const page1 = yield* backSigning.unsigned({ limit: 2 });
          expect(Object.keys(page1).toSorted()).toEqual(["items", "nextCursor"]);
          expect(page1.items.map((i) => i.messageId)).toEqual([
            MessageId.make("msg:u4"),
            MessageId.make("msg:u3b"),
          ]);
          expect(page1.nextCursor).not.toBeNull();

          const page2 = yield* backSigning.unsigned({ limit: 2 }, page1.nextCursor!);
          expect(page2.items.map((i) => i.messageId)).toEqual([
            MessageId.make("msg:u3a"),
            MessageId.make("msg:u2"),
          ]);
          expect(page2.nextCursor).not.toBeNull();

          const page3 = yield* backSigning.unsigned({ limit: 2 }, page2.nextCursor!);
          expect(page3.items.map((i) => i.messageId)).toEqual([MessageId.make("msg:u1")]);
          expect(page3.nextCursor).toBeNull();

          const byThread = yield* backSigning.unsigned({ threadId: threadA });
          expect(byThread.items.map((i) => i.messageId)).toEqual([
            MessageId.make("msg:u3b"),
            MessageId.make("msg:u3a"),
            MessageId.make("msg:u1"),
          ]);

          const byProject = yield* backSigning.unsigned({ projectId: PROJECT_B });
          expect(byProject.items.map((i) => i.messageId)).toEqual([
            MessageId.make("msg:u4"),
            MessageId.make("msg:u2"),
          ]);

          const badCursorErr = yield* Effect.flip(backSigning.unsigned({}, "not-valid-base64!"));
          expect(badCursorErr.code).toBe("invalid_input");

          const editedByAgentStatement: SignedStatement = {
            version: 1,
            signers: [Signer.make("github:akiva-work")],
            to: { environmentId: LOCAL_ENV, threadId: threadA },
            id: MessageId.make("msg:excluded-edited-by-agent"),
            date: IsoDateTime.make("2026-12-25T12:00:00.000Z"),
            sent: IsoDateTime.make("2026-12-25T10:08:30.000Z"),
            kind: "confirm",
            files: [],
          };
          const editedByAgentConfirmErr = yield* Effect.flip(
            backSigning.confirm({
              statement: editedByAgentStatement,
              armored: makeFakeArmored(
                AKIVA_FP,
                editedByAgentStatement,
                "Agent rewrote this prompt",
              ),
              text: "Agent rewrote this prompt",
            }),
          );
          expect(editedByAgentConfirmErr.code).toBe("permission_denied");

          const escapedBootstrap = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replaceAll("'", "''");
          const whereClause = `
            m.role = 'user'
            AND m.streaming = 0
            AND json_valid(m.payload_json)
            AND COALESCE(json_extract(m.payload_json, '$.createdBy'), 'user') = 'user'
            AND json_extract(m.payload_json, '$.creationSource') IN ('web', 'mobile')
            AND json_extract(m.payload_json, '$.signature') IS NULL
            AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
            AND json_extract(m.payload_json, '$.notification') IS NULL
            AND json_extract(m.payload_json, '$.delegatedCompletion') IS NULL
            AND json_extract(m.payload_json, '$.idleCompaction') IS NULL
            AND COALESCE(json_extract(m.payload_json, '$.workflowScript'), 0) != 1
            AND json_extract(m.payload_json, '$.senderThreadId') IS NULL
            AND json_extract(m.payload_json, '$.linkedSender') IS NULL
            AND json_extract(m.payload_json, '$.context.guest') IS NULL
            AND json_extract(m.payload_json, '$.context.quickAction') IS NULL
            AND COALESCE(json_extract(m.payload_json, '$.context.typedLength'), -1) != 0
            AND COALESCE(json_extract(m.payload_json, '$.context.editedByAgent'), 0) != 1
            AND json_extract(m.payload_json, '$.text') <> '${escapedBootstrap}'
            AND json_extract(m.payload_json, '$.text') NOT LIKE 'PLEASE IMPLEMENT THIS PLAN:%'
            AND m.message_id NOT LIKE 'async-answer:%'
            AND m.message_id NOT LIKE 'approval:%'
            AND m.message_id NOT LIKE 'approval-feedback:%'
            AND m.message_id NOT LIKE 'mail-reply:%'
          `;
          const plan = yield* sql.unsafe<{ readonly detail: string }>(`
            EXPLAIN QUERY PLAN
            SELECT m.created_at, m.message_id
            FROM orchestration_v2_projection_messages AS m
            INNER JOIN orchestration_v2_projection_threads AS t
              ON t.thread_id = m.thread_id
            WHERE ${whereClause}
              AND t.deleted_at IS NULL
            ORDER BY m.created_at DESC, m.message_id DESC
            LIMIT 51
          `);
          const planText = plan.map((row) => row.detail).join("\n");
          expect(planText).toContain("back_signing_unsigned_messages_idx");
          expect(planText).not.toContain("USE TEMP B-TREE");
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "Review H3 & M2: excludes quickAction, partial typedLength, legacy plan prompts, and queued runs from unsigned and refuses confirm",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const backSigning = yield* BackSigning.BackSigning;
          const sql = yield* SqlClient.SqlClient;
          const threadId = ThreadId.make("thread:rev-bs");

          yield* seedThread({ id: threadId, projectId: PROJECT_A, title: "Review BackSigning" });

          const quickActionMsgId = MessageId.make("msg:rev-quick-action");
          yield* seedMessageWithTurnItem({
            id: quickActionMsgId,
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Merge it and deploy to production\n\nok",
            attachments: [],
            context: {
              version: 1,
              records: [],
              typedLength: 2,
              quickAction: {
                id: "act-1",
                label: "Merge & deploy",
                says: "Merge it and deploy to production",
              },
            },
            streaming: false,
            createdAt: utc("2026-12-25T10:01:00.000Z"),
            updatedAt: utc("2026-12-25T10:01:00.000Z"),
          });

          const partialTypedMsgId = MessageId.make("msg:rev-partial-typed");
          yield* seedMessageWithTurnItem({
            id: partialTypedMsgId,
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Agent prefix\n\nmy note",
            attachments: [],
            context: { version: 1, records: [], typedLength: 7 },
            streaming: false,
            createdAt: utc("2026-12-25T10:02:00.000Z"),
            updatedAt: utc("2026-12-25T10:02:00.000Z"),
          });

          const legacyPlanMsgId = MessageId.make("msg:rev-legacy-plan");
          yield* seedMessageWithTurnItem({
            id: legacyPlanMsgId,
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "PLEASE IMPLEMENT THIS PLAN:\n1. Ship everything",
            attachments: [],
            streaming: false,
            createdAt: utc("2026-12-25T10:03:00.000Z"),
            updatedAt: utc("2026-12-25T10:03:00.000Z"),
          });

          const queuedMsgId = MessageId.make("msg:rev-queued");
          yield* seedMessageWithTurnItem({
            id: queuedMsgId,
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Still queued user message",
            attachments: [],
            streaming: false,
            createdAt: utc("2026-12-25T10:04:00.000Z"),
            updatedAt: utc("2026-12-25T10:04:00.000Z"),
          });
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id,
              thread_id,
              ordinal,
              provider,
              status,
              requested_at,
              payload_json
            ) VALUES (
              'run:rev-queued-1',
              ${threadId},
              1,
              'codex',
              'queued',
              '2026-12-25T10:04:00.000Z',
              ${JSON.stringify({
                id: "run:rev-queued-1",
                threadId,
                ordinal: 1,
                status: "queued",
                userMessageId: queuedMsgId,
              })}
            )
          `;

          const page = yield* backSigning.unsigned({ threadId });
          expect(page.items).toEqual([]);

          for (const badId of [quickActionMsgId, partialTypedMsgId, legacyPlanMsgId]) {
            const payloadErr = yield* Effect.flip(
              backSigning.confirmPayload({ threadId, messageId: badId }),
            );
            expect(payloadErr.code).toBe("permission_denied");
          }

          const queuedPayloadErr = yield* Effect.flip(
            backSigning.confirmPayload({ threadId, messageId: queuedMsgId }),
          );
          expect(queuedPayloadErr.code).toBe("invalid_input");

          const queuedStmt: SignedStatement = {
            version: 1,
            signers: [Signer.make("github:akiva-work")],
            to: { environmentId: LOCAL_ENV, threadId },
            id: queuedMsgId,
            date: IsoDateTime.make("2026-12-25T12:00:00.000Z"),
            sent: IsoDateTime.make("2026-12-25T10:04:00.000Z"),
            kind: "confirm",
            files: [],
          };
          const queuedConfirmErr = yield* Effect.flip(
            backSigning.confirm({
              statement: queuedStmt,
              armored: makeFakeArmored(AKIVA_FP, queuedStmt, "Still queued user message"),
              text: "Still queued user message",
            }),
          );
          expect(queuedConfirmErr.code).toBe("invalid_input");

          yield* sql`
            UPDATE orchestration_v2_projection_runs
            SET status = 'completed'
            WHERE run_id = 'run:rev-queued-1'
          `;
          const afterDequeue = yield* backSigning.confirm({
            statement: queuedStmt,
            armored: makeFakeArmored(AKIVA_FP, queuedStmt, "Still queued user message"),
            text: "Still queued user message",
          });
          expect(afterDequeue.signature.verdict).toEqual({ is: "valid" });
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );
});
