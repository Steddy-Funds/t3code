import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import {
  AttachmentCreateUploadUrlResult,
  ChatAttachmentId,
  ComposerContextId,
  type FireDelivery,
  type ImageContextRecord,
  CommandId,
  FireDeliveryId,
  FireReceiveResult,
  MessageId,
  QuoteContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import { computeContextSha256, sha256Hex, signedBlock } from "@t3tools/shared/signedText";
import * as AssetSigner from "../assets/AssetSigner.ts";
import { PendingUploadOwners } from "../assets/PendingUploadOwners.ts";
import * as AttachmentHandlers from "../mcp/toolkits/attachment/handlers.ts";
import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import {
  createPendingAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as FileSystem from "effect/FileSystem";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { messageTextForProvider } from "../orchestration-v2/ContextHandoffDelivery.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { IdentityRoster } from "../identity/IdentityRoster.ts";
import * as Signing from "../identity/signing.testkit.ts";
import { SignatureCheck } from "../identity/SignatureCheck.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as FireHandlers from "../mcp/toolkits/fire/handlers.ts";
import { FireToolkit } from "../mcp/toolkits/fire/tools.ts";
import { renderMessageBlock } from "../identity/QuoteResolver.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ServerActivation } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as DeliveryOutbox from "./DeliveryOutbox.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf, linkTo, servePeer } from "../peer/PeerLinks.testkit.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as Fire from "./Fire.ts";
import {
  here,
  model,
  baseLayer,
  testLayer,
  fireInput,
  startTarget,
  readDelivery,
  decodeQuoteRecord,
  awaitDelivery,
} from "./Fire.testkit.ts";

const office = descriptorOf("env-remote", "Other machine", { signedMessages: true, fire: true });
const { forwardedFire: _forwardedFire, ...olderFields } = QuoteContextRecord.fields;
const decodeOlderQuote = Schema.decodeEffect(Schema.Struct(olderFields));

const otherMachine = Effect.fn("test.otherMachine")(function* (
  descriptor = office,
  signedOnly = false,
) {
  const runtime = yield* Layer.build(
    Layer.fresh(AssetSigner.layer.pipe(Layer.provideMerge(testLayer(signedOnly, descriptor)))),
  );
  const services = Layer.succeedContext(runtime);
  const tools = descriptor.capabilities.fire
    ? Layer.mergeAll(
        McpHttpServer.toolkitRegistration(FireToolkit, FireHandlers.layer),
        McpHttpServer.toolkitRegistration(AttachmentToolkit, AttachmentHandlers.layer),
        McpHttpServer.layerOrchestratorToolkit,
      ).pipe(Layer.provide(services))
    : Layer.merge(
        McpHttpServer.layerOrchestratorToolkit,
        McpHttpServer.layerProjectRegistration,
      ).pipe(Layer.provide(services));
  const peer = yield* servePeer(
    descriptor,
    tools,
    ServerHttp.layerAttachmentUploadRoute.pipe(
      Layer.provide(
        HttpRouter.middleware(
          Effect.provideService(ServerConfig, Context.get(runtime, ServerConfig)),
        ).layer,
      ),
      Layer.provide(services),
    ),
  ).pipe(Effect.provide(runtime));
  yield* peer.settings.updateSettings({ defaultModelSelection: model });
  const links = yield* PeerLinks.PeerLinks;
  yield* linkTo(links, peer, "full-access");
  return {
    peer,
    runtime,
    threads: Context.get(runtime, ThreadManagementService),
    roster: Context.get(runtime, IdentityRoster),
    verify: Context.get(runtime, SignatureCheck),
  };
});

it.effect.each([true, false])(
  "a linked server delivers once and retires its own launch, signed = %s",
  (signed) =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* otherMachine();
            const person = yield* Signing.key("sender");
            yield* (yield* IdentityRoster).pinFirst(person);
            yield* remote.roster.pinFirst(person);
            const fire = yield* Fire.Fire;
            const input = fireInput("linked", Signing.text);
            const signature = yield* Signing.signed(person, {
              to: { environmentId: here, threadId: input.threadId },
              id: input.messageId,
            });
            yield* fire.send({
              ...input,
              clientSurface: "desktop",
              ...(signed && { signature }),
            });
            const request = {
              to: { environmentId: office.environmentId, title: "Export change" },
              focus: "this change",
              note: "The import belongs here.",
            };
            const first = yield* fire.deliver(input.threadId, request);
            expect(first.state).toBe("sent");
            expect(yield* fire.deliver(input.threadId, request)).toEqual(first);
            const delivery = yield* readDelivery(input.threadId);
            const original = yield* remote.threads.getThreadProjection(delivery.to.threadId);
            expect(original.messages).toHaveLength(1);
            expect(original.messages[0]?.createdBy).toBe("agent");
            const record = decodeQuoteRecord(original.messages[0]!.context!.records[0]);
            expect(record.quote).toMatchObject({
              text: input.text,
              focus: request.focus,
              sentAt: input.firedAt,
              clientSurface: "desktop",
            });
            expect(
              messageTextForProvider(original.messages[0]!, { reviewReplies: false }),
            ).toContain("sentFrom: desktop");
            if (signed) {
              expect(record.fired?.deliveryId).toBe(delivery.id);
              expect(record).not.toHaveProperty("forwardedFire");
              const { quote } = record;
              if (!quote || quote.found === "not_found" || !quote.signature)
                return yield* Effect.die("missing signature");
              expect(
                (yield* remote.verify.check(quote.signature, quote.text, {
                  expectedTo: signature.statement.to,
                  expectedMessageId: input.messageId,
                })).verdict.is,
              ).toBe("valid");
            } else {
              expect(record.fired).toBeUndefined();
              expect(record).toHaveProperty("forwardedFire", true);
              const older = yield* decodeOlderQuote(record);
              expect(older.quote?.text).toBe(input.text);
              expect(older.fired).toBeUndefined();
              const message = original.messages[0]!;
              expect(message.text).not.toContain("The user fired");
              expect(message.text).toContain(`Routing agent's note: ${request.note}`);
              const prompt = messageTextForProvider(message, { reviewReplies: false });
              expect(prompt).toContain("linked machine reports");
              expect(prompt).toContain("personal signature");
              expect(prompt).not.toContain("not written directly");
              expect(prompt).toContain("focus");
            }
            const sender = { environmentId: here, threadId: input.threadId, title: "Sender" };
            const client = yield* PeerMcpClient;
            const call = (args: Record<string, unknown>) =>
              client.call({
                tool: "t3_fire_receive",
                environmentId: office.environmentId,
                sender,
                limits: { runtimeMode: "full-access", interactionMode: "default" },
                arguments: args,
                success: FireReceiveResult,
              });
            const originalMessage = (yield* (yield* ThreadManagementService).getThreadProjection(
              input.threadId,
            )).messages[0]!;
            const payload = signed
              ? { carried: (yield* renderMessageBlock(originalMessage, "sig")).block }
              : {
                  unsigned: {
                    source: { ...sender, messageId: input.messageId },
                    text: input.text,
                    sentAt: input.firedAt,
                    author: { createdBy: "user" },
                    focus: request.focus,
                  },
                };
            const repeated = {
              ...payload,
              deliveryId: delivery.id,
              fired: { by: sender, deliveryId: delivery.id },
              to: { title: request.to.title },
              focus: request.focus,
              chips: [],
              pictures: [],
            };
            if (signed) {
              expect(yield* call(repeated)).toMatchObject({
                threadId: delivery.to.threadId,
                messageId: delivery.to.messageId,
              });
              const id = FireDeliveryId.make("alternate");
              yield* Effect.flip(call({ ...repeated, deliveryId: id }));
              const altered = {
                ...repeated,
                deliveryId: id,
                fired: { by: sender, deliveryId: id, note: "Do this here." },
              };
              yield* Effect.flip(call({ ...altered, focus: "invented" }));
              yield* Effect.flip(
                call({
                  ...altered,
                  fired: { ...altered.fired, by: { ...sender, threadId: ThreadId.make("other") } },
                }),
              );
              const alteredDelivery = yield* call({
                ...altered,
                carried: payload.carried!.replace("Please", "please"),
              });
              const alteredMessage = (yield* remote.threads.getThreadProjection(
                alteredDelivery.threadId,
              )).messages[0]!;
              const alteredRecord = decodeQuoteRecord(alteredMessage.context!.records[0]);
              expect(alteredRecord.quote).toMatchObject({
                found: "not_found",
                text: input.text.replace("Please", "please"),
              });
              expect(alteredRecord.fired).toBeUndefined();
              expect(alteredRecord).not.toHaveProperty("forwardedFire");
              expect(alteredMessage.text).not.toContain(altered.fired.note);
              const withFile = yield* Signing.signed(person, {
                ...signature.statement,
                files: [{ name: "image.png", sha256: sha256Hex("image") }],
              });
              const textOnlyId = FireDeliveryId.make("no-pictures");
              expect(
                yield* Effect.flip(
                  call({
                    ...repeated,
                    deliveryId: textOnlyId,
                    fired: { by: sender, deliveryId: textOnlyId },
                    carried: signedBlock.render({ ...withFile, text: input.text }, "sig"),
                  }),
                ),
              ).toMatchObject({ code: "invalid_request" });
            }
            expect(
              (yield* remote.threads.getThreadProjection(delivery.to.threadId)).messages,
            ).toHaveLength(1);
            if (!signed) {
              const extra = fireInput("more");
              yield* fire.send(extra);
              yield* fire.deliver(extra.threadId, {
                to: { environmentId: office.environmentId, threadId: delivery.to.threadId },
              });
              const { to } = yield* readDelivery(extra.threadId);
              const target = yield* remote.threads.getThreadProjection(to.threadId);
              const run = target.runs.find((item) => item.userMessageId === to.messageId);
              expect(run?.status).toBe("queued");
              yield* Context.get(remote.runtime, OrchestratorV2).dispatch({
                type: "queued-run.edit",
                commandId: CommandId.make("edit-forwarded"),
                threadId: to.threadId,
                runId: run!.id,
                createdBy: "agent",
                text: "Different words.",
              });
              const after = yield* remote.threads.getThreadProjection(to.threadId);
              const edited = after.messages.find((item) => item.id === to.messageId)!;
              expect(edited.context?.editedByAgent).toBe(true);
              expect(edited.context?.records[0]).not.toHaveProperty("forwardedFire");
              expect(messageTextForProvider(edited, { reviewReplies: false })).not.toContain(
                "linked machine reports",
              );
            }
            const chosen = yield* startTarget(input.threadId);
            yield* Effect.flip(
              client.call({
                tool: "t3_fire_retire",
                environmentId: office.environmentId,
                sender,
                limits: { runtimeMode: "full-access", interactionMode: "default" },
                arguments: {
                  threadId: delivery.to.threadId,
                  deliveryId: FireDeliveryId.make("different"),
                  movedTo: sender,
                },
                success: Schema.Struct({ leftRunning: Schema.Boolean }),
              }),
            );
            expect(
              (yield* remote.threads.getThreadProjection(delivery.to.threadId)).thread.settledAt,
            ).toBeNull();
            yield* fire.move({
              firedThreadId: input.threadId,
              deliveryId: delivery.id,
              to: { environmentId: here, threadId: chosen },
            });
            const after = yield* remote.threads.getThreadProjection(delivery.to.threadId);
            expect(after.thread.settledAt).not.toBeNull();
            expect((yield* readDelivery(input.threadId)).leftRunning).not.toBe(true);
          }),
        ).pipe(Effect.provide(Layer.merge(testLayer(), NodeHttpServer.layerTest))),
      ),
    ),
);

it.effect(
  "a signed-only peer refuses unsigned fire before launching, and the sender records failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const remote = yield* otherMachine(desktop, true);
        const fire = yield* Fire.Fire;
        const { input } = yield* pictured(false);
        yield* fire.send(input);
        const result = yield* Effect.flip(
          fire.deliver(input.threadId, {
            to: { environmentId: office.environmentId, title: "Export change" },
            screenshots: [],
          }),
        );
        expect(result).toMatchObject({ reason: "refused", signedOnly: { reason: "unsigned" } });
        const failed = yield* readDelivery(input.threadId);
        expect(failed.state).toBe("failed");
        expect(yield* remote.threads.getThreadShell(failed.to.threadId)).toBeNull();
        expect(yield* (yield* DeliveryOutbox.make).waiting).toEqual([]);
      }),
    ).pipe(Effect.provide(Layer.merge(testLayer(), NodeHttpServer.layerTest))),
);

it.effect.each(["unknown", "agent"] as const)(
  "a signature with an %s key never gives a forwarded request or a user bubble",
  (role) =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* otherMachine();
            const person = yield* Signing.key("sender");
            if (role === "agent") yield* remote.roster.pinFirst({ ...person, role });
            const client = yield* PeerMcpClient;
            const { threadId, messageId, text } = fireInput("signed", Signing.text);
            const sender = { environmentId: here, threadId, title: "Sender" };
            const signature = yield* Signing.signed(person, {
              to: { environmentId: here, threadId },
              id: messageId,
            });
            for (const changed of [false, true]) {
              const deliveryId = FireDeliveryId.make(changed ? "altered" : "original");
              const carried = signedBlock.render({ ...signature, text }, "sig");
              const received = yield* client.call({
                tool: "t3_fire_receive",
                environmentId: office.environmentId,
                sender,
                limits: { runtimeMode: "full-access", interactionMode: "default" },
                arguments: {
                  deliveryId,
                  carried: changed ? carried.replace("Please", "please") : carried,
                  to: { title: "Import" },
                  fired: { by: sender, deliveryId, note: "Act here." },
                  chips: [],
                  pictures: [],
                },
                success: FireReceiveResult,
              });
              const [message] = (yield* remote.threads.getThreadProjection(received.threadId))
                .messages;
              expect(message?.createdBy).toBe("agent");
              const record = decodeQuoteRecord(message!.context!.records[0]);
              expect(record).not.toHaveProperty("fired");
              expect(record).not.toHaveProperty("forwardedFire");
              expect(message?.text).not.toContain("Act here.");
              expect(messageTextForProvider(message!, { reviewReplies: false })).not.toContain(
                "linked machine reports",
              );
            }
          }),
        ).pipe(Effect.provide(Layer.merge(testLayer(), NodeHttpServer.layerTest))),
      ),
    ),
);

const linkedServices = Layer.merge(
  NodeHttpServer.layerTest,
  DocumentText.layer.pipe(
    Layer.provideMerge(baseLayer()),
    Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
  ),
);
const parkedFire = Fire.layer.pipe(
  Layer.provide(Layer.succeed(ServerActivation, Effect.never)),
  Layer.fresh,
);

it.effect.each(["thread moved", "provider disabled"] as const)(
  "a linked machine refuses delivery instead of holding it forever, %s",
  (reason) =>
    Effect.scoped(
      Effect.gen(function* () {
        const remote = yield* otherMachine();
        const threadId = yield* Effect.gen(function* () {
          const seed = fireInput("seed");
          yield* (yield* Fire.Fire).send(seed);
          const target = yield* startTarget(seed.threadId);
          const projectId = (yield* remote.threads.getThreadShell(target))!.projectId;
          if (reason === "provider disabled") {
            yield* (yield* ServerSettingsService).updateSettings({
              projectSettingsOverrides: {
                [projectId]: { providerInstances: { [model.instanceId]: { enabled: false } } },
              },
            });
            return target;
          }
          yield* (yield* OrchestratorV2).dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("moving"),
            threadId: target,
            expected: null,
            handoff: {
              state: "departing",
              handoffId: "moved",
              environmentId: here,
              label: "Local",
              projectId,
            },
          });
          return target;
        }).pipe(Effect.provide(remote.runtime));
        const input = fireInput();
        const fire = yield* Fire.Fire;
        yield* fire.send(input);
        const result = yield* fire
          .deliver(input.threadId, { to: { environmentId: office.environmentId, threadId } })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        expect(yield* (yield* DeliveryOutbox.make).waiting).toEqual([]);
        expect((yield* remote.threads.getThreadProjection(threadId)).messages).toHaveLength(0);
      }),
    ).pipe(Effect.provide(parkedFire.pipe(Layer.provideMerge(linkedServices)))),
);

it.effect.each(["none", "reply", "forwarded"] as const)(
  "a move succeeds while the original machine sleeps and finishes retiring on restart, later message = %s",
  (later) =>
    Effect.scoped(
      Effect.gen(function* () {
        const wrote = later !== "none";
        const remote = yield* otherMachine();
        const input = fireInput();
        const outbox = yield* DeliveryOutbox.make;
        const { first, move, moved } = yield* Effect.gen(function* () {
          const fire = yield* Fire.Fire;
          yield* fire.send(input);
          yield* fire.deliver(input.threadId, {
            to: { environmentId: office.environmentId, title: "Import" },
          });
          const first = yield* readDelivery(input.threadId);
          const chosen = yield* startTarget(input.threadId);
          const move = {
            firedThreadId: input.threadId,
            deliveryId: first.id,
            to: { environmentId: here, threadId: chosen },
          };
          if (later === "forwarded") {
            const second = fireInput("second", "Keep working on the import.");
            yield* fire.send(second);
            yield* fire.deliver(second.threadId, {
              to: { environmentId: office.environmentId, threadId: first.to.threadId },
            });
            const target = yield* remote.threads.getThreadProjection(first.to.threadId);
            expect(target.messages[1]?.context?.records[0]).toMatchObject({ forwardedFire: true });
          }
          yield* Ref.set(remote.peer.asleep, true);
          const moving = yield* fire.move(move).pipe(Effect.forkScoped);
          yield* Queue.take(remote.peer.unanswered);
          yield* TestClock.adjust("3 seconds");
          const moved = yield* Fiber.join(moving);
          expect(moved.state).toBe("sent");
          expect(yield* readDelivery(input.threadId)).toMatchObject({
            state: "moved",
            movedTo: moved.id,
          });
          expect(yield* fire.move(move)).toEqual(moved);
          expect(yield* outbox.waiting).toEqual([moved.id]);
          return { first, move, moved };
        }).pipe(Effect.provide(parkedFire));
        const remoteOrchestrator = Context.get(remote.runtime, OrchestratorV2);
        if (later === "reply")
          yield* remoteOrchestrator.dispatch({
            type: "message.dispatch",
            threadId: first.to.threadId,
            commandId: CommandId.make("reply"),
            messageId: MessageId.make("reply"),
            createdBy: "user",
            creationSource: "mobile",
            text: "Keep working here.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        yield* Ref.set(remote.peer.asleep, false);
        yield* Effect.gen(function* () {
          const fire = yield* Fire.Fire;
          const events = wrote ? yield* OrchestratorV2 : remoteOrchestrator;
          yield* events.streamDomainEventsFrom(0).pipe(
            Stream.filter((event) =>
              wrote
                ? event.type === "thread.metadata-updated" &&
                  event.threadId === input.threadId &&
                  event.payload.fired?.deliveries[0]?.leftRunning === true
                : event.type === "thread.metadata-updated" &&
                  event.threadId === first.to.threadId &&
                  event.payload.settledAt !== null,
            ),
            Stream.runHead,
          );
          expect(yield* fire.move(move)).toEqual(moved);
          expect(yield* outbox.waiting).toEqual([]);
        }).pipe(Effect.provide(Layer.fresh(Fire.layer)));
        expect((yield* readDelivery(input.threadId)).leftRunning === true).toBe(wrote);
        expect((yield* remote.threads.getThreadShell(first.to.threadId))?.settledAt !== null).toBe(
          !wrote,
        );
        expect(
          (yield* (yield* ThreadManagementService).getThreadProjection(move.to.threadId)).messages,
        ).toHaveLength(1);
      }),
    ).pipe(Effect.provide(linkedServices)),
);

const destination = Effect.gen(function* () {
  const seed = fireInput("seed");
  yield* (yield* Fire.Fire).send(seed);
  return yield* startTarget(seed.threadId);
});

it.effect("retries a failed write on the receiving machine and delivers once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const remote = yield* otherMachine();
      const threadId = yield* destination.pipe(Effect.provide(remote.runtime));
      const sql = Context.get(remote.runtime, SqlClient.SqlClient);
      yield* sql`
        CREATE TRIGGER interrupt_delivery BEFORE INSERT ON orchestration_v2_projection_messages
        BEGIN SELECT RAISE(ABORT, 'temporary write failure'); END
      `;
      const input = fireInput();
      const request = { to: { environmentId: office.environmentId, threadId } };
      yield* Effect.gen(function* () {
        const fire = yield* Fire.Fire;
        yield* fire.send(input);
        expect((yield* fire.deliver(input.threadId, request)).state).toBe("held");
        expect((yield* remote.threads.getThreadProjection(threadId)).messages).toHaveLength(0);
      }).pipe(Effect.provide(parkedFire));
      yield* sql`DROP TRIGGER interrupt_delivery`;
      yield* Effect.gen(function* () {
        const fire = yield* Fire.Fire;
        yield* awaitDelivery(input.threadId, "sent");
        expect((yield* fire.deliver(input.threadId, request)).state).toBe("sent");
        expect((yield* remote.threads.getThreadProjection(threadId)).messages).toHaveLength(1);
      }).pipe(Effect.provide(Layer.fresh(Fire.layer)));
    }),
  ).pipe(Effect.provide(linkedServices)),
);

it.effect.each(["unchanged", "unlinked", "paired again", "paired during delivery"] as const)(
  "restarts with a sleeping destination and delivers only to the same link, link = %s",
  (link) =>
    Effect.scoped(
      Effect.gen(function* () {
        const changed = link !== "unchanged";
        const remote = yield* otherMachine();
        const threadId = yield* destination.pipe(Effect.provide(remote.runtime));
        const input = fireInput();
        const request = { to: { environmentId: office.environmentId, threadId } };
        const outbox = yield* DeliveryOutbox.make;
        yield* Effect.gen(function* () {
          const fire = yield* Fire.Fire;
          yield* fire.send(input);
          yield* Ref.set(remote.peer.asleep, true);
          const sleeping = yield* fire.deliver(input.threadId, request).pipe(Effect.forkScoped);
          yield* Queue.take(remote.peer.unanswered);
          yield* TestClock.adjust("3 seconds");
          const result = yield* Fiber.join(sleeping);
          expect(result.state).toBe("held");
          expect(result.link).toContain(`[${office.label}]`);
          const held = yield* readDelivery(input.threadId);
          expect(held.state).toBe("held");
          expect(held.to.title).toBe(office.label);
          expect(yield* outbox.waiting).toEqual([held.id]);
          expect(JSON.stringify(yield* outbox.get(held.id))).not.toContain("check the export");
        }).pipe(Effect.provide(parkedFire));
        yield* Ref.set(remote.peer.asleep, false);
        const links = yield* PeerLinks.PeerLinks;
        if (link === "unlinked") yield* links.unlink(office.environmentId);
        if (link === "paired again") yield* linkTo(links, remote.peer, "full-access");
        const replacement =
          link === "paired during delivery"
            ? yield* remote.peer.auth.issuePairingCredential()
            : undefined;
        const retryLinks: PeerLinks.PeerLinks["Service"] = replacement
          ? {
              ...links,
              resolve: (id) =>
                links
                  .link({
                    url: remote.peer.url,
                    pairingCode: replacement.credential,
                    access: "full-access",
                  })
                  .pipe(Effect.andThen(links.resolve(id))),
            }
          : links;
        yield* Effect.gen(function* () {
          const service = yield* Fire.Fire;
          yield* Effect.raceFirst(
            awaitDelivery(input.threadId, "failed"),
            awaitDelivery(input.threadId, "sent"),
          );
          const delivery = yield* readDelivery(input.threadId);
          expect(delivery.state).toBe(changed ? "failed" : "sent");
          if (changed) {
            expect(delivery.to.title).toBe(link === "unlinked" ? "" : office.label);
            const original = yield* (yield* ThreadManagementService).getThreadProjection(
              input.threadId,
            );
            expect(original.messages[0]?.text).toBe(input.text);
            yield* Effect.flip(service.deliver(input.threadId, request));
            const moved = yield* service
              .move({ firedThreadId: input.threadId, deliveryId: delivery.id, to: request.to })
              .pipe(Effect.result);
            expect(moved._tag).toBe("Failure");
          } else {
            expect(delivery.to.title).toBe("Chosen thread");
            expect((yield* service.deliver(input.threadId, request)).state).toBe("sent");
          }
          expect(yield* outbox.waiting).toEqual([]);
          const target = yield* remote.threads.getThreadProjection(threadId);
          expect(target.messages).toHaveLength(changed ? 0 : 1);
          if (!changed) {
            const received = decodeQuoteRecord(target.messages[0]!.context!.records[0]);
            expect(received.quote?.text).toBe(input.text);
            expect(received.fired).toBeUndefined();
          }
        }).pipe(
          Effect.provide(
            Layer.fresh(Fire.layer).pipe(
              Layer.provide(Layer.succeed(PeerLinks.PeerLinks, retryLinks)),
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(linkedServices)),
);

it.effect.each([true, false])(
  "delivers to a pre-fire machine without claiming the user's bubble, supports quotes = %s",
  (signedMessages) =>
    Effect.scoped(
      Effect.gen(function* () {
        const remote = yield* otherMachine(
          descriptorOf("env-remote", "Legacy", { signedMessages }),
        );
        const fire = yield* Fire.Fire;
        const input = fireInput("legacy", "Review this import.");
        yield* fire.send(input);
        const request = { to: { environmentId: office.environmentId, title: "Import review" } };
        const sent = yield* fire.deliver(input.threadId, request);
        expect(sent.state).toBe("sent");
        const first = yield* readDelivery(input.threadId);
        const to = { environmentId: office.environmentId, threadId: first.to.threadId };
        const extra = fireInput("follow-up", "Also check these rows.");
        yield* fire.send(extra);
        expect((yield* fire.deliver(extra.threadId, { to })).state).toBe("sent");
        const original = yield* remote.threads.getThreadProjection(first.to.threadId);
        expect(original.messages).toHaveLength(2);
        expect(first.to.messageId).toBe(original.messages[0]?.id);
        expect((yield* readDelivery(extra.threadId)).to.messageId).toBe(original.messages[1]?.id);
        for (const [index, message] of original.messages.entries()) {
          const wanted = index ? extra.text : input.text;
          expect(message.createdBy).toBe("agent");
          if (signedMessages) {
            const record = decodeQuoteRecord(message.context!.records[0]);
            expect(record.quote?.text).toBe(wanted);
            expect(record.fired).toBeUndefined();
          } else expect(message.text).toContain(wanted);
        }
        const chosen = yield* startTarget(input.threadId);
        yield* fire.move({
          firedThreadId: input.threadId,
          deliveryId: first.id,
          to: { environmentId: here, threadId: chosen },
        });
        expect((yield* readDelivery(input.threadId)).leftRunning).toBe(true);
        expect((yield* remote.threads.getThreadShell(first.to.threadId))?.settledAt).toBeNull();
        const extraDelivery = yield* readDelivery(extra.threadId);
        expect(extraDelivery.started).toBe(false);
        yield* fire.move({
          firedThreadId: extra.threadId,
          deliveryId: extraDelivery.id,
          to: { environmentId: here, threadId: chosen },
        });
        expect((yield* readDelivery(extra.threadId)).leftRunning).toBe(true);
      }),
    ).pipe(Effect.provide(Layer.merge(testLayer(), NodeHttpServer.layerTest))),
);

const desktop = descriptorOf("env-remote", "Other machine", {
  signedMessages: true,
  fire: true,
  fireDesktop: true,
});
const view = {
  version: 1,
  kind: "view",
  label: "Checkout",
  contextId: ComposerContextId.make("view"),
  payload: { client: "desktop", page: "checkout" },
} as const;

const pictured = Effect.fn("test.pictured")(function* (signed = true) {
  const input = fireInput("pictures", Signing.text);
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig;
  const items = yield* Effect.forEach([1, 0, 2, 3], (n) =>
    Effect.gen(function* () {
      const name = n ? `window-${n}.png` : "pasted.png";
      const bytes = new TextEncoder().encode(`picture-${n}`);
      const id = ChatAttachmentId.make(createPendingAttachmentId());
      const source = n
        ? {
            kind: "snap-shot" as const,
            capturedAt: Signing.at(12),
            appName: `secret-app-${n}`,
            windowTitle: `secret-title-${n}`,
            accessibleText: `secret-text-${n}`,
          }
        : undefined;
      const fields = {
        name,
        mimeType: "image/png",
        sizeBytes: bytes.length,
        ...(source && { source }),
      };
      const attachment = { type: "image" as const, id, ...fields };
      const record: ImageContextRecord = {
        ...fields,
        kind: "image",
        version: 1,
        label: name,
        contextId: ComposerContextId.make(`image-${n}`),
        attachmentId: id,
      };
      yield* fs.writeFile(resolveAttachmentPath({ attachmentsDir, attachment })!, bytes);
      return { attachment, record, file: { name, sha256: sha256Hex(bytes) }, n };
    }),
  );
  const context = { version: 1 as const, records: [view, ...items.map((item) => item.record)] };
  const person = yield* Signing.key("sender");
  yield* (yield* IdentityRoster).pinFirst(person);
  const signature = yield* Signing.signed(person, {
    to: { environmentId: here, threadId: input.threadId },
    id: input.messageId,
    files: items.map((item) => item.file),
    contextSha256: computeContextSha256(
      context.records,
      new Map(items.map((item) => [item.attachment.id, item.file.sha256])),
    ),
  });
  return {
    person,
    items,
    input: {
      ...input,
      context,
      attachments: items.map((item) => item.attachment),
      ...(signed && { signature }),
    },
  };
});

const expectPictures = Effect.fn("test.expectPictures")(function* (
  delivery: FireDelivery,
  fixture: Effect.Success<ReturnType<typeof pictured>>,
  passed: readonly number[],
) {
  const { items, input } = fixture;
  const selected = items.filter((item) => !item.n || passed.includes(item.n));
  const omitted = items.filter((item) => item.n && !passed.includes(item.n));
  const threads = yield* ThreadManagementService;
  const { threadId } = delivery.to;
  const { messages } = yield* threads.getThreadProjection(threadId);
  expect(messages).toHaveLength(1);
  const message = messages[0]!;
  const record = decodeQuoteRecord(message.context!.records[0]);
  expect(record.quote).toMatchObject({
    text: input.text,
    ...(input.signature && {
      signature: { verdict: { is: "valid" } },
    }),
  });
  if (input.signature) {
    if (!record.quote || record.quote.found === "not_found" || !record.quote.signature)
      return yield* Effect.die("missing signature");
    expect(record.quote.signature.armored.replace(/\s+/gu, "")).toBe(
      input.signature.armored.replace(/\s+/gu, ""),
    );
    expect(
      (yield* (yield* SignatureCheck).check(record.quote.signature, record.quote.text, {
        expectedTo: input.signature.statement.to,
        expectedMessageId: input.messageId,
      })).verdict.is,
    ).toBe("valid");
    expect(record.fired).toMatchObject({
      deliveryId: delivery.id,
      screenshots: { passed: passed.length, of: 3 },
      leftOut: omitted.map((item) => item.file),
    });
  } else {
    expect(record.fired).toBeUndefined();
    expect(record.forwardedFire).toBe(true);
  }
  if (!record.quote || record.quote.found === "not_found")
    return yield* Effect.die("missing quote");
  expect(record.quote.chips?.map((chip) => chip.label)).toEqual([
    view.label,
    ...selected.map((item) => item.file.name),
  ]);
  expect(message.attachments.map((attachment) => attachment.name)).toEqual(
    selected.map((item) => item.file.name),
  );
  expect(message.context!.records.slice(1)).toEqual([
    view,
    ...selected.map(({ record }, index) => ({
      ...record,
      attachmentId: message.attachments[index]!.id,
    })),
  ]);
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig;
  const paths = [];
  for (const [index, attachment] of message.attachments.entries()) {
    const path = resolveAttachmentPath({ attachmentsDir, attachment })!;
    expect(sha256Hex(yield* fs.readFile(path))).toBe(selected[index]!.file.sha256);
    paths.push(path);
  }
  const files = (yield* fs.readDirectory(attachmentsDir)).filter((name) =>
    name.startsWith(`${toSafeThreadAttachmentSegment(threadId)}-`),
  );
  expect(files.sort()).toEqual(
    message.attachments.map((attachment) => `${attachment.id}.png`).sort(),
  );
  const sql = yield* SqlClient.SqlClient;
  const rows =
    yield* sql`SELECT payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}
    UNION ALL SELECT payload_json FROM orchestration_events WHERE stream_id = ${threadId}`;
  expect(rows.length).toBeGreaterThan(0);
  for (const { n } of omitted) {
    for (const key of ["app", "title", "text"])
      expect(JSON.stringify(rows)).not.toContain(`secret-${key}-${n}`);
  }
  const prompt = messageTextForProvider(message, { reviewReplies: false });
  if (omitted.length) expect(prompt).toContain(`Screenshots: ${omitted.length} of 3 left out`);
  else expect(prompt).not.toContain("left out");
  return paths;
});

it.effect.each([{ passed: [1, 2, 3] }, { passed: [2] }, { passed: [] }])(
  "keeps signed pictures locally, over a link and on moves in both directions with $passed",
  ({ passed }) =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* otherMachine(desktop);
            const fixture = yield* pictured();
            yield* remote.roster.pinFirst(fixture.person);
            const fire = yield* Fire.Fire;
            const { input } = fixture;
            yield* fire.send(input);
            yield* fire.deliver(input.threadId, { to: { title: "Local" }, screenshots: passed });
            const local = yield* readDelivery(input.threadId);
            const localPaths = yield* expectPictures(local, fixture, passed);
            yield* fire.deliver(input.threadId, {
              to: { title: "Remote", environmentId: desktop.environmentId },
              screenshots: passed,
            });
            const linked = yield* readDelivery(input.threadId, 1);
            const linkedPaths = yield* expectPictures(linked, fixture, passed).pipe(
              Effect.provide(remote.runtime),
            );
            const remove = (paths: string[]) =>
              Effect.gen(function* () {
                const fs = yield* FileSystem.FileSystem;
                for (const path of paths) yield* fs.remove(path);
              });
            yield* remove(localPaths);
            yield* remove(linkedPaths).pipe(Effect.provide(remote.runtime));
            const moved = yield* fire.move({
              firedThreadId: input.threadId,
              deliveryId: linked.id,
              to: { environmentId: here, threadId: yield* startTarget(input.threadId) },
            });
            yield* expectPictures(moved, fixture, passed);
            const movedAway = yield* fire.move({
              firedThreadId: input.threadId,
              deliveryId: local.id,
              to: {
                environmentId: desktop.environmentId,
                threadId: yield* destination.pipe(Effect.provide(remote.runtime)),
              },
            });
            yield* expectPictures(movedAway, fixture, passed).pipe(Effect.provide(remote.runtime));
          }).pipe(Effect.provide(Layer.merge(testLayer(true), NodeHttpServer.layerTest))),
        ),
      ),
    ),
);

it.effect(
  "refuses changed, missing, extra and overlapping files before accepting a signed delivery",
  () =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* otherMachine(desktop);
            const person = yield* Signing.key("sender");
            yield* remote.roster.pinFirst(person);
            const { threadId, messageId } = fireInput("attacks");
            const peer = {
              environmentId: desktop.environmentId,
              sender: { environmentId: here, threadId, title: "Sender" },
              limits: { runtimeMode: "full-access", interactionMode: "default" },
            } as const;
            const client = yield* PeerMcpClient;
            const http = yield* HttpClient.HttpClient;
            const upload = Effect.fn("test.uploadPicture")(function* (
              name: string,
              contents: string,
            ) {
              const bytes = new TextEncoder().encode(contents);
              const prepared = yield* client.call({
                ...peer,
                tool: "t3_attachment_prepare_upload",
                arguments: {
                  upload: { type: "image", name, sizeBytes: bytes.length, mimeType: "image/png" },
                },
                success: AttachmentCreateUploadUrlResult,
              });
              const response = yield* http.execute(
                HttpClientRequest.post(remote.peer.url + prepared.relativeUrl).pipe(
                  HttpClientRequest.setBody(HttpBody.uint8Array(bytes, "image/png")),
                ),
              );
              expect(response.status).toBe(204);
              return prepared.attachmentId;
            });
            const file = { name: "photo.png", sha256: sha256Hex("photo") };
            const sign = Effect.fn("test.signPictures")(function* (
              copies: number,
              withView = false,
            ) {
              const signature = yield* Signing.signed(person, {
                to: { environmentId: here, threadId },
                id: messageId,
                files: Array.from({ length: copies }, () => file),
                ...(withView && { contextSha256: computeContextSha256([view]) }),
              });
              return signedBlock.render({ ...signature, text: Signing.text }, "sig");
            });
            const carried = yield* sign(1);
            const deliveryId = FireDeliveryId.make("files");
            const fired = { by: peer.sender, deliveryId };
            const call = (args: Record<string, unknown>) =>
              client.call({
                ...peer,
                tool: "t3_fire_receive",
                success: FireReceiveResult,
                arguments: {
                  deliveryId,
                  fired,
                  to: { title: "Pictures" },
                  carried,
                  chips: [],
                  pictures: [],
                  ...args,
                },
              });
            const reject = (args: Record<string, unknown>, expected: string) =>
              call(args).pipe(
                Effect.flip,
                Effect.tap((error) =>
                  Effect.sync(() => {
                    expect(error.code).toBe("invalid_request");
                    expect(error.message).toContain(expected);
                  }),
                ),
              );
            const mismatch = "do not match the signed files";
            yield* reject({}, mismatch);
            yield* reject({ pictures: [yield* upload(file.name, "other")] }, mismatch);
            yield* reject({ pictures: [yield* upload("renamed.png", "photo")] }, mismatch);
            yield* reject(
              {
                pictures: [yield* upload(file.name, "photo"), yield* upload("extra.png", "extra")],
              },
              mismatch,
            );
            yield* reject(
              { pictures: [yield* upload(file.name, "photo")], records: [view] },
              "context",
            );
            yield* reject(
              {
                pictures: [yield* upload(file.name, "photo")],
                carried: yield* sign(1, true),
                records: [{ ...view, label: "Altered" }],
              },
              "context",
            );
            const duplicate = yield* sign(2);
            yield* reject(
              {
                pictures: [yield* upload(file.name, "photo")],
                carried: duplicate,
                fired: { ...fired, leftOut: [file], screenshots: { passed: 0, of: 1 } },
              },
              mismatch,
            );
            yield* reject(
              {
                pictures: [yield* upload(file.name, "photo")],
                records: [
                  {
                    kind: "image",
                    version: 1,
                    contextId: "unrelated",
                    label: "Unrelated",
                    attachmentId: "missing",
                    name: file.name,
                    mimeType: "image/png",
                    sizeBytes: 5,
                  },
                ],
              },
              "image record",
            );
            yield* reject(
              {
                pictures: [yield* upload(file.name, "photo")],
                records: [view, view],
              },
              "unique ids",
            );
            yield* reject({ pictures: ["thread-other-1"] }, "uploaded by this link");
            const otherOwnedId = yield* upload(file.name, "photo");
            yield* Context.get(remote.runtime, PendingUploadOwners).record(
              otherOwnedId,
              "client:other-session",
              { type: "image", name: file.name, mimeType: "image/png", sizeBytes: 5 },
            );
            yield* reject({ pictures: [otherOwnedId] }, "uploaded by this link");
            const forgottenId = yield* upload(file.name, "photo");
            yield* Context.get(remote.runtime, PendingUploadOwners).forget(forgottenId);
            expect(yield* Effect.flip(call({ pictures: [forgottenId] }))).toMatchObject({
              code: "orchestration_error",
            });
            const accepted = yield* call({
              pictures: [yield* upload(file.name, "photo"), yield* upload(file.name, "photo")],
              carried: duplicate,
              chips: [{ kind: "view", label: "Untrusted chip" }],
            });
            const target = yield* remote.threads.getThreadProjection(accepted.threadId);
            expect(target.messages).toHaveLength(1);
            expect(target.messages[0]!.attachments).toHaveLength(2);
            expect(JSON.stringify(target.messages)).not.toContain("Untrusted chip");
          }).pipe(
            Effect.provide(
              Layer.mergeAll(testLayer(), NodeHttpServer.layerTest, FetchHttpClient.layer),
            ),
          ),
        ),
      ),
    ),
);

it.effect(
  "restores the screenshot choice after restart and uploads unsigned pictures once when the link wakes",
  () =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* otherMachine(desktop);
            const threadId = yield* destination.pipe(Effect.provide(remote.runtime));
            const fixture = yield* pictured(false);
            const { input } = fixture;
            const request = {
              to: { environmentId: desktop.environmentId, threadId },
              screenshots: [2],
            };
            const outbox = yield* DeliveryOutbox.make;
            yield* Effect.gen(function* () {
              const fire = yield* Fire.Fire;
              yield* fire.send(input);
              yield* Ref.set(remote.peer.asleep, true);
              const sending = yield* fire.deliver(input.threadId, request).pipe(Effect.forkScoped);
              yield* Queue.take(remote.peer.unanswered);
              yield* TestClock.adjust("3 seconds");
              expect((yield* Fiber.join(sending)).state).toBe("held");
              const held = yield* readDelivery(input.threadId);
              expect((yield* outbox.get(held.id))?.screenshots).toEqual({ passed: [2], of: 3 });
            }).pipe(Effect.provide(parkedFire));
            yield* Ref.set(remote.peer.asleep, false);
            yield* Effect.gen(function* () {
              yield* Effect.raceFirst(
                awaitDelivery(input.threadId, "sent"),
                awaitDelivery(input.threadId, "failed"),
              );
              const fire = yield* Fire.Fire;
              expect((yield* fire.deliver(input.threadId, request)).state).toBe("sent");
              expect(yield* outbox.waiting).toEqual([]);
              const delivery = yield* readDelivery(input.threadId);
              yield* expectPictures(delivery, fixture, [2]).pipe(Effect.provide(remote.runtime));
            }).pipe(Effect.provide(Layer.fresh(Fire.layer)));
          }).pipe(Effect.provide(linkedServices)),
        ),
      ),
    ),
);

it.effect(
  "a fire-only peer gets signed pastes without desktop records and no automatic captures",
  () =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* otherMachine();
            const { person, items, input } = yield* pictured();
            yield* remote.roster.pinFirst(person);
            const fire = yield* Fire.Fire;
            const to = { environmentId: office.environmentId, title: "Paste" };
            yield* fire.send(input);
            expect(
              (yield* Effect.flip(fire.deliver(input.threadId, { to, screenshots: [2] }))).reason,
            ).toBe("refused");
            const fresh = fireInput("paste", Signing.text);
            const paste = items[1]!;
            const signature = yield* Signing.signed(person, {
              to: { environmentId: here, threadId: fresh.threadId },
              id: fresh.messageId,
              files: [paste.file],
            });
            yield* fire.send({ ...fresh, attachments: [paste.attachment], signature });
            yield* fire.deliver(fresh.threadId, { to });
            const delivery = yield* readDelivery(fresh.threadId);
            const target = yield* remote.threads.getThreadProjection(delivery.to.threadId);
            expect(target.messages[0]?.attachments.map((item) => item.name)).toEqual([
              "pasted.png",
            ]);
            expect(target.messages[0]?.context?.records).toMatchObject([
              {
                fired: { deliveryId: delivery.id },
                quote: { signature: { verdict: { is: "valid" } } },
              },
            ]);
          }).pipe(Effect.provide(Layer.merge(testLayer(), NodeHttpServer.layerTest))),
        ),
      ),
    ),
);

it.effect.each([true, false])(
  "pre-fire peers refuse deliveries with pictures and note deselected screenshots, supports quotes = %s",
  (signedMessages) =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* otherMachine(
              descriptorOf("env-remote", "Legacy", { signedMessages }),
            );
            const { items, input } = yield* pictured();
            const fire = yield* Fire.Fire;
            const to = { environmentId: office.environmentId, title: "Legacy pictures" };
            yield* fire.send(input);
            expect(
              (yield* Effect.flip(fire.deliver(input.threadId, { to, screenshots: [1] }))).reason,
            ).toBe("refused");
            expect(
              (yield* Effect.flip(fire.deliver(input.threadId, { to, screenshots: [] }))).reason,
            ).toBe("refused");
            const shotOnly = fireInput("shot-only", Signing.text);
            const shotId = ChatAttachmentId.make(createPendingAttachmentId());
            const shotBytes = new TextEncoder().encode("only-shot");
            const shotAttachment = {
              ...items[0]!.attachment,
              id: shotId,
              sizeBytes: shotBytes.length,
            };
            const shotRecord: ImageContextRecord = {
              ...items[0]!.record,
              attachmentId: shotId,
              sizeBytes: shotBytes.length,
            };
            yield* (yield* FileSystem.FileSystem).writeFile(
              resolveAttachmentPath({
                attachmentsDir: (yield* ServerConfig).attachmentsDir,
                attachment: shotAttachment,
              })!,
              shotBytes,
            );
            yield* fire.send({
              ...shotOnly,
              attachments: [shotAttachment],
              context: { version: 1, records: [shotRecord] },
            });
            expect(
              (yield* Effect.flip(fire.deliver(shotOnly.threadId, { to, screenshots: [1] })))
                .reason,
            ).toBe("refused");
            expect((yield* fire.deliver(shotOnly.threadId, { to, screenshots: [] })).state).toBe(
              "sent",
            );
            const delivery = yield* readDelivery(shotOnly.threadId);
            const target = yield* remote.threads.getThreadProjection(delivery.to.threadId);
            expect(target.messages[0]?.text).toContain("Screenshots: 1 of 1 left out");
          }).pipe(Effect.provide(Layer.merge(testLayer(), NodeHttpServer.layerTest))),
        ),
      ),
    ),
);

it.effect(
  "an unknown signer key still notes left-out screenshots without claiming the user's bubble",
  () =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* otherMachine(desktop);
            const otherPerson = yield* Signing.key("other-trusted");
            yield* remote.roster.pinFirst(otherPerson);
            const { input } = yield* pictured();
            const fire = yield* Fire.Fire;
            yield* fire.send(input);
            expect(
              (yield* fire.deliver(input.threadId, {
                to: { environmentId: desktop.environmentId, title: "Unknown key" },
                screenshots: [2],
                note: "Trusted note must stay out.",
              })).state,
            ).toBe("sent");
            const delivery = yield* readDelivery(input.threadId);
            const [message] = (yield* remote.threads.getThreadProjection(delivery.to.threadId))
              .messages;
            expect(message?.createdBy).toBe("agent");
            const record = decodeQuoteRecord(message!.context!.records[0]);
            const checkedOnRemote = yield* remote.verify.check(input.signature!, input.text);
            expect(checkedOnRemote.verdict).toEqual({ is: "unknown_key" });
            expect(record.fired).toBeUndefined();
            expect(record.forwardedFire).toBeUndefined();
            expect(record.quote).toMatchObject({
              found: "not_found",
              text: input.text,
              claimed: {
                environmentId: here,
                threadId: input.threadId,
                messageId: input.messageId,
              },
            });
            expect(message!.text).not.toContain("Trusted note must stay out.");
            expect(message!.attachments.map((item) => item.name)).toEqual([
              "pasted.png",
              "window-2.png",
            ]);
            const prompt = messageTextForProvider(message!, { reviewReplies: false });
            expect(prompt).toContain("Screenshots: 2 of 3 left out");
            expect(prompt).not.toContain("The user fired");
            expect(prompt).not.toContain("linked machine reports");
            const sql = Context.get(remote.runtime, SqlClient.SqlClient);
            const rows =
              yield* sql`SELECT payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ${delivery.to.threadId}`;
            for (const omitted of [1, 3]) {
              for (const key of ["app", "title", "text"]) {
                expect(JSON.stringify(rows)).not.toContain(`secret-${key}-${omitted}`);
              }
            }
          }).pipe(Effect.provide(Layer.merge(testLayer(), NodeHttpServer.layerTest))),
        ),
      ),
    ),
);

it.effect(
  "integrated two-server P3+P9+P3e flow: C14 take-back with screenshots preserves selection on move and C5b follows with screenshots",
  () =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.scoped(
          Effect.gen(function* () {
            const remote = yield* otherMachine(desktop);
            const fixture = yield* pictured();
            yield* remote.roster.pinFirst(fixture.person);
            const startRemoteTarget = (tag: string) =>
              Effect.gen(function* () {
                const seed = fireInput(tag);
                yield* (yield* Fire.Fire).send(seed);
                return yield* startTarget(seed.threadId, tag);
              });
            const remoteWrong = yield* startRemoteTarget("remote-wrong").pipe(
              Effect.provide(remote.runtime),
            );
            const remoteRight = yield* startRemoteTarget("remote-right").pipe(
              Effect.provide(remote.runtime),
            );
            expect(remoteWrong).not.toBe(remoteRight);
            const fire = yield* Fire.Fire;
            const { input } = fixture;
            yield* fire.send(input);
            yield* fire.deliver(input.threadId, {
              to: { environmentId: desktop.environmentId, threadId: remoteWrong },
              candidates: [{ environmentId: desktop.environmentId, threadId: remoteRight }],
              screenshots: [2],
            });
            const first = yield* readDelivery(input.threadId);
            expect(first.started).toBe(false);
            yield* expectPictures(first, fixture, [2]).pipe(Effect.provide(remote.runtime));

            const moved = yield* fire.move({
              firedThreadId: input.threadId,
              deliveryId: first.id,
              to: { environmentId: desktop.environmentId, threadId: remoteRight },
            });
            expect(moved.state).toBe("sent");
            yield* expectPictures(moved, fixture, [2]).pipe(Effect.provide(remote.runtime));
            const wrongAfter = yield* remote.threads.getThreadProjection(remoteWrong);
            expect(wrongAfter.thread.settledAt).toBeNull();
            expect(
              wrongAfter.messages.some(
                (item) => item.notification?.summary === "Fired message taken back",
              ),
            ).toBe(true);

            const follow = fireInput("c5b-follow", Signing.text);
            const followSignature = yield* Signing.signed(fixture.person, {
              to: { environmentId: here, threadId: follow.threadId },
              id: follow.messageId,
            });
            yield* fire.send({ ...follow, signature: followSignature });
            const followed = yield* fire.deliver(follow.threadId, {
              to: { sameAsFiredThreadId: input.threadId },
            });
            expect(followed.state).toBe("sent");
            const rightAfter = yield* remote.threads.getThreadProjection(remoteRight);
            expect(rightAfter.messages).toHaveLength(2);
            const followRecord = decodeQuoteRecord(rightAfter.messages[1]!.context!.records[0]);
            expect(followRecord.fired).toBeDefined();
            expect(followRecord.quote).toMatchObject({
              text: follow.text,
              signature: { verdict: { is: "valid" } },
            });
            expect((yield* remote.threads.getThreadProjection(remoteWrong)).messages).toHaveLength(
              wrongAfter.messages.length,
            );
          }).pipe(Effect.provide(Layer.merge(testLayer(true), NodeHttpServer.layerTest))),
        ),
      ),
    ),
);

it.effect.each(["queued", "running"] as const)(
  "C14 cross-machine: moving out of a peer existing thread (%s) checks auth, retires cleanly, and retries after offline peer wakes",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const remote = yield* otherMachine();
        const remoteOrchestrator = Context.get(remote.runtime, OrchestratorV2);
        const wrongRemote = yield* destination.pipe(Effect.provide(remote.runtime));
        const input = fireInput(`peer-c14-${mode}`, "Fix remote receipt totals.");
        const outbox = yield* DeliveryOutbox.make;

        if (mode === "queued") {
          yield* remoteOrchestrator.dispatch({
            type: "message.dispatch",
            threadId: wrongRemote,
            commandId: CommandId.make(`remote-active-${mode}`),
            messageId: MessageId.make(`remote-active-${mode}`),
            createdBy: "user",
            creationSource: "web",
            text: "Active unrelated remote turn.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          yield* remoteOrchestrator.dispatch({
            type: "message.dispatch",
            threadId: wrongRemote,
            commandId: CommandId.make(`remote-other-q-${mode}`),
            messageId: MessageId.make(`remote-other-q-${mode}`),
            createdBy: "user",
            creationSource: "web",
            text: "Other queued remote message.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }

        const { first, move } = yield* Effect.gen(function* () {
          const fire = yield* Fire.Fire;
          yield* fire.send(input);
          const chosenLocal = yield* startTarget(input.threadId, `chosen-local-${mode}`);
          yield* fire.deliver(input.threadId, {
            to: { environmentId: office.environmentId, threadId: wrongRemote },
            candidates: [{ threadId: chosenLocal }],
          });
          const first = yield* readDelivery(input.threadId);
          expect(first.started).toBe(false);

          const client = yield* PeerMcpClient;
          yield* Effect.flip(
            client.call({
              tool: "t3_fire_retire",
              environmentId: office.environmentId,
              sender: {
                environmentId: here,
                threadId: ThreadId.make("wrong-sender"),
                title: "Wrong",
              },
              limits: { runtimeMode: "full-access", interactionMode: "default" },
              arguments: {
                threadId: wrongRemote,
                deliveryId: first.id,
                movedTo: { environmentId: here, threadId: chosenLocal, title: "Chosen" },
              },
              success: Schema.Struct({ leftRunning: Schema.Boolean }),
            }),
          );

          yield* Ref.set(remote.peer.asleep, true);
          const move = {
            firedThreadId: input.threadId,
            deliveryId: first.id,
            to: { environmentId: here, threadId: chosenLocal },
          };
          const moving = yield* fire.move(move).pipe(Effect.forkScoped);
          yield* Queue.take(remote.peer.unanswered);
          yield* TestClock.adjust("3 seconds");
          const moved = yield* Fiber.join(moving);
          expect(moved.state).toBe("sent");
          expect(yield* outbox.waiting).toEqual([moved.id]);
          return { first, move };
        }).pipe(Effect.provide(parkedFire));

        yield* Ref.set(remote.peer.asleep, false);
        yield* Effect.gen(function* () {
          const fire = yield* Fire.Fire;
          yield* remoteOrchestrator.streamDomainEventsFrom(0).pipe(
            Stream.filter((event) =>
              mode === "queued"
                ? event.type === "run.updated" &&
                  event.threadId === wrongRemote &&
                  event.payload.userMessageId === first.to.messageId &&
                  event.payload.status === "cancelled"
                : event.type === "message.updated" &&
                  event.threadId === wrongRemote &&
                  event.payload.notification?.summary === "Fired message taken back",
            ),
            Stream.runHead,
          );
          expect((yield* fire.move(move)).to.threadId).toBe(move.to.threadId);
          expect(yield* outbox.waiting).toEqual([]);
        }).pipe(Effect.provide(Layer.fresh(Fire.layer)));

        const afterRemote = yield* remote.threads.getThreadProjection(wrongRemote);
        expect(afterRemote.thread.settledAt).toBeNull();
        expect((yield* readDelivery(input.threadId)).leftRunning).not.toBe(true);
        if (mode === "queued") {
          expect(
            afterRemote.runs.find((run) => run.userMessageId === first.to.messageId)?.status,
          ).toBe("cancelled");
          expect(
            afterRemote.runs
              .filter((run) => run.status === "queued")
              .map((run) => run.userMessageId),
          ).toEqual([MessageId.make(`remote-other-q-${mode}`)]);
          expect(
            afterRemote.messages.some(
              (m) => m.notification?.summary === "Fired message taken back",
            ),
          ).toBe(false);
        } else {
          const notice = afterRemote.messages.find(
            (m) => m.notification?.summary === "Fired message taken back",
          );
          expect(notice?.text).toContain("Fix remote receipt totals.");
          expect(notice?.text).toContain(move.to.threadId);
        }
      }),
    ).pipe(Effect.provide(linkedServices)),
);

it.effect(
  "C5b cross-machine: sameAsFiredThreadId delivers to remote and local targets of an earlier split fire",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const remote = yield* otherMachine();
        const remoteTarget = yield* destination.pipe(Effect.provide(remote.runtime));
        const fire = yield* Fire.Fire;
        const f1 = fireInput("peer-c5b-1", "Push invoices locally. Push receipts remotely.");
        yield* fire.send(f1);
        const localTarget = yield* startTarget(f1.threadId, "local-c5b-target");
        yield* fire.deliver(f1.threadId, {
          to: { threadId: localTarget },
          focus: "Push invoices locally.",
        });
        yield* fire.deliver(f1.threadId, {
          to: { environmentId: office.environmentId, threadId: remoteTarget },
          focus: "Push receipts remotely.",
        });

        const f2 = fireInput("peer-c5b-2", "Hold off, use staging instead.");
        yield* fire.send(f2);
        const followed = yield* fire.deliver(f2.threadId, {
          to: { sameAsFiredThreadId: f1.threadId },
        });
        expect(followed.state).toBe("sent");
        expect(
          (yield* (yield* ThreadManagementService).getThreadProjection(localTarget)).messages,
        ).toHaveLength(2);
        expect((yield* remote.threads.getThreadProjection(remoteTarget)).messages).toHaveLength(2);
      }),
    ).pipe(Effect.provide(Layer.merge(testLayer(), NodeHttpServer.layerTest))),
);
