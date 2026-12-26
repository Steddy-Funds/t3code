import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  Signer,
  ThreadId,
  type IdentityRosterSnapshot,
  type MessageRef,
  type MessageSignature,
  type OrchestrationV2ConversationMessage,
  type OverrideRecord,
  type RosterKey,
  type SignedMessageSubmission,
  type SignedStatement,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { armorSignature, buildSignedText, sha256Hex } from "@t3tools/shared/signedText";
import {
  approvalFeedbackMessageId,
  approvalMessageId,
  asyncAnswerMessageId,
} from "@t3tools/shared/questionAnswers";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IdentityRoster from "./IdentityRoster.ts";
import * as Overrides from "./Overrides.ts";
import * as SignatureCheck from "./SignatureCheck.ts";

const LOCAL_ENV = EnvironmentId.make("env:local");
const REMOTE_ENV = EnvironmentId.make("env:remote");
const PROJECT_ID = ProjectId.make("project:overrides-test");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const DRIVER = ProviderDriverKind.make("codex");
const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "gpt-5.4" };

const AKIVA_FP_1 = "1111111111111111111111111111111111111111";
const AKIVA_FP_2 = "2222222222222222222222222222222222222222";
const BOB_FP = "3333333333333333333333333333333333333333";
const AGENT_FP = "4444444444444444444444444444444444444444";
const SWARM_FP = "5555555555555555555555555555555555555555";
const REMOVED_FP = "6666666666666666666666666666666666666666";
const UNKNOWN_FP = "7777777777777777777777777777777777777777";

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

function makeSignedSubmission(
  fingerprint: string,
  statement: SignedStatement,
  text: string,
): { readonly statement: SignedStatement; readonly armored: string; readonly text: string } {
  return {
    statement,
    armored: makeFakeArmored(fingerprint, statement, text),
    text,
  };
}

function makeHarness(initialKeys: ReadonlyArray<RosterKey>) {
  return Effect.gen(function* () {
    const rosterRef = yield* SubscriptionRef.make<IdentityRosterSnapshot>({
      keys: [...initialKeys],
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
            if (key.removedAt !== undefined && submission.statement.date >= key.removedAt) {
              return {
                statement: submission.statement,
                armored: submission.armored,
                fingerprint: parsed.fingerprint,
                checkedAt: nowIso,
                verdict: { is: "bad" as const, why: "key_removed" as const },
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
      { name: "overrides-test" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    );
    const layerProjection = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(layerDatabase),
    );
    const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(LOCAL_ENV),
      getDescriptor: Effect.die("unused"),
    });

    const baseLayer = Layer.mergeAll(
      layerDatabase,
      layerProjection,
      layerOrchestration,
      layerEnv,
      rosterLayer,
      signatureCheckLayer,
    );
    const fullLayer = Overrides.layer.pipe(Layer.provideMerge(baseLayer));

    const addRosterKey = (key: RosterKey) =>
      SubscriptionRef.update(rosterRef, (current) => ({
        ...current,
        keys: [...current.keys, key],
        updatedAt: IsoDateTime.make("2026-12-25T20:00:00.000Z"),
      }));

    return { fullLayer, baseLayer, addRosterKey };
  });
}

const seedThread = (input: {
  readonly id: ThreadId;
  readonly title: string;
  readonly settled?: boolean;
  readonly archived?: boolean;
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
      projectId: PROJECT_ID,
      title: input.title,
      modelSelection: MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    if (input.settled) {
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`cmd:settle:${input.id}`),
        threadId: input.id,
      });
    }
    if (input.archived) {
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`cmd:archive:${input.id}`),
        threadId: input.id,
      });
    }
    if (input.deleted) {
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`cmd:delete:${input.id}`),
        threadId: input.id,
      });
    }
  });

const seedMessage = (message: OrchestrationV2ConversationMessage) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      commandId: CommandId.make(`cmd:seed-msg:${message.id}`),
      events: [
        {
          id: EventId.make(`evt:seed-msg:${message.id}`),
          type: "message.updated",
          threadId: message.threadId,
          ...(message.runId === null ? {} : { runId: message.runId }),
          ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
          occurredAt: message.createdAt,
          payload: message,
        },
      ],
    });
  });

function makeValidMessageSignature(
  fingerprint: string,
  statement: SignedStatement,
  text: string,
): MessageSignature {
  return {
    statement,
    armored: makeFakeArmored(fingerprint, statement, text),
    fingerprint,
    checkedAt: IsoDateTime.make("2026-12-25T10:00:01.000Z"),
    verdict: { is: "valid" },
  };
}

const seedSignedUserMessage = (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly fingerprint: string;
  readonly signer: Signer;
  readonly date?: IsoDateTime;
  readonly verdict?: MessageSignature["verdict"];
}) =>
  Effect.gen(function* () {
    const date = input.date ?? IsoDateTime.make("2026-12-25T10:00:00.000Z");
    const statement: SignedStatement = {
      version: 1,
      signers: [input.signer],
      to: { environmentId: LOCAL_ENV, threadId: input.threadId },
      id: input.messageId,
      date,
      kind: "message",
      files: [],
    };
    const utc = Option.getOrThrow(DateTime.make(date));
    const baseSig = makeValidMessageSignature(input.fingerprint, statement, input.text);
    const signature: MessageSignature =
      input.verdict === undefined ? baseSig : { ...baseSig, verdict: input.verdict };
    yield* seedMessage({
      id: input.messageId,
      threadId: input.threadId,
      runId: null,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: input.text,
      attachments: [],
      signature,
      streaming: false,
      createdAt: utc,
      updatedAt: utc,
    });
    return {
      ref: {
        environmentId: LOCAL_ENV,
        threadId: input.threadId,
        messageId: input.messageId,
      } satisfies MessageRef,
      signature,
    };
  });

const seedQuotedMessage = (input: {
  readonly holderThreadId: ThreadId;
  readonly holderMessageId: MessageId;
  readonly quoted: MessageRef;
  readonly quotedText?: string;
  readonly quotedSignature?: MessageSignature;
  readonly found?: "original" | "carried";
}) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const found = input.found ?? "original";
    yield* seedMessage({
      id: input.holderMessageId,
      threadId: input.holderThreadId,
      runId: null,
      nodeId: null,
      role: "user",
      createdBy: "agent",
      creationSource: "mcp",
      text: "Here is what the user asked",
      context: {
        version: 1,
        records: [
          {
            version: 1,
            contextId: ComposerContextId.make(
              `quote-${input.holderMessageId.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}`,
            ),
            label: "Quoted message",
            kind: "quote",
            request: {
              environmentId: input.quoted.environmentId,
              threadId: input.quoted.threadId,
              messageId: input.quoted.messageId,
            },
            quote:
              found === "original"
                ? {
                    found: "original",
                    source: input.quoted,
                    text: input.quotedText ?? "ship it",
                    author: { createdBy: "user" },
                    sentAt: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
                    laterFromSigner: { signed: 0, unsigned: 0 },
                    ...(input.quotedSignature === undefined
                      ? {}
                      : { signature: input.quotedSignature }),
                  }
                : {
                    found: "carried",
                    source: input.quoted,
                    text: input.quotedText ?? "ship it",
                    author: { createdBy: "user" },
                    sentAt: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
                    laterFromSigner: { signed: 0, unsigned: 0 },
                    signature: input.quotedSignature!,
                  },
          },
        ],
      },
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    });
  });

const seedRunState = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly status: "running" | "waiting" | "queued" | "completed";
  readonly withActiveTurn?: boolean;
  readonly withPendingRequest?: boolean;
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const rootNodeId = NodeId.make(`node:${input.runId}:root`);
    const providerThreadId = ProviderThreadId.make(`pt:${input.runId}`);
    const providerSessionId = ProviderSessionId.make(`ps:${input.runId}`);
    const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
    const providerTurnId = ProviderTurnId.make(`turn:${input.runId}`);
    const userMessageId = MessageId.make(`msg:run:${input.runId}`);

    const events: Array<Parameters<typeof sink.write>[0]["events"][number]> = [
      {
        id: EventId.make(`evt:run-created:${input.runId}`),
        type: "run.created",
        threadId: input.threadId,
        runId: input.runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: input.runId,
          threadId: input.threadId,
          ordinal: 1,
          providerInstanceId: INSTANCE_ID,
          modelSelection: MODEL_SELECTION,
          providerThreadId,
          userMessageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: input.status,
          requestedAt: now,
          startedAt: input.status === "queued" ? null : now,
          completedAt: input.status === "completed" ? now : null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make(`evt:pt:${input.runId}`),
        type: "provider-thread.updated",
        threadId: input.threadId,
        runId: input.runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver: DRIVER,
          providerInstanceId: INSTANCE_ID,
          providerSessionId,
          appThreadId: input.threadId,
          ownerNodeId: rootNodeId,
          nativeThreadRef: {
            driver: DRIVER,
            nativeId: `native:${input.runId}`,
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make(`evt:ps:${input.runId}`),
        type: "provider-session.attached",
        threadId: input.threadId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver: DRIVER,
          providerInstanceId: INSTANCE_ID,
          status: "running",
          cwd: "/tmp",
          model: MODEL_SELECTION.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      },
    ];

    if (input.withActiveTurn) {
      events.push({
        id: EventId.make(`evt:turn:${input.runId}`),
        type: "provider-turn.updated",
        threadId: input.threadId,
        runId: input.runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
    }

    if (input.withPendingRequest) {
      events.push({
        id: EventId.make(`evt:req:${input.runId}`),
        type: "runtime-request.updated",
        threadId: input.threadId,
        runId: input.runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`req:${input.runId}`),
          nodeId: rootNodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
    }

    yield* sink.write({
      commandId: CommandId.make(`cmd:seed-run:${input.runId}`),
      events,
    });
  });

const DEFAULT_ROSTER_KEYS: ReadonlyArray<RosterKey> = [
  makeRosterKey({
    fingerprint: AKIVA_FP_1,
    person: "Akiva",
    github: ["akiva-work"],
    role: "person",
  }),
  makeRosterKey({
    fingerprint: AKIVA_FP_2,
    person: "Akiva",
    github: ["akiva-personal"],
    role: "person",
  }),
  makeRosterKey({
    fingerprint: BOB_FP,
    person: "Bob",
    github: ["bob-dev"],
    role: "person",
  }),
  makeRosterKey({
    fingerprint: AGENT_FP,
    person: "Builder Bot",
    github: ["builder-bot"],
    role: "agent",
  }),
  makeRosterKey({
    fingerprint: SWARM_FP,
    person: "Swarm Coord",
    github: ["swarm-coord"],
    role: "swarm",
  }),
  makeRosterKey({
    fingerprint: REMOVED_FP,
    person: "Akiva",
    github: ["akiva-old"],
    role: "person",
    removedAt: IsoDateTime.make("2026-12-20T00:00:00.000Z"),
  }),
];

describe("Overrides (Piece 6: A1–A5)", () => {
  it.effect(
    "A1: creates overrides table, accepts same-person retract/replace (including another key of the same person), keeps old signature valid, and refuses unauthorized signers",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(DEFAULT_ROSTER_KEYS);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const overrides = yield* Overrides.Overrides;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const tables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'overrides'
          `;
          expect(tables.map((row) => row.name)).toEqual(["overrides"]);

          const originThread = ThreadId.make("thread:origin");
          yield* seedThread({ id: originThread, title: "Origin" });
          const target = yield* seedSignedUserMessage({
            threadId: originThread,
            messageId: MessageId.make("msg:original"),
            text: "Deploy v1 tonight",
            fingerprint: AKIVA_FP_1,
            signer: Signer.make("github:akiva-work"),
          });

          const unsignedMsgId = MessageId.make("msg:unsigned");
          const now = yield* DateTime.now;
          yield* seedMessage({
            id: unsignedMsgId,
            threadId: originThread,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Unsigned note",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          });

          const agentMsgId = MessageId.make("msg:agent-authored");
          yield* seedMessage({
            id: agentMsgId,
            threadId: originThread,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "agent",
            creationSource: "mcp",
            text: "Agent note",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          });

          const makeRetract = (
            fingerprint: string,
            signer: Signer,
            id: string,
            overridesTarget: MessageRef = target.ref,
            date = IsoDateTime.make("2026-12-25T10:05:00.000Z"),
          ) =>
            makeSignedSubmission(
              fingerprint,
              {
                version: 1,
                signers: [signer],
                to: { environmentId: LOCAL_ENV, threadId: originThread },
                id: MessageId.make(id),
                date,
                kind: "retract",
                overrides: overridesTarget,
                files: [],
              },
              "Hold off until tomorrow",
            );

          const bobError = yield* Effect.flip(
            overrides.record(makeRetract(BOB_FP, Signer.make("github:bob-dev"), "retract:bob")),
          );
          expect(bobError.code).toBe("permission_denied");

          const agentError = yield* Effect.flip(
            overrides.record(
              makeRetract(AGENT_FP, Signer.make("github:builder-bot"), "retract:agent"),
            ),
          );
          expect(agentError.code).toBe("permission_denied");

          const swarmError = yield* Effect.flip(
            overrides.record(
              makeRetract(SWARM_FP, Signer.make("github:swarm-coord"), "retract:swarm"),
            ),
          );
          expect(swarmError.code).toBe("permission_denied");

          const unknownError = yield* Effect.flip(
            overrides.record(
              makeRetract(UNKNOWN_FP, Signer.make("github:stranger"), "retract:unknown"),
            ),
          );
          expect(unknownError.code).toBe("verification_failed");

          const removedError = yield* Effect.flip(
            overrides.record(
              makeRetract(
                REMOVED_FP,
                Signer.make("github:akiva-old"),
                "retract:removed",
                target.ref,
                IsoDateTime.make("2026-12-19T00:00:00.000Z"),
              ),
            ),
          );
          expect(removedError.code).toBe("verification_failed");

          const unsignedSigError = yield* Effect.flip(
            overrides.record({
              statement: {
                version: 1,
                signers: [Signer.make("github:akiva-work")],
                to: { environmentId: LOCAL_ENV, threadId: originThread },
                id: MessageId.make("retract:unsigned"),
                date: IsoDateTime.make("2026-12-25T10:05:00.000Z"),
                kind: "retract",
                overrides: target.ref,
                files: [],
              },
              armored: "not-a-signature",
              text: "Hold off",
            }),
          );
          expect(unsignedSigError.code).toBe("verification_failed");

          const unsignedTargetError = yield* Effect.flip(
            overrides.record(
              makeRetract(AKIVA_FP_1, Signer.make("github:akiva-work"), "retract:unsigned-target", {
                environmentId: LOCAL_ENV,
                threadId: originThread,
                messageId: unsignedMsgId,
              }),
            ),
          );
          expect(unsignedTargetError.code).toBe("permission_denied");

          const agentTargetError = yield* Effect.flip(
            overrides.record(
              makeRetract(AKIVA_FP_1, Signer.make("github:akiva-work"), "retract:agent-target", {
                environmentId: LOCAL_ENV,
                threadId: originThread,
                messageId: agentMsgId,
              }),
            ),
          );
          expect(agentTargetError.code).toBe("permission_denied");

          const replacement = yield* overrides.record(
            makeSignedSubmission(
              AKIVA_FP_2,
              {
                version: 1,
                signers: [Signer.make("github:akiva-personal")],
                to: { environmentId: LOCAL_ENV, threadId: originThread },
                id: MessageId.make("msg:replacement"),
                date: IsoDateTime.make("2026-12-25T10:04:00.000Z"),
                kind: "message",
                overrides: target.ref,
                files: [],
              },
              "Deploy v2 instead",
            ),
          );
          expect(replacement.how).toBe("replaced");
          expect(replacement.by.messageId).toBe(MessageId.make("msg:replacement"));

          const withdrawn = yield* overrides.record(
            makeRetract(
              AKIVA_FP_2,
              Signer.make("github:akiva-personal"),
              "retract:akiva-second-key",
              target.ref,
              IsoDateTime.make("2026-12-25T10:06:00.000Z"),
            ),
          );
          expect(withdrawn.how).toBe("withdrawn");

          const storedOriginal = (yield* projections.getThreadRecords(originThread, ["messages"], {
            messageIds: [target.ref.messageId],
          })).messages[0]!;
          expect(storedOriginal.signature).toEqual(target.signature);
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "A2: of and ofMany return the same winner regardless of arrival order and use min(signedAt, firstSeenAt)",
    () =>
      Effect.gen(function* () {
        const makeRecords = (threadId: ThreadId, target: MessageRef) => {
          const r1 = makeSignedSubmission(
            AKIVA_FP_1,
            {
              version: 1,
              signers: [Signer.make("github:akiva-work")],
              to: { environmentId: LOCAL_ENV, threadId },
              id: MessageId.make("msg:o1"),
              date: IsoDateTime.make("2026-12-25T10:02:00.000Z"),
              kind: "message",
              overrides: target,
              files: [],
            },
            "First replacement",
          );
          const r2 = makeSignedSubmission(
            AKIVA_FP_1,
            {
              version: 1,
              signers: [Signer.make("github:akiva-work")],
              to: { environmentId: LOCAL_ENV, threadId },
              id: MessageId.make("msg:o2"),
              date: IsoDateTime.make("2026-12-25T10:08:00.000Z"),
              kind: "retract",
              overrides: target,
              files: [],
            },
            "Withdrawn later",
          );
          const r3 = makeSignedSubmission(
            AKIVA_FP_1,
            {
              version: 1,
              signers: [Signer.make("github:akiva-work")],
              to: { environmentId: LOCAL_ENV, threadId },
              id: MessageId.make("msg:o3"),
              date: IsoDateTime.make("2026-12-25T10:05:00.000Z"),
              kind: "message",
              overrides: target,
              files: [],
            },
            "Middle replacement",
          );
          return [r1, r2, r3] as const;
        };

        const runOrder = (order: ReadonlyArray<number>) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse("2026-12-25T11:00:00.000Z"));
            const harness = yield* makeHarness(DEFAULT_ROSTER_KEYS);
            return yield* Effect.gen(function* () {
              const overrides = yield* Overrides.Overrides;
              const threadId = ThreadId.make("thread:order");
              yield* seedThread({ id: threadId, title: "Order" });
              const target = yield* seedSignedUserMessage({
                threadId,
                messageId: MessageId.make("msg:target"),
                text: "Original",
                fingerprint: AKIVA_FP_1,
                signer: Signer.make("github:akiva-work"),
              });
              const items = makeRecords(threadId, target.ref);
              for (const index of order) {
                yield* overrides.record(items[index]!);
              }
              const single = yield* overrides.of(target.ref);
              const many = yield* overrides.ofMany([target.ref, target.ref]);
              return { single, many };
            }).pipe(Effect.provide(harness.fullLayer));
          });

        const forward = yield* runOrder([0, 1, 2]);
        const reverse = yield* runOrder([2, 1, 0]);
        const shuffled = yield* runOrder([1, 2, 0]);

        expect(forward.single).toEqual(reverse.single);
        expect(forward.single).toEqual(shuffled.single);
        expect(forward.single?.by.messageId).toBe(MessageId.make("msg:o2"));
        expect(forward.single?.at).toBe(IsoDateTime.make("2026-12-25T10:08:00.000Z"));
        expect(forward.many).toEqual([forward.single!]);

        yield* TestClock.setTime(Date.parse("2026-12-25T10:10:00.000Z"));
        const clockHarness = yield* makeHarness(DEFAULT_ROSTER_KEYS);
        yield* Effect.gen(function* () {
          const overrides = yield* Overrides.Overrides;
          const threadId = ThreadId.make("thread:fast-clock");
          yield* seedThread({ id: threadId, title: "Clock" });
          const target = yield* seedSignedUserMessage({
            threadId,
            messageId: MessageId.make("msg:clock-target"),
            text: "Original",
            fingerprint: AKIVA_FP_1,
            signer: Signer.make("github:akiva-work"),
          });

          const futureClocked = yield* overrides.record(
            makeSignedSubmission(
              AKIVA_FP_1,
              {
                version: 1,
                signers: [Signer.make("github:akiva-work")],
                to: { environmentId: LOCAL_ENV, threadId },
                id: MessageId.make("msg:future-clock"),
                date: IsoDateTime.make("2026-12-25T10:30:00.000Z"),
                kind: "message",
                overrides: target.ref,
                files: [],
              },
              "Claiming to be from the future",
            ),
          );
          expect(futureClocked.at).toBe(IsoDateTime.make("2026-12-25T10:10:00.000Z"));

          yield* TestClock.adjust(Duration.minutes(5));
          yield* overrides.record(
            makeSignedSubmission(
              AKIVA_FP_1,
              {
                version: 1,
                signers: [Signer.make("github:akiva-work")],
                to: { environmentId: LOCAL_ENV, threadId },
                id: MessageId.make("msg:real-later"),
                date: IsoDateTime.make("2026-12-25T10:15:00.000Z"),
                kind: "retract",
                overrides: target.ref,
                files: [],
              },
              "Real later retract beats fast clock",
            ),
          );

          const winner = yield* overrides.of(target.ref);
          expect(winner?.by.messageId).toBe(MessageId.make("msg:real-later"));
          expect(winner?.how).toBe("withdrawn");
        }).pipe(Effect.provide(clockHarness.fullLayer));
      }),
  );

  it.effect(
    "A3: sync re-verifies locally, drops failures, parks unknown-key records until key is added, and changes emits current list first",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness([DEFAULT_ROSTER_KEYS[0]!, DEFAULT_ROSTER_KEYS[2]!]);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const overrides = yield* Overrides.Overrides;

          const firstSnapshot = yield* overrides.changes.pipe(Stream.take(1), Stream.runCollect);
          expect(firstSnapshot).toEqual([{ overrides: [] }]);

          const originThread = ThreadId.make("thread:sync-origin");
          yield* seedThread({ id: originThread, title: "Sync Origin" });
          const target = yield* seedSignedUserMessage({
            threadId: originThread,
            messageId: MessageId.make("msg:sync-target"),
            text: "Original plan",
            fingerprint: AKIVA_FP_1,
            signer: Signer.make("github:akiva-work"),
          });

          const pendingSub = makeSignedSubmission(
            AKIVA_FP_2,
            {
              version: 1,
              signers: [Signer.make("github:akiva-personal")],
              to: { environmentId: LOCAL_ENV, threadId: originThread },
              id: MessageId.make("retract:pending-key"),
              date: IsoDateTime.make("2026-12-25T10:05:00.000Z"),
              kind: "retract",
              overrides: target.ref,
              files: [],
            },
            "Withdrawn from new laptop",
          );
          const pendingRecord: OverrideRecord = {
            target: target.ref,
            by: {
              environmentId: LOCAL_ENV,
              threadId: originThread,
              messageId: MessageId.make("retract:pending-key"),
            },
            how: "withdrawn",
            at: IsoDateTime.make("2026-12-25T10:05:00.000Z"),
            text: pendingSub.text,
            statement: pendingSub.statement,
            armored: pendingSub.armored,
          };

          const forgedBobSub = makeSignedSubmission(
            BOB_FP,
            {
              version: 1,
              signers: [Signer.make("github:bob-dev")],
              to: { environmentId: LOCAL_ENV, threadId: originThread },
              id: MessageId.make("retract:bob-sync"),
              date: IsoDateTime.make("2026-12-25T10:06:00.000Z"),
              kind: "retract",
              overrides: target.ref,
              files: [],
            },
            "Bob trying to withdraw Akiva's message",
          );
          const forgedBobRecord: OverrideRecord = {
            target: target.ref,
            by: {
              environmentId: LOCAL_ENV,
              threadId: originThread,
              messageId: MessageId.make("retract:bob-sync"),
            },
            how: "withdrawn",
            at: IsoDateTime.make("2026-12-25T10:06:00.000Z"),
            text: forgedBobSub.text,
            statement: forgedBobSub.statement,
            armored: forgedBobSub.armored,
          };

          const tamperedRecord: OverrideRecord = {
            ...pendingRecord,
            text: "Tampered words",
          };

          const pendingAgentSub = makeSignedSubmission(
            AGENT_FP,
            {
              version: 1,
              signers: [Signer.make("github:builder-bot")],
              to: { environmentId: LOCAL_ENV, threadId: originThread },
              id: MessageId.make("retract:pending-agent"),
              date: IsoDateTime.make("2026-12-25T10:07:00.000Z"),
              kind: "retract",
              overrides: target.ref,
              files: [],
            },
            "Agent key arrives later",
          );
          const pendingAgentRecord: OverrideRecord = {
            target: target.ref,
            by: {
              environmentId: LOCAL_ENV,
              threadId: originThread,
              messageId: MessageId.make("retract:pending-agent"),
            },
            how: "withdrawn",
            at: IsoDateTime.make("2026-12-25T10:07:00.000Z"),
            text: pendingAgentSub.text,
            statement: pendingAgentSub.statement,
            armored: pendingAgentSub.armored,
          };

          const syncResult = yield* overrides.sync([
            tamperedRecord,
            pendingRecord,
            forgedBobRecord,
            pendingAgentRecord,
          ]);
          expect(syncResult.added).toBe(0);
          expect(syncResult.rejected).toBe(1);
          expect(yield* overrides.of(target.ref)).toBeNull();

          const storedBeforeAdd = yield* sql<{
            readonly byMessageId: string;
            readonly status: string;
          }>`
            SELECT by_message_id AS "byMessageId", status FROM overrides
          `;
          expect(storedBeforeAdd.some((row) => row.byMessageId === "retract:bob-sync")).toBe(false);

          yield* harness.addRosterKey(DEFAULT_ROSTER_KEYS[1]!);
          yield* harness.addRosterKey(DEFAULT_ROSTER_KEYS[3]!);

          const activated = yield* overrides.of(target.ref);
          expect(activated?.by.messageId).toBe(MessageId.make("retract:pending-key"));
          expect(activated?.how).toBe("withdrawn");

          const storedAfterAdd = yield* sql<{
            readonly byMessageId: string;
            readonly status: string;
          }>`
            SELECT by_message_id AS "byMessageId", status FROM overrides
          `;
          expect(storedAfterAdd).toEqual([
            { byMessageId: "retract:pending-key", status: "active" },
          ]);

          const snapshotAfter = yield* overrides.changes.pipe(Stream.take(1), Stream.runCollect);
          expect(snapshotAfter[0]!.overrides.map((item) => item.by.messageId)).toEqual([
            MessageId.make("retract:pending-key"),
          ]);
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "A4: holders lists threads that received a quote with running/waiting/settled/notified flags via indexed query without scanning messages",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(DEFAULT_ROSTER_KEYS);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const overrides = yield* Overrides.Overrides;

          const originThread = ThreadId.make("thread:holders-origin");
          const runningThread = ThreadId.make("thread:holder-running");
          const waitingThread = ThreadId.make("thread:holder-waiting");
          const settledThread = ThreadId.make("thread:holder-settled");
          const deletedThread = ThreadId.make("thread:holder-deleted");
          const unrelatedThread = ThreadId.make("thread:unrelated");

          yield* seedThread({ id: originThread, title: "Origin" });
          yield* seedThread({ id: runningThread, title: "Running Holder" });
          yield* seedThread({ id: waitingThread, title: "Waiting Holder" });
          yield* seedThread({ id: settledThread, title: "Settled Holder", settled: true });
          yield* seedThread({ id: deletedThread, title: "Deleted Holder", deleted: true });
          yield* seedThread({ id: unrelatedThread, title: "Unrelated" });

          const target = yield* seedSignedUserMessage({
            threadId: originThread,
            messageId: MessageId.make("msg:quoted-target"),
            text: "Use PostgreSQL",
            fingerprint: AKIVA_FP_1,
            signer: Signer.make("github:akiva-work"),
          });

          yield* seedQuotedMessage({
            holderThreadId: runningThread,
            holderMessageId: MessageId.make("msg:q-running"),
            quoted: target.ref,
            quotedSignature: target.signature,
          });
          yield* seedQuotedMessage({
            holderThreadId: waitingThread,
            holderMessageId: MessageId.make("msg:q-waiting"),
            quoted: target.ref,
            quotedSignature: target.signature,
            found: "carried",
          });
          yield* seedQuotedMessage({
            holderThreadId: settledThread,
            holderMessageId: MessageId.make("msg:q-settled"),
            quoted: target.ref,
            quotedSignature: target.signature,
          });
          yield* seedQuotedMessage({
            holderThreadId: deletedThread,
            holderMessageId: MessageId.make("msg:q-deleted"),
            quoted: target.ref,
            quotedSignature: target.signature,
          });

          yield* seedRunState({
            threadId: runningThread,
            runId: RunId.make("run:holder-running"),
            status: "running",
            withActiveTurn: true,
          });
          yield* seedRunState({
            threadId: waitingThread,
            runId: RunId.make("run:holder-waiting"),
            status: "waiting",
            withPendingRequest: true,
          });

          const holders = yield* overrides.holders(target.ref);
          expect(holders.map((h) => h.threadId).toSorted()).toEqual(
            [runningThread, waitingThread, settledThread].toSorted(),
          );
          const byId = new Map(holders.map((h) => [h.threadId, h]));
          expect(byId.get(runningThread)).toMatchObject({
            environmentId: LOCAL_ENV,
            title: "Running Holder",
            active: true,
            settled: false,
            alreadyNotified: false,
          });
          expect(byId.get(waitingThread)).toMatchObject({
            environmentId: LOCAL_ENV,
            title: "Waiting Holder",
            active: true,
            settled: false,
            alreadyNotified: false,
          });
          expect(byId.get(settledThread)).toMatchObject({
            environmentId: LOCAL_ENV,
            title: "Settled Holder",
            active: false,
            settled: true,
            alreadyNotified: false,
          });

          const plan = yield* sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT t.thread_id
            FROM (
              SELECT DISTINCT holder_thread_id
              FROM override_quote_holders
              WHERE target_environment_id = ${target.ref.environmentId}
                AND target_thread_id = ${target.ref.threadId}
                AND target_message_id = ${target.ref.messageId}
            ) AS h
            INNER JOIN orchestration_v2_projection_threads AS t
              ON t.thread_id = h.holder_thread_id
            WHERE t.deleted_at IS NULL
          `;
          const planText = plan.map((row) => row.detail).join("\n");
          expect(planText).toContain("override_quote_holders_target_thread_idx");
          expect(planText).not.toContain("orchestration_v2_projection_messages");
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "A5: notify caps at 10, dedupes concurrently via DB, sends quote-carrying T3 notifications (steer on running, queue on waiting), and parks settled/archived until next turn",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(DEFAULT_ROSTER_KEYS);
        yield* Effect.gen(function* () {
          const overrides = yield* Overrides.Overrides;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const originThread = ThreadId.make("thread:notify-origin");
          const runningThread = ThreadId.make("thread:notify-running");
          const waitingThread = ThreadId.make("thread:notify-waiting");
          const settledThread = ThreadId.make("thread:notify-settled");
          const archivedThread = ThreadId.make("thread:notify-archived");
          const raceThread = ThreadId.make("thread:notify-race");
          const nonHolderThread = ThreadId.make("thread:notify-non-holder");

          yield* seedThread({ id: originThread, title: "Origin" });
          yield* seedThread({ id: runningThread, title: "Running" });
          yield* seedThread({ id: waitingThread, title: "Waiting" });
          yield* seedThread({ id: settledThread, title: "Settled", settled: true });
          yield* seedThread({ id: archivedThread, title: "Archived", archived: true });
          yield* seedThread({ id: raceThread, title: "Race" });
          yield* seedThread({ id: nonHolderThread, title: "Non-Holder" });

          const target = yield* seedSignedUserMessage({
            threadId: originThread,
            messageId: MessageId.make("msg:notify-target"),
            text: "Ship feature X",
            fingerprint: AKIVA_FP_1,
            signer: Signer.make("github:akiva-work"),
          });

          for (const holderThread of [
            runningThread,
            waitingThread,
            settledThread,
            archivedThread,
            raceThread,
          ]) {
            yield* seedQuotedMessage({
              holderThreadId: holderThread,
              holderMessageId: MessageId.make(`msg:quote:${holderThread}`),
              quoted: target.ref,
              quotedText: "Ship feature X",
              quotedSignature: target.signature,
            });
          }

          const retractSub = makeSignedSubmission(
            AKIVA_FP_1,
            {
              version: 1,
              signers: [Signer.make("github:akiva-work")],
              to: { environmentId: LOCAL_ENV, threadId: originThread },
              id: MessageId.make("retract:notify"),
              date: IsoDateTime.make("2026-12-25T10:10:00.000Z"),
              kind: "retract",
              overrides: target.ref,
              files: [],
            },
            "Stop, wait for security review",
          );
          const recorded = yield* overrides.record(retractSub);
          const recordedAgain = yield* overrides.record(retractSub);
          expect(recordedAgain).toEqual(recorded);

          const nonHolderResult = yield* overrides.notify(target.ref, [nonHolderThread]);
          expect(nonHolderResult).toEqual({
            notified: [],
            alreadyNotified: [],
            skipped: [nonHolderThread],
          });
          expect(
            (yield* projections.getThreadRecords(nonHolderThread, ["messages"])).messages,
          ).toHaveLength(0);

          const tooMany = Array.from({ length: 11 }, (_, i) => ThreadId.make(`thread:cap-${i}`));
          const capError = yield* Effect.flip(overrides.notify(target.ref, tooMany));
          expect(capError.code).toBe("invalid_input");

          const concurrent = yield* Effect.all(
            Array.from({ length: 5 }, () => overrides.notify(target.ref, [raceThread])),
            { concurrency: "unbounded" },
          );
          const notifiedCount = concurrent.reduce((sum, res) => sum + res.notified.length, 0);
          const alreadyCount = concurrent.reduce((sum, res) => sum + res.alreadyNotified.length, 0);
          expect(notifiedCount).toBe(1);
          expect(alreadyCount).toBe(4);
          const raceNotices = (yield* projections.getThreadRecords(raceThread, [
            "messages",
          ])).messages.filter((msg) => msg.notification?.source.kind === "system");
          expect(raceNotices).toHaveLength(1);
          expect(raceNotices[0]!.notification?.source).toEqual({ kind: "system", urgent: true });
          expect(raceNotices[0]!.context?.records[0]?.kind).toBe("quote");
          const raceQuote = raceNotices[0]!.context?.records[0];
          if (
            raceQuote?.kind === "quote" &&
            "quote" in raceQuote &&
            raceQuote.quote !== undefined
          ) {
            expect(raceQuote.quote.found).not.toBe("not_found");
            if (raceQuote.quote.found !== "not_found") {
              expect(raceQuote.quote.source).toEqual(recorded.by);
              expect(raceQuote.quote.text).toBe("Stop, wait for security review");
            }
          }

          yield* seedRunState({
            threadId: runningThread,
            runId: RunId.make("run:active-steer"),
            status: "running",
          });
          const runningResult = yield* overrides.notify(target.ref, [runningThread]);
          expect(runningResult.notified).toEqual([runningThread]);
          const runningRecs = yield* projections.getThreadRecords(runningThread, [
            "runs",
            "messages",
          ]);
          const runningNotices = runningRecs.messages.filter(
            (msg) => msg.notification?.source.kind === "system",
          );
          expect(runningNotices).toHaveLength(1);
          expect(runningNotices[0]!.notification?.source).toEqual({
            kind: "system",
            urgent: true,
          });
          const runningNoticeRun = runningRecs.runs.find(
            (run) => run.id === runningNotices[0]!.runId,
          );
          expect(runningNoticeRun?.steerWhenReadyRunId).toBe(RunId.make("run:active-steer"));

          yield* seedRunState({
            threadId: waitingThread,
            runId: RunId.make("run:waiting-queue"),
            status: "waiting",
          });
          const waitingResult = yield* overrides.notify(target.ref, [waitingThread]);
          expect(waitingResult.notified).toEqual([waitingThread]);
          const waitingRecs = yield* projections.getThreadRecords(waitingThread, [
            "runs",
            "messages",
          ]);
          const waitingNotices = waitingRecs.messages.filter(
            (msg) => msg.notification?.source.kind === "system",
          );
          expect(waitingRecs.runs).toHaveLength(2);
          const waitingQueuedRun = waitingRecs.runs.find((run) => run.status === "queued");
          expect(waitingQueuedRun).toBeDefined();
          expect(waitingQueuedRun?.steerWhenReadyRunId).toBeUndefined();
          expect(waitingNotices).toHaveLength(1);
          expect(waitingNotices[0]!.notification?.source).toEqual({
            kind: "system",
            urgent: true,
          });

          const parkedResult = yield* overrides.notify(target.ref, [settledThread, archivedThread]);
          expect(parkedResult.notified).toEqual([settledThread, archivedThread]);

          const settledShell = yield* orchestrator.getThreadShell(settledThread);
          expect(
            settledShell?.settledAt !== null || settledShell?.settledOverride === "settled",
          ).toBe(true);
          expect(
            (yield* projections.getThreadRecords(settledThread, ["messages"])).messages.filter(
              (msg) => msg.notification?.source.kind === "system",
            ),
          ).toHaveLength(0);

          const archivedShell = yield* orchestrator.getThreadShell(archivedThread);
          expect(archivedShell?.archivedAt).not.toBeNull();
          expect(
            (yield* projections.getThreadRecords(archivedThread, ["messages"])).messages.filter(
              (msg) => msg.notification?.source.kind === "system",
            ),
          ).toHaveLength(0);

          const secondPress = yield* overrides.notify(target.ref, [settledThread, archivedThread]);
          expect(secondPress.notified).toEqual([]);
          expect(secondPress.alreadyNotified).toEqual([settledThread, archivedThread]);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:wake-settled-next-turn"),
            threadId: settledThread,
            messageId: MessageId.make("msg:user-next-turn"),
            text: "Starting next turn",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const settledAfterTurn = yield* projections.getThreadRecords(settledThread, ["messages"]);
          const settledNotices = settledAfterTurn.messages.filter(
            (msg) => msg.notification?.source.kind === "system",
          );
          expect(settledNotices).toHaveLength(1);

          yield* orchestrator.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make("cmd:unarchive"),
            threadId: archivedThread,
          });
          yield* Effect.yieldNow;
          expect(
            (yield* projections.getThreadRecords(archivedThread, ["messages"])).messages.filter(
              (msg) => msg.notification?.source.kind === "system",
            ),
          ).toHaveLength(0);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:wake-archived-next-turn"),
            threadId: archivedThread,
            messageId: MessageId.make("msg:archived-next-turn"),
            text: "Resuming archived thread",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const archivedAfterTurn = yield* projections.getThreadRecords(archivedThread, [
            "messages",
          ]);
          const archivedNotices = archivedAfterTurn.messages.filter(
            (msg) => msg.notification?.source.kind === "system",
          );
          expect(archivedNotices).toHaveLength(1);
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "A1/A3 remote target: two people, unchecked without holder, checked via targetSigner, resolves when signed holder arrives, stays inactive for unsigned holder",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(DEFAULT_ROSTER_KEYS);
        yield* Effect.gen(function* () {
          const overrides = yield* Overrides.Overrides;

          const remoteTarget: MessageRef = {
            environmentId: REMOTE_ENV,
            threadId: ThreadId.make("thread:remote-1"),
            messageId: MessageId.make("msg:remote-1"),
          };
          const unsignedRemoteTarget: MessageRef = {
            environmentId: REMOTE_ENV,
            threadId: ThreadId.make("thread:remote-unsigned"),
            messageId: MessageId.make("msg:remote-unsigned"),
          };

          const akivaRetract = makeSignedSubmission(
            AKIVA_FP_1,
            {
              version: 1,
              signers: [Signer.make("github:akiva-work")],
              to: { environmentId: REMOTE_ENV, threadId: remoteTarget.threadId },
              id: MessageId.make("retract:remote-akiva"),
              date: IsoDateTime.make("2026-12-25T10:12:00.000Z"),
              kind: "retract",
              overrides: remoteTarget,
              files: [],
            },
            "Akiva withdrew remote message",
          );
          const bobForgeLater = makeSignedSubmission(
            BOB_FP,
            {
              version: 1,
              signers: [Signer.make("github:bob-dev")],
              to: { environmentId: REMOTE_ENV, threadId: remoteTarget.threadId },
              id: MessageId.make("retract:remote-bob-forge"),
              date: IsoDateTime.make("2026-12-25T10:15:00.000Z"),
              kind: "retract",
              overrides: remoteTarget,
              files: [],
            },
            "Bob trying to withdraw Akiva's remote message",
          );

          const syncRes = yield* overrides.sync([
            {
              target: remoteTarget,
              by: {
                environmentId: REMOTE_ENV,
                threadId: remoteTarget.threadId,
                messageId: MessageId.make("retract:remote-bob-forge"),
              },
              how: "withdrawn",
              at: IsoDateTime.make("2026-12-25T10:15:00.000Z"),
              text: bobForgeLater.text,
              statement: bobForgeLater.statement,
              armored: bobForgeLater.armored,
            },
            {
              target: remoteTarget,
              by: {
                environmentId: REMOTE_ENV,
                threadId: remoteTarget.threadId,
                messageId: MessageId.make("retract:remote-akiva"),
              },
              how: "withdrawn",
              at: IsoDateTime.make("2026-12-25T10:12:00.000Z"),
              text: akivaRetract.text,
              statement: akivaRetract.statement,
              armored: akivaRetract.armored,
            },
          ]);
          expect(syncRes).toEqual({ added: 2, rejected: 0 });

          expect(yield* overrides.of(remoteTarget)).toBeNull();

          const withAkivaSigner = yield* overrides.of(remoteTarget, { person: "Akiva" });
          expect(withAkivaSigner?.by.messageId).toBe(MessageId.make("retract:remote-akiva"));
          expect(withAkivaSigner?.targetUnchecked).toBeUndefined();

          const withAkivaFp = yield* overrides.ofMany(
            [remoteTarget],
            [{ fingerprint: AKIVA_FP_2 }],
          );
          expect(withAkivaFp).toHaveLength(1);
          expect(withAkivaFp[0]!.by.messageId).toBe(MessageId.make("retract:remote-akiva"));
          expect(withAkivaFp[0]!.targetUnchecked).toBeUndefined();

          const wrongFirstThenRight = yield* overrides.ofMany(
            [remoteTarget, remoteTarget, remoteTarget],
            [{ person: "Nobody" }, { person: "Akiva" }, { fingerprint: AKIVA_FP_2 }],
          );
          expect(wrongFirstThenRight).toHaveLength(1);
          expect(wrongFirstThenRight[0]!.by.messageId).toBe(MessageId.make("retract:remote-akiva"));
          expect(wrongFirstThenRight[0]!.targetUnchecked).toBeUndefined();

          const relayBefore = yield* overrides.changes.pipe(Stream.take(1), Stream.runCollect);
          const uncheckedInRelay = relayBefore[0]!.overrides.filter(
            (rec) => rec.target.messageId === remoteTarget.messageId,
          );
          expect(uncheckedInRelay).toHaveLength(2);
          expect(uncheckedInRelay.every((rec) => rec.targetUnchecked === true)).toBe(true);

          const holderThread = ThreadId.make("thread:remote-holder-arrives");
          yield* seedThread({ id: holderThread, title: "Late Remote Holder" });
          const akivaOriginalStatement: SignedStatement = {
            version: 1,
            signers: [Signer.make("github:akiva-work")],
            to: { environmentId: REMOTE_ENV, threadId: remoteTarget.threadId },
            id: remoteTarget.messageId,
            date: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
            kind: "message",
            files: [],
          };
          yield* seedQuotedMessage({
            holderThreadId: holderThread,
            holderMessageId: MessageId.make("msg:remote-holder-late"),
            quoted: remoteTarget,
            quotedText: "Akiva's remote message",
            quotedSignature: makeValidMessageSignature(
              AKIVA_FP_1,
              akivaOriginalStatement,
              "Akiva's remote message",
            ),
            found: "carried",
          });

          const resolvedAfterHolder = yield* overrides.of(remoteTarget);
          expect(resolvedAfterHolder?.by.messageId).toBe(MessageId.make("retract:remote-akiva"));
          expect(resolvedAfterHolder?.targetUnchecked).toBeUndefined();

          const bobAfterHolder = yield* overrides.of(remoteTarget, { person: "Bob" });
          expect(bobAfterHolder).toBeNull();

          const relayAfter = yield* overrides.changes.pipe(Stream.take(1), Stream.runCollect);
          const afterForTarget = relayAfter[0]!.overrides.filter(
            (rec) => rec.target.messageId === remoteTarget.messageId,
          );
          expect(afterForTarget).toHaveLength(1);
          expect(afterForTarget[0]!.by.messageId).toBe(MessageId.make("retract:remote-akiva"));
          expect(afterForTarget[0]!.targetUnchecked).toBeUndefined();

          const unsignedHolderThread = ThreadId.make("thread:unsigned-remote-holder");
          yield* seedThread({ id: unsignedHolderThread, title: "Unsigned Remote Holder" });
          yield* seedQuotedMessage({
            holderThreadId: unsignedHolderThread,
            holderMessageId: MessageId.make("msg:unsigned-remote-holder"),
            quoted: unsignedRemoteTarget,
            quotedText: "Unsigned remote message",
            found: "original",
          });

          const bobOnUnsigned = makeSignedSubmission(
            BOB_FP,
            {
              version: 1,
              signers: [Signer.make("github:bob-dev")],
              to: { environmentId: REMOTE_ENV, threadId: unsignedRemoteTarget.threadId },
              id: MessageId.make("retract:unsigned-remote-bob"),
              date: IsoDateTime.make("2026-12-25T10:20:00.000Z"),
              kind: "retract",
              overrides: unsignedRemoteTarget,
              files: [],
            },
            "Bob trying to retract unsigned remote message",
          );
          yield* overrides.sync([
            {
              target: unsignedRemoteTarget,
              by: {
                environmentId: REMOTE_ENV,
                threadId: unsignedRemoteTarget.threadId,
                messageId: MessageId.make("retract:unsigned-remote-bob"),
              },
              how: "withdrawn",
              at: IsoDateTime.make("2026-12-25T10:20:00.000Z"),
              text: bobOnUnsigned.text,
              statement: bobOnUnsigned.statement,
              armored: bobOnUnsigned.armored,
            },
          ]);

          expect(yield* overrides.of(unsignedRemoteTarget)).toBeNull();
          const notifyUnsignedErr = yield* Effect.flip(
            overrides.notify(unsignedRemoteTarget, [unsignedHolderThread]),
          );
          expect(notifyUnsignedErr.code).toBe("not_found");
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "A5 crash recovery: rows left in claiming are delivered once on server restart (both pre-dispatch and post-dispatch crashes)",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(DEFAULT_ROSTER_KEYS);
        const originThread = ThreadId.make("thread:crash-origin");
        const preCrashThread = ThreadId.make("thread:crash-before-dispatch");
        const postCrashThread = ThreadId.make("thread:crash-after-dispatch");

        yield* Effect.gen(function* () {
          const setup = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const overrides = yield* Overrides.Overrides;

            yield* seedThread({ id: originThread, title: "Origin" });
            yield* seedThread({ id: preCrashThread, title: "Pre-Dispatch Crash" });
            yield* seedThread({ id: postCrashThread, title: "Post-Dispatch Crash" });

            const target = yield* seedSignedUserMessage({
              threadId: originThread,
              messageId: MessageId.make("msg:crash-target"),
              text: "Deploy v1",
              fingerprint: AKIVA_FP_1,
              signer: Signer.make("github:akiva-work"),
            });

            yield* seedQuotedMessage({
              holderThreadId: preCrashThread,
              holderMessageId: MessageId.make("msg:quote-pre-crash"),
              quoted: target.ref,
              quotedText: "Deploy v1",
              quotedSignature: target.signature,
            });
            yield* seedQuotedMessage({
              holderThreadId: postCrashThread,
              holderMessageId: MessageId.make("msg:quote-post-crash"),
              quoted: target.ref,
              quotedText: "Deploy v1",
              quotedSignature: target.signature,
            });

            yield* overrides.record(
              makeSignedSubmission(
                AKIVA_FP_1,
                {
                  version: 1,
                  signers: [Signer.make("github:akiva-work")],
                  to: { environmentId: LOCAL_ENV, threadId: originThread },
                  id: MessageId.make("retract:crash"),
                  date: IsoDateTime.make("2026-12-25T10:30:00.000Z"),
                  kind: "retract",
                  overrides: target.ref,
                  files: [],
                },
                "Hold deploy v1",
              ),
            );

            const postResult = yield* overrides.notify(target.ref, [postCrashThread]);
            expect(postResult.notified).toEqual([postCrashThread]);

            const storedOverride = yield* sql<{ readonly sigHash: string }>`
              SELECT sig_hash AS "sigHash" FROM overrides LIMIT 1
            `;
            const sigHash = storedOverride[0]!.sigHash;
            const shortHash = sigHash.slice(0, 24);

            yield* sql`
              UPDATE override_notifications
              SET state = 'claiming', dispatched_at = NULL
              WHERE override_sig_hash = ${sigHash} AND thread_id = ${postCrashThread}
            `;

            yield* sql`
              INSERT INTO override_notifications (
                override_sig_hash,
                thread_id,
                target_environment_id,
                target_thread_id,
                target_message_id,
                state,
                command_id,
                message_id,
                created_at
              ) VALUES (
                ${sigHash},
                ${preCrashThread},
                ${target.ref.environmentId},
                ${target.ref.threadId},
                ${target.ref.messageId},
                'claiming',
                ${CommandId.make(`server:override-notify:${shortHash}:${preCrashThread}`)},
                ${MessageId.make(`message:override-notify:${shortHash}:${preCrashThread}`)},
                ${IsoDateTime.make("2026-12-25T10:30:05.000Z")}
              )
            `;

            return { sigHash };
          }).pipe(Effect.provide(Overrides.layer));

          yield* Effect.gen(function* () {
            yield* Overrides.Overrides;
            const sql = yield* SqlClient.SqlClient;
            const projections = yield* ProjectionStore.ProjectionStoreV2;

            const preNotices = (yield* projections.getThreadRecords(preCrashThread, [
              "messages",
            ])).messages.filter((msg) => msg.notification?.source.kind === "system");
            expect(preNotices).toHaveLength(1);

            const postNotices = (yield* projections.getThreadRecords(postCrashThread, [
              "messages",
            ])).messages.filter((msg) => msg.notification?.source.kind === "system");
            expect(postNotices).toHaveLength(1);

            const states = yield* sql<{ readonly threadId: ThreadId; readonly state: string }>`
              SELECT thread_id AS "threadId", state
              FROM override_notifications
              WHERE override_sig_hash = ${setup.sigHash}
              ORDER BY thread_id ASC
            `;
            expect(states).toEqual([
              { threadId: postCrashThread, state: "dispatched" },
              { threadId: preCrashThread, state: "dispatched" },
            ]);
          }).pipe(Effect.provide(Overrides.layer));
        }).pipe(Effect.provide(harness.baseLayer));
      }),
  );

  it.effect(
    "Review H1/H2/M1 & Independent #1: pending_key collision cannot forge or drop genuine override, unknown_key local target survives key add, refused notify does not poison retries or block sibling threads, and startup recovery does not wake settled threads",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness([DEFAULT_ROSTER_KEYS[0]!]);
        yield* Effect.gen(function* () {
          const originThread = ThreadId.make("thread:rev-origin");
          const otherTargetThread = ThreadId.make("thread:rev-other");
          const movedHolder = ThreadId.make("thread:rev-moved-holder");
          const liveHolder = ThreadId.make("thread:rev-live-holder");
          const settledRecoveryThread = ThreadId.make("thread:rev-settled-recovery");

          yield* seedThread({ id: originThread, title: "Origin" });
          yield* seedThread({ id: otherTargetThread, title: "Other" });
          yield* seedThread({ id: movedHolder, title: "Moved Holder" });
          yield* seedThread({ id: liveHolder, title: "Live Holder" });
          yield* seedThread({ id: settledRecoveryThread, title: "Settled Recovery" });

          const unknownTargetMsg = yield* seedSignedUserMessage({
            threadId: originThread,
            messageId: MessageId.make("msg:rev-unknown-target"),
            text: "Written before key arrived",
            fingerprint: AKIVA_FP_2,
            signer: Signer.make("github:akiva-laptop"),
            date: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
            verdict: { is: "unknown_key" },
          });
          const victimTarget = yield* seedSignedUserMessage({
            threadId: otherTargetThread,
            messageId: MessageId.make("msg:rev-victim"),
            text: "Akiva's real message that must never be forged",
            fingerprint: AKIVA_FP_1,
            signer: Signer.make("github:akiva-work"),
            date: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
          });

          const genuineTarget = yield* seedSignedUserMessage({
            threadId: originThread,
            messageId: MessageId.make("msg:rev-genuine-target"),
            text: "Original message to retract",
            fingerprint: AKIVA_FP_1,
            signer: Signer.make("github:akiva-work"),
            date: IsoDateTime.make("2026-12-25T10:01:00.000Z"),
          });

          yield* seedQuotedMessage({
            holderThreadId: movedHolder,
            holderMessageId: MessageId.make("msg:rev-quote-moved"),
            quoted: genuineTarget.ref,
          });
          yield* seedQuotedMessage({
            holderThreadId: liveHolder,
            holderMessageId: MessageId.make("msg:rev-quote-live"),
            quoted: genuineTarget.ref,
          });
          yield* seedQuotedMessage({
            holderThreadId: settledRecoveryThread,
            holderMessageId: MessageId.make("msg:rev-quote-settled"),
            quoted: genuineTarget.ref,
          });

          const setup = yield* Effect.gen(function* () {
            const overrides = yield* Overrides.Overrides;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const sql = yield* SqlClient.SqlClient;

            const genuinePendingSub = makeSignedSubmission(
              AKIVA_FP_2,
              {
                version: 1,
                signers: [Signer.make("github:akiva-laptop")],
                to: { environmentId: LOCAL_ENV, threadId: originThread },
                id: MessageId.make("retract:rev-genuine-pending"),
                date: IsoDateTime.make("2026-12-25T10:05:00.000Z"),
                kind: "retract",
                overrides: unknownTargetMsg.ref,
                files: [],
              },
              "Genuine retract arriving after poisoned copy",
            );
            const genuinePendingRecord: OverrideRecord = {
              target: unknownTargetMsg.ref,
              by: {
                environmentId: LOCAL_ENV,
                threadId: originThread,
                messageId: MessageId.make("retract:rev-genuine-pending"),
              },
              how: "withdrawn",
              at: IsoDateTime.make("2026-12-25T10:05:00.000Z"),
              text: genuinePendingSub.text,
              statement: genuinePendingSub.statement,
              armored: genuinePendingSub.armored,
            };

            const poisonedPendingRecord: OverrideRecord = {
              target: victimTarget.ref,
              by: {
                environmentId: LOCAL_ENV,
                threadId: originThread,
                messageId: MessageId.make("retract:rev-poisoned"),
              },
              how: "withdrawn",
              at: IsoDateTime.make("2026-12-25T10:05:00.000Z"),
              text: "FORGED TEXT",
              statement: {
                ...genuinePendingSub.statement,
                id: MessageId.make("retract:rev-poisoned"),
                overrides: victimTarget.ref,
              },
              armored: genuinePendingSub.armored,
            };

            yield* overrides.sync([poisonedPendingRecord, genuinePendingRecord]);

            yield* harness.addRosterKey(DEFAULT_ROSTER_KEYS[1]!);
            yield* overrides.of(victimTarget.ref);
            expect(yield* overrides.of(victimTarget.ref)).toBeNull();
            expect(yield* overrides.of(unknownTargetMsg.ref)).toBeNull();

            yield* orchestrator.dispatch({
              type: "message.signature.attach",
              commandId: CommandId.make("cmd:rev-attach-unknown-target"),
              threadId: originThread,
              messageId: unknownTargetMsg.ref.messageId,
              signature: {
                statement: unknownTargetMsg.signature.statement,
                armored: unknownTargetMsg.signature.armored,
                fingerprint: AKIVA_FP_2,
                checkedAt: IsoDateTime.make("2026-12-25T10:06:00.000Z"),
                verdict: { is: "valid" },
              },
            });

            const activatedAfterAttach = yield* overrides.of(unknownTargetMsg.ref);
            expect(activatedAfterAttach?.by.messageId).toBe(
              MessageId.make("retract:rev-genuine-pending"),
            );
            expect(activatedAfterAttach?.text).toBe("Genuine retract arriving after poisoned copy");
            expect(yield* overrides.of(victimTarget.ref)).toBeNull();

            const liveRetractSub = makeSignedSubmission(
              AKIVA_FP_1,
              {
                version: 1,
                signers: [Signer.make("github:akiva-work")],
                to: { environmentId: LOCAL_ENV, threadId: originThread },
                id: MessageId.make("retract:rev-live"),
                date: IsoDateTime.make("2026-12-25T10:10:00.000Z"),
                kind: "retract",
                overrides: genuineTarget.ref,
                files: [],
              },
              "Live retract for notify tests",
            );
            yield* overrides.record(liveRetractSub);

            yield* orchestrator.dispatch({
              type: "thread.handoff.update",
              commandId: CommandId.make("cmd:rev-mark-departing"),
              threadId: movedHolder,
              expected: null,
              handoff: {
                handoffId: "h-1",
                environmentId: EnvironmentId.make("env-remote-box"),
                label: "Remote Box",
                state: "departing",
              },
            });

            const firstNotify = yield* overrides.notify(genuineTarget.ref, [
              movedHolder,
              liveHolder,
            ]);
            expect(firstNotify.notified).toEqual([liveHolder]);
            expect(firstNotify.skipped).toEqual([movedHolder]);

            yield* orchestrator.dispatch({
              type: "thread.handoff.update",
              commandId: CommandId.make("cmd:rev-clear-departing"),
              threadId: movedHolder,
              expected: "departing",
              handoff: null,
            });

            const retryNotify = yield* overrides.notify(genuineTarget.ref, [movedHolder]);
            expect(retryNotify.notified).toEqual([movedHolder]);
            expect(retryNotify.skipped).toEqual([]);

            yield* orchestrator.dispatch({
              type: "thread.settle",
              commandId: CommandId.make("cmd:rev-settle-recovery"),
              threadId: settledRecoveryThread,
            });

            const storedLiveOverride = yield* sql<{ readonly sigHash: string }>`
              SELECT sig_hash AS "sigHash"
              FROM overrides
              WHERE by_message_id = ${MessageId.make("retract:rev-live")}
              LIMIT 1
            `;
            const sigHash = storedLiveOverride[0]!.sigHash;
            const shortHash = sigHash.slice(0, 24);
            yield* sql`
              INSERT INTO override_notifications (
                override_sig_hash,
                thread_id,
                target_environment_id,
                target_thread_id,
                target_message_id,
                state,
                command_id,
                message_id,
                created_at
              ) VALUES (
                ${sigHash},
                ${settledRecoveryThread},
                ${genuineTarget.ref.environmentId},
                ${genuineTarget.ref.threadId},
                ${genuineTarget.ref.messageId},
                'claiming',
                ${CommandId.make(`server:override-notify:${shortHash}:${settledRecoveryThread}:initial`)},
                ${MessageId.make(`message:override-notify:${shortHash}:${settledRecoveryThread}`)},
                ${IsoDateTime.make("2026-12-25T10:15:00.000Z")}
              )
            `;

            const beforeRestartRuns = (yield* projections.getThreadRecords(settledRecoveryThread, [
              "runs",
            ])).runs.length;
            return { sigHash, beforeRestartRuns };
          }).pipe(Effect.provide(Overrides.layer));

          yield* Effect.gen(function* () {
            yield* Overrides.Overrides;
            const sql = yield* SqlClient.SqlClient;
            const projections = yield* ProjectionStore.ProjectionStoreV2;

            const afterRestartRuns = (yield* projections.getThreadRecords(settledRecoveryThread, [
              "runs",
            ])).runs.length;
            expect(afterRestartRuns).toBe(setup.beforeRestartRuns);

            const rowState = yield* sql<{ readonly state: string }>`
              SELECT state
              FROM override_notifications
              WHERE override_sig_hash = ${setup.sigHash}
                AND thread_id = ${settledRecoveryThread}
            `;
            expect(rowState).toEqual([{ state: "waiting_next_turn" }]);
          }).pipe(Effect.provide(Overrides.layer));
        }).pipe(Effect.provide(harness.baseLayer));
      }),
  );

  it.effect(
    "refuses withdraw and replace overrides targeting answered questions or resolved approvals",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(DEFAULT_ROSTER_KEYS);
        yield* Effect.gen(function* () {
          const overrides = yield* Overrides.Overrides;
          const originThread = ThreadId.make("thread:no-request-override");
          yield* seedThread({ id: originThread, title: "Request overrides" });
          const reqId = RuntimeRequestId.make("req-locked-1");

          const targets = [
            asyncAnswerMessageId(reqId),
            approvalMessageId(reqId),
            approvalFeedbackMessageId(reqId),
          ] as const;

          for (const targetId of targets) {
            yield* seedSignedUserMessage({
              threadId: originThread,
              messageId: targetId,
              text: "Allowed",
              fingerprint: AKIVA_FP_1,
              signer: Signer.make("github:akiva-work"),
            });

            for (const kind of ["retract", "edit"] as const) {
              const error = yield* Effect.flip(
                overrides.record(
                  makeSignedSubmission(
                    AKIVA_FP_1,
                    {
                      version: 1,
                      signers: [Signer.make("github:akiva-work")],
                      to: { environmentId: LOCAL_ENV, threadId: originThread },
                      id: MessageId.make(`override:${kind}:${targetId}`),
                      date: IsoDateTime.make("2026-12-25T10:10:00.000Z"),
                      kind,
                      overrides: {
                        environmentId: LOCAL_ENV,
                        threadId: originThread,
                        messageId: targetId,
                      },
                      files: [],
                    },
                    "Take it back",
                  ),
                ),
              );
              expect(error.code).toBe("invalid_input");
            }
          }
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );
});
