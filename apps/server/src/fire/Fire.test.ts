import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ComposerContextId,
  type ImageContextRecord,
  withMessageSenderNote,
  CommandId,
  EventId,
  FireDeliverResult,
  FireDeliveryId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  type FireInput,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { computeContextSha256, sha256Hex } from "@t3tools/shared/signedText";
import { ServerConfig } from "../config.ts";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { IdentityRoster } from "../identity/IdentityRoster.ts";
import * as Signing from "../identity/signing.testkit.ts";
import { SignatureCheck } from "../identity/SignatureCheck.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as Fire from "./Fire.ts";
import * as DeliveryOutbox from "./DeliveryOutbox.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { ServerActivation } from "../serverActivation.ts";
import {
  here,
  baseLayer,
  awaitDelivery,
  model,
  router,
  testLayer,
  fireInput,
  startTarget,
  readDelivery,
  decodeQuoteRecord,
} from "./Fire.testkit.ts";

const decodeDeliveryResult = Schema.decodeUnknownEffect(FireDeliverResult);

it.effect(
  "replays a fire and a delivery once, preserving the original bytes and the user's date",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const threads = yield* ThreadManagementService;
      const input = fireInput();
      const sent = yield* Effect.all([fire.send(input), fire.send(input)], {
        concurrency: "unbounded",
      });
      expect(sent.map((r) => r.resumed).sort()).toEqual([false, true]);
      const { thread, messages, turnItems } = yield* threads.getThreadProjection(input.threadId);
      expect(thread).toMatchObject({
        title: "Please check the export. Keep this line.",
        modelSelection: router,
        fired: { messageId: input.messageId, firedAt: input.firedAt, deliveries: [] },
      });
      expect(messages).toMatchObject([
        { id: input.messageId, text: input.text, fired: true, createdBy: "user" },
      ]);
      expect(turnItems.find((item) => item.type === "user_message")).toMatchObject({ fired: true });
      const target = {
        to: { title: "Exports" },
        focus: "check the export",
        note: "Found no match.",
      };
      const first = yield* fire.deliver(input.threadId, target);
      expect(first.state).toBe("sent");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE orchestration_v2_projection_threads SET payload_json = json_set(
          payload_json, '$.fired.deliveries[0].leftOut', json('true'),
          '$.fired.deliveries[0].screenshots', json('[]')
        ) WHERE thread_id = ${input.threadId}
      `;
      expect(yield* decodeDeliveryResult({ ...first, show: true })).toMatchObject(first);
      expect(yield* fire.deliver(input.threadId, target)).toEqual(first);
      const updated = yield* threads.getThreadShell(input.threadId);
      expect(updated?.fired?.deliveries).toHaveLength(1);
      const delivery = updated!.fired!.deliveries[0]!;
      const result = yield* threads.getThreadProjection(delivery.to.threadId);
      expect(result.thread.fired).toBeUndefined();
      expect(result.thread.modelSelection).toEqual(model);
      expect(result.messages).toMatchObject([
        {
          createdBy: "agent",
          senderThreadId: input.threadId,
          context: {
            records: [
              {
                kind: "quote",
                fired: {
                  by: { threadId: input.threadId, environmentId: here },
                  deliveryId: delivery.id,
                  note: target.note,
                },
                quote: {
                  text: input.text,
                  sentAt: input.firedAt,
                  clientSurface: "mobile",
                  focus: target.focus,
                },
              },
            ],
          },
        },
      ]);
    }).pipe(Effect.provide(testLayer())),
);

it.effect("admits signed Fire view context and rejects a different view on replay", () =>
  Signing.clock(13).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const person = yield* Signing.key("sender");
        yield* (yield* IdentityRoster).pinFirst(person);
        const input = fireInput("signed-view", Signing.text);
        const view = {
          version: 1,
          kind: "view",
          contextId: ComposerContextId.make("fire-view"),
          label: "View",
          payload: { title: "Train" },
        } as const;
        const context = { version: 1, records: [view] } as const;
        const signature = yield* Signing.signed(person, {
          to: { environmentId: here, threadId: input.threadId },
          id: input.messageId,
          contextSha256: computeContextSha256(context.records),
        });
        const fire = yield* Fire.Fire;
        const note = { ...input, signature, context };
        expect((yield* fire.send(note)).resumed).toBe(false);
        const { messages } = yield* (yield* ThreadManagementService).getThreadProjection(
          input.threadId,
        );
        expect(messages[0]?.signature?.verdict.is).toBe("valid");
        expect(messages[0]?.context?.records).toEqual([view]);
        expect((yield* fire.send(note)).resumed).toBe(true);
        const changed = { ...view, payload: { title: "Bus" } };
        expect(
          yield* Effect.flip(fire.send({ ...note, context: { version: 1, records: [changed] } })),
        ).toMatchObject({ reason: "refused" });
      }).pipe(Effect.provide(testLayer(true))),
    ),
  ),
);

it.effect("the signed-only setting returns the same rejection as ordinary intake", () =>
  Effect.gen(function* () {
    const fire = yield* Fire.Fire;
    const input = fireInput();
    expect(yield* Effect.flip(fire.send(input))).toMatchObject({
      signedOnly: { reason: "unsigned" },
    });
    expect(yield* (yield* ThreadManagementService).getThreadShell(input.threadId)).toBeNull();
  }).pipe(Effect.provide(testLayer(true))),
);

const deliverToNew = Effect.fn("test.deliverToNew")(function* (input: FireInput) {
  const fire = yield* Fire.Fire;
  yield* fire.send(input);
  const threadId = yield* startTarget(input.threadId);
  yield* fire.deliver(input.threadId, {
    to: { title: "Uncertain export" },
    candidates: [{ threadId }],
  });
  const first = yield* readDelivery(input.threadId);
  expect(first.candidates).toEqual([{ environmentId: here, threadId, title: "Chosen thread" }]);
  return {
    first,
    move: {
      firedThreadId: input.threadId,
      deliveryId: first.id,
      to: { environmentId: here, threadId },
    },
  };
});

const say = Effect.fn("test.say")(function* (threadId: ThreadId) {
  yield* (yield* OrchestratorV2).dispatch({
    type: "message.dispatch",
    threadId,
    commandId: CommandId.make("user-wrote"),
    messageId: MessageId.make("reply"),
    createdBy: "user",
    creationSource: "mobile",
    text: "Keep working here.",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
  });
});

it.effect.each(["none", "reply", "fire"] as const)(
  "moves once without removing files, later user message = %s",
  (later) =>
    Effect.gen(function* () {
      const wrote = later !== "none";
      const input = fireInput();
      const threads = yield* ThreadManagementService;
      const fire = yield* Fire.Fire;
      const { first, move } = yield* deliverToNew(input);
      const previousId = first.to.threadId;
      const filesystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const previous = yield* threads.getThreadProjection(previousId);
      const file = path.join(previous.thread.worktreePath!, "work.txt");
      yield* filesystem.writeFileString(file, "Uncommitted work.");
      if (later === "reply") yield* say(previousId);
      if (later === "fire") {
        const next = fireInput("second", "And check the totals.");
        yield* fire.send(next);
        yield* fire.deliver(next.threadId, { to: { threadId: previousId } });
        expect((yield* readDelivery(next.threadId)).state).toBe("sent");
      }
      const [moved, again] = yield* Effect.all([fire.move(move), fire.move(move)], {
        concurrency: "unbounded",
      });
      expect(moved).toEqual(again);
      expect(moved.to.threadId).toBe(move.to.threadId);
      expect(moved.state).toBe("sent");
      const chosen = yield* threads.getThreadProjection(move.to.threadId);
      expect(chosen.messages).toMatchObject([
        {
          context: { records: [{ quote: { text: input.text }, fired: { deliveryId: moved.id } }] },
        },
      ]);
      const from = yield* readDelivery(input.threadId);
      expect(from).toMatchObject({ state: "moved", movedTo: moved.id });
      expect(from.leftRunning === true).toBe(wrote);
      const after = yield* threads.getThreadProjection(previousId);
      expect(after.thread.deletedAt).toBeNull();
      expect(after.thread.settledAt !== null).toBe(!wrote);
      if (wrote) {
        expect((yield* threads.getThreadShell(previousId))?.activeRunId).toBe(previous.runs[0]!.id);
        expect(after.runs[1]?.status).toBe("queued");
      } else {
        expect(after.runs[0]?.status).toMatch(/cancelled|interrupted/);
        expect(after.turnItems).toContainEqual(
          expect.objectContaining({
            type: "system_notice",
            message: expect.stringContaining(move.to.threadId),
          }),
        );
      }
      expect(yield* filesystem.readFileString(file)).toBe("Uncommitted work.");
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "a signed message verifies after delivery and move, including with an unknown field on the fired quote",
  () =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const person = yield* Signing.key("sender");
          yield* (yield* IdentityRoster).pinFirst(person);
          const input = fireInput("signed", Signing.text);
          const signature = yield* Signing.signed(person, {
            to: { environmentId: here, threadId: input.threadId },
            id: input.messageId,
          });
          const { first, move } = yield* deliverToNew({ ...input, signature });
          const second = yield* (yield* Fire.Fire).move(move);
          const verify = yield* SignatureCheck;
          const threads = yield* ThreadManagementService;
          for (const delivery of [first, second]) {
            const projection = yield* threads.getThreadProjection(delivery.to.threadId);
            const stored = projection.messages[0]!.context!.records[0]!;
            const { fired, quote } = decodeQuoteRecord({
              ...stored,
              futureField: "future",
              fired: { ...decodeQuoteRecord(stored).fired, futureField: true },
            });
            expect(fired?.deliveryId).toBe(delivery.id);
            expect(quote?.text).toBe(input.text);
            if (!quote || quote.found === "not_found" || !quote.signature)
              return yield* Effect.die("missing signature");
            expect(quote.signature.armored).toBe(signature.armored);
            expect(
              (yield* verify.check(quote.signature, quote.text, {
                expectedTo: signature.statement.to,
                expectedMessageId: input.messageId,
              })).verdict.is,
            ).toBe("valid");
          }
        }).pipe(Effect.provide(testLayer(true))),
      ),
    ),
);

it.effect.each(["user_input", "command"] as const)(
  "preserves a pending %s and strips the mark on an agent edit",
  (kind) =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const threads = yield* ThreadManagementService;
      const input = fireInput();
      yield* fire.send(input);
      const threadId = yield* startTarget(input.threadId);
      yield* say(threadId);
      const run = (yield* threads.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make("waiting");
      yield* (yield* EventSinkV2).write({
        events: [
          {
            id: EventId.make("await-answer"),
            type: "runtime-request.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: NodeId.make(run.rootNodeId!),
              kind,
              status: "pending",
              nativeRequestRef: null,
              providerTurnId: null,
              createdAt: now,
              resolvedAt: null,
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("session"),
              },
            },
          },
        ],
      });
      yield* fire.deliver(input.threadId, { to: { threadId } });
      const result = yield* threads.getThreadProjection(threadId);
      expect(result.runtimeRequests).toMatchObject([{ id: requestId, status: "pending" }]);
      const delivery = yield* readDelivery(input.threadId);
      const queued = result.runs.find((item) => item.userMessageId === delivery.to.messageId);
      expect(queued?.status).toBe("queued");
      yield* (yield* OrchestratorV2).dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("agent-edit"),
        threadId,
        runId: queued!.id,
        createdBy: "agent",
        text: "Different text",
      });
      const edited = yield* threads.getThreadProjection(threadId);
      const message = edited.messages.find((item) => item.id === delivery.to.messageId);
      const item = edited.turnItems.find(
        (entry) => entry.type === "user_message" && entry.messageId === delivery.to.messageId,
      );
      expect(message).toBeDefined();
      expect(item !== undefined).toBe(
        result.turnItems.some(
          (entry) => entry.type === "user_message" && entry.messageId === delivery.to.messageId,
        ),
      );
      for (const row of item ? [message, item] : [message]) {
        expect(row).toMatchObject({ text: "Different text", context: { editedByAgent: true } });
        expect(JSON.stringify(row)).not.toContain('"fired"');
      }
    }).pipe(Effect.provide(testLayer())),
);

it.effect("refuses files, reused ids with other words and routing to another fire", () =>
  Effect.gen(function* () {
    const fire = yield* Fire.Fire;
    const input = fireInput();
    const attachment = {
      type: "file" as const,
      id: ChatAttachmentId.make("file"),
      name: "memo.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
    };
    expect(
      (yield* Effect.flip(fire.send({ ...input, attachments: [attachment] }))).detail,
    ).toContain("only accepts text");
    expect(yield* (yield* ThreadManagementService).getThreadShell(input.threadId)).toBeNull();
    yield* fire.send(input);
    yield* Effect.flip(fire.send({ ...input, text: "Someone else's message" }));
    const another = fireInput("another");
    yield* fire.send(another);
    expect(
      (yield* Effect.flip(fire.deliver(input.threadId, { to: { threadId: another.threadId } })))
        .reason,
    ).toBe("refused");
    expect(
      (yield* (yield* ThreadManagementService).getThreadProjection(another.threadId)).messages,
    ).toHaveLength(1);
    const chosen = yield* startTarget(input.threadId);
    expect((yield* Effect.flip(fire.deliver(chosen, { to: { title: "New" } }))).reason).toBe(
      "refused",
    );
  }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "the server default routes slash commands as words and lets a person follow up normally",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const threads = yield* ThreadManagementService;
      for (const text of ["/logout", "/goal update", "/compact"]) {
        const input = fireInput(text.slice(1).split(" ")[0], text);
        yield* fire.send(input);
        const result = yield* threads.getThreadProjection(input.threadId);
        expect(result.thread.modelSelection).toEqual(model);
        expect(result.messages).toMatchObject([{ text, fired: true }]);
        expect(result.runs).toHaveLength(1);
        const prompt = withMessageSenderNote(result.messages[0]!, text);
        expect(prompt).toContain("t3_fire_deliver");
        expect(prompt.endsWith(text)).toBe(true);
      }
    }).pipe(Effect.provide(testLayer(false, undefined, false))),
);

it.effect.each(["after-accept", "before-retire", "after-retire"] as const)(
  "recovers a signed move after a restart at %s",
  (point) =>
    Signing.clock(13).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService;
          const orchestrator = yield* OrchestratorV2;
          const outbox = yield* DeliveryOutbox.make;
          const person = yield* Signing.key("sender");
          yield* (yield* IdentityRoster).pinFirst(person);
          const input = fireInput("signed", Signing.text);
          const signature = yield* Signing.signed(person, {
            to: { environmentId: here, threadId: input.threadId },
            id: input.messageId,
          });
          const { first, move } = yield* deliverToNew({ ...input, signature }).pipe(
            Effect.provide(Layer.fresh(Fire.layer)),
          );
          const crash = Effect.die("simulated server exit");
          const interrupted = Fire.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ServerActivation, Effect.never),
                Layer.succeed(ThreadManagementService, {
                  ...threads,
                  sendToThread: (request) =>
                    point === "after-accept"
                      ? threads.sendToThread(request).pipe(Effect.andThen(crash))
                      : threads.sendToThread(request),
                }),
                Layer.succeed(OrchestratorV2, {
                  ...orchestrator,
                  dispatch: (command) =>
                    command.type !== "thread.fire.retire"
                      ? orchestrator.dispatch(command)
                      : point === "before-retire"
                        ? crash
                        : orchestrator.dispatch(command).pipe(Effect.andThen(crash)),
                }),
              ),
            ),
            Layer.fresh,
          );
          const exit = yield* Fire.Fire.pipe(
            Effect.flatMap((service) => service.move(move)),
            Effect.exit,
            Effect.provide(interrupted),
          );
          expect(exit._tag).toBe("Failure");
          const [id] = yield* outbox.waiting;
          expect(id).toBeDefined();
          const pending = yield* outbox.get(id!);
          expect(pending?.replaces).toBe(first.id);
          expect(pending?.received === undefined).toBe(point === "after-accept");
          expect((yield* threads.getThreadProjection(move.to.threadId)).messages).toHaveLength(1);
          expect((yield* threads.getThreadShell(first.to.threadId))?.settledAt !== null).toBe(
            point === "after-retire",
          );
          const second = yield* startTarget(input.threadId, "second");
          yield* Effect.gen(function* () {
            const fire = yield* Fire.Fire;
            const refused = yield* Effect.flip(
              fire.move({ ...move, to: { ...move.to, threadId: second } }),
            );
            expect(refused.reason).toBe("refused");
          }).pipe(
            Effect.provide(
              Fire.layer.pipe(
                Layer.provide(Layer.succeed(ServerActivation, Effect.never)),
                Layer.fresh,
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const fire = yield* Fire.Fire;
            yield* awaitDelivery(input.threadId, "moved");
            const result = yield* fire.move(move);
            expect(result.id).toBe(id);
            expect((yield* readDelivery(input.threadId)).movedTo).toBe(id);
            expect(yield* outbox.waiting).toEqual([]);
          }).pipe(Effect.provide(Layer.fresh(Fire.layer)));
          expect((yield* threads.getThreadShell(first.to.threadId))?.settledAt).not.toBeNull();
          expect((yield* threads.getThreadProjection(second)).messages).toHaveLength(0);
          const target = yield* threads.getThreadProjection(move.to.threadId);
          expect(target.messages).toHaveLength(1);
          const record = decodeQuoteRecord(target.messages[0]!.context!.records[0]);
          expect(record.quote).toMatchObject({
            text: input.text,
            signature: { armored: signature.armored, verdict: { is: "valid" } },
          });
          expect(record.fired?.deliveryId).toBe(id);
        }).pipe(Effect.provide(DocumentText.layer.pipe(Layer.provideMerge(baseLayer(true))))),
      ),
    ),
);

const upload = Effect.fn("test.fireUpload")(function* (name: string, appName?: string) {
  const id = ChatAttachmentId.make(createPendingAttachmentId()!);
  const bytes = new TextEncoder().encode(name);
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  yield* (yield* FileSystem.FileSystem).writeFile(
    path.join(config.attachmentsDir, `${id}.png`),
    bytes,
  );
  const fields = { name, sizeBytes: bytes.length, mimeType: "image/png" };
  const record: ImageContextRecord = {
    ...fields,
    kind: "image",
    contextId: ComposerContextId.make(id),
    attachmentId: id,
    version: 1,
    label: name,
    ...(appName && {
      source: { kind: "snap-shot", appName, capturedAt: Signing.at(12), windowTitle: name },
    }),
  };
  return {
    attachment: { ...fields, type: "image" as const, id },
    record,
    sha256: sha256Hex(bytes),
  };
});

it.effect("verifies desktop images and opaque view data after claiming the upload", () =>
  Signing.clock(13).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const person = yield* Signing.key("sender");
        yield* (yield* IdentityRoster).pinFirst(person);
        const input = fireInput("desktop", Signing.text);
        const { attachment, record, sha256 } = yield* upload("checkout.png", "WebStorm");
        const view = {
          version: 1,
          kind: "view",
          contextId: ComposerContextId.make("view"),
          label: "Checkout",
          payload: { client: "desktop", future: { flags: [1, false] } },
        } as const;
        const context = { version: 1 as const, records: [view, record] };
        const signature = yield* Signing.signed(person, {
          to: { environmentId: here, threadId: input.threadId },
          id: input.messageId,
          files: [{ name: attachment.name, sha256 }],
          contextSha256: computeContextSha256(context.records, { [attachment.id]: sha256 }),
        });
        const fire = yield* Fire.Fire;
        const request = {
          ...input,
          signature,
          clientSurface: "desktop" as const,
          attachments: [attachment],
        };
        expect(
          yield* Effect.flip(
            fire.send({
              ...request,
              context: { ...context, records: [{ ...view, payload: {} }, record] },
            }),
          ),
        ).toMatchObject({
          signedOnly: { reason: "bad_signature", problem: "context_changed" },
        });
        yield* fire.send({ ...request, context });
        const { messages } = yield* (yield* ThreadManagementService).getThreadProjection(
          input.threadId,
        );
        const message = messages[0]!;
        expect(message.attachments[0]!.id).not.toBe(attachment.id);
        expect(message).toMatchObject({
          clientSurface: "desktop",
          creationSource: "web",
          signature: { verdict: { is: "valid" } },
          context: { records: [view, { ...record, attachmentId: message.attachments[0]!.id }] },
        });
      }).pipe(Effect.provide(testLayer(true))),
    ),
  ),
);

it.effect(
  "numbers only matched captures in attachment order and stores each subject's selection",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const input = fireInput();
      const first = yield* upload("Orders] history", "Safari");
      const paste = yield* upload("Pasted");
      const last = yield* upload("checkout.ts", "WebStorm");
      for (const badRecord of [
        {
          kind: "mention" as const,
          version: 1 as const,
          label: "readme",
          contextId: ComposerContextId.make("mention"),
          path: "README.md",
        },
        {
          kind: "quote" as const,
          version: 1 as const,
          label: "quote",
          contextId: ComposerContextId.make("quote"),
          request: { messageId: MessageId.make("elsewhere") },
          forwardedFire: true as const,
          fired: {
            by: { environmentId: here, threadId: input.threadId, title: "Pretend" },
            deliveryId: FireDeliveryId.make("fake"),
          },
        },
      ]) {
        expect(
          (yield* Effect.flip(
            fire.send({
              ...input,
              context: { version: 1, records: [badRecord] },
            }),
          )).reason,
        ).toBe("refused");
      }
      yield* fire.send({
        ...input,
        attachments: [first.attachment, paste.attachment, last.attachment],
        context: {
          version: 1,
          editedByAgent: true,
          records: [
            last.record,
            paste.record,
            first.record,
            { ...last.record, contextId: ComposerContextId.make("other"), attachmentId: "missing" },
          ],
        },
      });
      const { messages } = yield* (yield* ThreadManagementService).getThreadProjection(
        input.threadId,
      );
      const message = messages[0]!;
      expect(message.clientSurface).toBe("mobile");
      const prompt = withMessageSenderNote(message, input.text);
      expect(prompt).toContain(
        '1 "Safari, Orders history" (image 1). 2 "WebStorm, checkout.ts" (image 3)',
      );
      expect(prompt).not.toContain("(image 2)");
      expect(prompt).not.toContain('3 "WebStorm');
      const to = { title: "Order history" };
      for (const screenshots of [undefined, [0], [1, 1], [3], [1.5]]) {
        expect((yield* Effect.flip(fire.deliver(input.threadId, { to, screenshots }))).reason).toBe(
          "refused",
        );
      }
      yield* fire.deliver(input.threadId, {
        to,
        focus: "check the export",
        screenshots: [2],
        show: "beside",
      });
      const sent = yield* readDelivery(input.threadId);
      expect(sent).toMatchObject({
        screenshots: { passed: [2], of: 2 },
        show: "beside",
      });
      yield* fire.deliver(input.threadId, {
        to,
        focus: "Keep this line.",
        screenshots: [],
        show: "main",
      });
      expect(yield* readDelivery(input.threadId, 1)).toMatchObject({
        screenshots: { passed: [], of: 2 },
        show: "main",
      });
      const moved = yield* fire.move({
        firedThreadId: input.threadId,
        deliveryId: sent.id,
        to: { environmentId: here, threadId: yield* startTarget(input.threadId) },
      });
      expect(moved.screenshots).toEqual(sent.screenshots);
      expect(moved.show).toBeUndefined();
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "C14: moving out of an existing thread cancels a queued delivery without disturbing active or other queued runs",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const threads = yield* ThreadManagementService;
      const orchestrator = yield* OrchestratorV2;
      const input = fireInput("c14-queued", "Update invoice PDF layout.");
      yield* fire.send(input);
      const wrong = yield* startTarget(input.threadId, "wrong-existing");
      const chosen = yield* startTarget(input.threadId, "chosen-existing");

      const dispatchUser = (id: string, text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          threadId: wrong,
          commandId: CommandId.make(`cmd-${id}`),
          messageId: MessageId.make(`msg-${id}`),
          createdBy: "user",
          creationSource: "web",
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      yield* dispatchUser("active", "Keep working on checkout.");
      yield* dispatchUser("before", "Unrelated queued before.");
      yield* fire.deliver(input.threadId, {
        to: { threadId: wrong },
        candidates: [{ threadId: chosen }],
      });
      yield* dispatchUser("after", "Unrelated queued after.");

      const first = yield* readDelivery(input.threadId);
      expect(first.started).toBe(false);
      const beforeMove = yield* threads.getThreadProjection(wrong);
      const activeRun = beforeMove.runs[0]!;
      const firedRun = beforeMove.runs.find((run) => run.userMessageId === first.to.messageId)!;
      expect(firedRun.status).toBe("queued");

      const moved = yield* fire.move({
        firedThreadId: input.threadId,
        deliveryId: first.id,
        to: { environmentId: here, threadId: chosen },
      });
      expect(moved.state).toBe("sent");
      expect(moved.to.threadId).toBe(chosen);
      expect((yield* threads.getThreadProjection(chosen)).messages).toMatchObject([
        {
          context: { records: [{ quote: { text: input.text }, fired: { deliveryId: moved.id } }] },
        },
      ]);

      const afterMove = yield* threads.getThreadProjection(wrong);
      expect(afterMove.thread.settledAt).toBeNull();
      expect((yield* threads.getThreadShell(wrong))?.activeRunId).toBe(activeRun.id);
      expect(afterMove.runs.find((run) => run.id === firedRun.id)?.status).toBe("cancelled");
      expect(
        afterMove.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
      ).toEqual([MessageId.make("msg-before"), MessageId.make("msg-after")]);
      expect(
        afterMove.messages.some(
          (message) => message.notification?.summary === "Fired message taken back",
        ),
      ).toBe(false);
      expect((yield* readDelivery(input.threadId)).leftRunning).not.toBe(true);
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "C14: moving out of an existing thread after delivery appends a non-interrupting take-back notice",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const threads = yield* ThreadManagementService;
      const input = fireInput("c14-running", "Change the footer color to slate.");
      yield* fire.send(input);
      const wrong = yield* startTarget(input.threadId, "wrong-running");
      const chosen = yield* startTarget(input.threadId, "chosen-running");

      yield* fire.deliver(input.threadId, {
        to: { threadId: wrong },
        candidates: [{ threadId: chosen }],
      });
      const first = yield* readDelivery(input.threadId);
      const activeRunId = (yield* threads.getThreadShell(wrong))!.activeRunId!;
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make("unrelated-approval");
      const run = (yield* threads.getThreadProjection(wrong)).runs.find(
        (r) => r.id === activeRunId,
      )!;
      yield* (yield* EventSinkV2).write({
        events: [
          {
            id: EventId.make("pending-req"),
            type: "runtime-request.updated",
            threadId: wrong,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: NodeId.make(run.rootNodeId!),
              kind: "command",
              status: "pending",
              nativeRequestRef: null,
              providerTurnId: null,
              createdAt: now,
              resolvedAt: null,
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("session"),
              },
            },
          },
        ],
      });

      const moved = yield* fire.move({
        firedThreadId: input.threadId,
        deliveryId: first.id,
        to: { environmentId: here, threadId: chosen },
      });
      expect(moved.state).toBe("sent");

      const afterMove = yield* threads.getThreadProjection(wrong);
      expect(afterMove.thread.settledAt).toBeNull();
      expect((yield* threads.getThreadShell(wrong))?.activeRunId).toBe(activeRunId);
      expect(afterMove.runtimeRequests).toMatchObject([{ id: requestId, status: "pending" }]);
      const takeBack = afterMove.messages.find(
        (message) => message.notification?.summary === "Fired message taken back",
      );
      expect(takeBack).toBeDefined();
      expect(takeBack!.createdBy).toBe("agent");
      expect(takeBack!.creationSource).toBe("server");
      expect(takeBack!.text).toContain("Change the footer color to slate.");
      expect(takeBack!.text).toContain(chosen);
      expect(takeBack!.text).toContain("Do not undo work you already did.");
      const takeBackRun = afterMove.runs.find((item) => item.userMessageId === takeBack!.id);
      expect(takeBackRun?.status).toBe("queued");
      expect((yield* readDelivery(input.threadId)).leftRunning).not.toBe(true);
    }).pipe(Effect.provide(testLayer())),
);

it.effect.each(["before-retire", "after-retire"] as const)(
  "C14: recovers existing-thread take-back idempotently after a crash at %s",
  (point) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      const orchestrator = yield* OrchestratorV2;
      const outbox = yield* DeliveryOutbox.make;
      const input = fireInput("c14-crash", "Fix tax calculation.");
      const { move, wrong } = yield* Effect.gen(function* () {
        const fire = yield* Fire.Fire;
        yield* fire.send(input);
        const wrong = yield* startTarget(input.threadId, "wrong-crash");
        const chosen = yield* startTarget(input.threadId, "chosen-crash");
        yield* fire.deliver(input.threadId, { to: { threadId: wrong } });
        const first = yield* readDelivery(input.threadId);
        return {
          first,
          wrong,
          move: {
            firedThreadId: input.threadId,
            deliveryId: first.id,
            to: { environmentId: here, threadId: chosen },
          },
        };
      }).pipe(Effect.provide(Layer.fresh(Fire.layer)));

      const crash = Effect.die("simulated exit");
      const interrupted = Fire.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ServerActivation, Effect.never),
            Layer.succeed(OrchestratorV2, {
              ...orchestrator,
              dispatch: (command) =>
                command.type !== "thread.fire.retire"
                  ? orchestrator.dispatch(command)
                  : point === "before-retire"
                    ? crash
                    : orchestrator.dispatch(command).pipe(Effect.andThen(crash)),
            }),
          ),
        ),
        Layer.fresh,
      );
      const exit = yield* Fire.Fire.pipe(
        Effect.flatMap((service) => service.move(move)),
        Effect.exit,
        Effect.provide(interrupted),
      );
      expect(exit._tag).toBe("Failure");
      expect(yield* outbox.waiting).toHaveLength(1);

      yield* Effect.gen(function* () {
        const fire = yield* Fire.Fire;
        yield* orchestrator.streamDomainEventsFrom(0).pipe(
          Stream.filter(
            (event) =>
              event.type === "message.updated" &&
              event.threadId === wrong &&
              event.payload.notification?.summary === "Fired message taken back",
          ),
          Stream.runHead,
        );
        const moved = yield* fire.move(move);
        expect(moved.to.threadId).toBe(move.to.threadId);
        expect(yield* outbox.waiting).toEqual([]);
      }).pipe(Effect.provide(Layer.fresh(Fire.layer)));

      const takeBacks = (yield* threads.getThreadProjection(wrong)).messages.filter(
        (message) => message.notification?.summary === "Fired message taken back",
      );
      expect(takeBacks).toHaveLength(1);
    }).pipe(Effect.provide(DocumentText.layer.pipe(Layer.provideMerge(baseLayer())))),
);

it.effect(
  "C6: surfaces a recently started thread before opening a second new thread, then allows confirmation or reuse",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const firstFire = fireInput("c6-first", "Fix Stripe webhook retries.");
      yield* fire.send(firstFire);
      yield* fire.deliver(firstFire.threadId, { to: { title: "Stripe webhook retries" } });
      const firstDelivery = yield* readDelivery(firstFire.threadId);

      const secondFire = fireInput("c6-second", "Also add jitter to webhook retries.");
      yield* fire.send(secondFire);
      const blocked = yield* Effect.flip(
        fire.deliver(secondFire.threadId, { to: { title: "Webhook retry jitter" } }),
      );
      expect(blocked.reason).toBe("refused");
      expect(blocked.detail).toContain("Stripe webhook retries");
      expect(blocked.detail).toContain(firstDelivery.to.threadId);
      expect(blocked.detail).toContain(firstFire.threadId);

      const confirmed = yield* fire.deliver(secondFire.threadId, {
        to: { title: "Distinct second topic" },
      });
      expect(confirmed.state).toBe("sent");

      const thirdFire = fireInput("c6-third", "Different issue but saw both candidates.");
      yield* fire.send(thirdFire);
      const secondDelivery = yield* readDelivery(secondFire.threadId);
      const withCandidates = yield* fire.deliver(thirdFire.threadId, {
        to: { title: "Third topic" },
        candidates: [
          { threadId: firstDelivery.to.threadId },
          { threadId: secondDelivery.to.threadId },
        ],
      });
      expect(withCandidates.state).toBe("sent");
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "C5b: validates sameAsFiredThreadId, follows movedTo chains, and delivers to every active target",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const threads = yield* ThreadManagementService;
      const f1 = fireInput("c5b-1", "Fix invoices and fix receipts.");
      yield* fire.send(f1);
      const tInvoices = yield* startTarget(f1.threadId, "t-invoices");
      const tReceipts = yield* startTarget(f1.threadId, "t-receipts");
      const tReceiptsMoved = yield* startTarget(f1.threadId, "t-receipts-v2");

      yield* fire.deliver(f1.threadId, { to: { threadId: tInvoices }, focus: "Fix invoices" });
      yield* fire.deliver(f1.threadId, { to: { threadId: tReceipts }, focus: "fix receipts." });
      const receiptsDelivery = yield* readDelivery(f1.threadId, 1);
      yield* fire.move({
        firedThreadId: f1.threadId,
        deliveryId: receiptsDelivery.id,
        to: { environmentId: here, threadId: tReceiptsMoved },
      });

      const f2 = fireInput("c5b-2", "Actually make that staging.");
      yield* fire.send(f2);

      expect(
        (yield* Effect.flip(
          fire.deliver(f2.threadId, { to: { sameAsFiredThreadId: f2.threadId } }),
        )).reason,
      ).toBe("refused");
      expect(
        (yield* Effect.flip(
          fire.deliver(f2.threadId, { to: { sameAsFiredThreadId: ThreadId.make("no-such") } }),
        )).reason,
      ).toBe("not-found");
      expect(
        (yield* Effect.flip(fire.deliver(f2.threadId, { to: { sameAsFiredThreadId: tInvoices } })))
          .reason,
      ).toBe("refused");
      expect(
        (yield* Effect.flip(
          fire.deliver(f2.threadId, {
            to: { sameAsFiredThreadId: f1.threadId },
            candidates: [{ threadId: tInvoices }],
          }),
        )).reason,
      ).toBe("refused");

      const followed = yield* fire.deliver(f2.threadId, {
        to: { sameAsFiredThreadId: f1.threadId },
      });
      expect(followed.state).toBe("sent");
      expect((yield* threads.getThreadProjection(tInvoices)).messages).toHaveLength(2);
      expect((yield* threads.getThreadProjection(tReceiptsMoved)).messages).toHaveLength(2);
      expect(
        (yield* threads.getThreadProjection(tReceipts)).messages.some((m) =>
          m.context?.records.some(
            (r) => r.kind === "quote" && "quote" in r && r.quote?.text === f2.text,
          ),
        ),
      ).toBe(false);
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "C5b: waits inline while earlier fire places, rejects cycles, and fails cleanly on zero deliveries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* OrchestratorV2;
        const subscribed = yield* Queue.unbounded<void>();
        const observedFire = Layer.fresh(Fire.layer).pipe(
          Layer.provide(
            Layer.succeed(OrchestratorV2, {
              ...orchestrator,
              streamDomainEvents: Stream.fromEffect(Queue.offer(subscribed, undefined)).pipe(
                Stream.flatMap(() => orchestrator.streamDomainEvents),
              ),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const fire = yield* Fire.Fire;
          const threads = yield* ThreadManagementService;
          const outbox = yield* DeliveryOutbox.make;
          const f1 = fireInput("c5b-wait-1", "Deploy billing worker to prod.");
          const f2 = fireInput("c5b-wait-2", "Make that staging.");
          yield* fire.send(f1);
          yield* fire.send(f2);
          const target = yield* startTarget(f1.threadId, "c5b-target");

          const waiting = yield* fire
            .deliver(f2.threadId, { to: { sameAsFiredThreadId: f1.threadId } })
            .pipe(Effect.forkScoped);
          yield* Queue.take(subscribed);

          expect(
            (yield* Effect.flip(
              fire.deliver(f1.threadId, { to: { sameAsFiredThreadId: f2.threadId } }),
            )).reason,
          ).toBe("refused");

          yield* fire.deliver(f1.threadId, { to: { threadId: target } });
          const result = yield* Fiber.join(waiting);
          expect(result.state).toBe("sent");
          expect((yield* threads.getThreadProjection(target)).messages).toHaveLength(2);

          const f3 = fireInput("c5b-empty-1", "Empty fire.");
          const f4 = fireInput("c5b-empty-2", "Correction to empty fire.");
          yield* fire.send(f3);
          yield* fire.send(f4);
          const waitingEmpty = yield* fire
            .deliver(f4.threadId, { to: { sameAsFiredThreadId: f3.threadId } })
            .pipe(Effect.forkScoped);
          yield* Queue.take(subscribed);
          yield* orchestrator.dispatch({
            type: "thread.stop",
            threadId: f3.threadId,
            commandId: CommandId.make("stop-empty-f3"),
          });
          expect((yield* Effect.flip(Fiber.join(waitingEmpty))).reason).toBe("refused");
          expect(yield* outbox.waitingFollows).toEqual([]);
        }).pipe(Effect.provide(observedFire));
      }).pipe(Effect.provide(DocumentText.layer.pipe(Layer.provideMerge(baseLayer())))),
    ),
);

it.effect(
  "C5b: holds after inline wait timeout and finishes delivering across a server restart",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      const orchestrator = yield* OrchestratorV2;
      const outbox = yield* DeliveryOutbox.make;
      const f1 = fireInput("c5b-restart-1", "Ship checkout fix.");
      const f2 = fireInput("c5b-restart-2", "Wait, ship behind a flag.");
      const shortWait = Layer.succeed(Fire.FireFollowWaitConfig, { inlineMs: 100, maxMs: 60_000 });
      const subscribed = yield* Queue.unbounded<void>();
      const target = yield* Effect.gen(function* () {
        const fire = yield* Fire.Fire;
        yield* fire.send(f1);
        yield* fire.send(f2);
        const target = yield* startTarget(f1.threadId, "c5b-restart-target");
        const waiting = yield* fire
          .deliver(f2.threadId, { to: { sameAsFiredThreadId: f1.threadId } })
          .pipe(Effect.forkScoped);
        yield* Queue.take(subscribed);
        yield* TestClock.adjust("200 millis");
        const held = yield* Fiber.join(waiting);
        expect(held.state).toBe("held");
        expect((yield* readDelivery(f2.threadId)).state).toBe("held");
        expect(yield* outbox.waitingFollows).toHaveLength(1);
        return target;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.fresh(Fire.layer).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ServerActivation, Effect.never),
                Layer.succeed(OrchestratorV2, {
                  ...orchestrator,
                  streamDomainEvents: Stream.fromEffect(Queue.offer(subscribed, undefined)).pipe(
                    Stream.flatMap(() => orchestrator.streamDomainEvents),
                  ),
                }),
              ),
            ),
            Layer.provide(shortWait),
          ),
        ),
      );

      const activate = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const fire = yield* Fire.Fire;
        yield* fire.deliver(f1.threadId, { to: { threadId: target } });
        yield* Deferred.succeed(activate, undefined);
        yield* awaitDelivery(f2.threadId, "sent");
        expect(
          (yield* fire.deliver(f2.threadId, { to: { sameAsFiredThreadId: f1.threadId } })).state,
        ).toBe("sent");
        expect((yield* threads.getThreadProjection(target)).messages).toHaveLength(2);
        const f2Shell = yield* threads.getThreadShell(f2.threadId);
        expect(f2Shell?.fired?.deliveries).toHaveLength(1);
        expect(f2Shell?.fired?.deliveries[0]).toMatchObject({
          state: "sent",
          to: { threadId: target },
        });
        expect(yield* outbox.waitingFollows).toEqual([]);
      }).pipe(
        Effect.provide(
          Layer.fresh(Fire.layer).pipe(
            Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activate))),
            Layer.provide(shortWait),
          ),
        ),
      );
    }).pipe(Effect.provide(DocumentText.layer.pipe(Layer.provideMerge(baseLayer())))),
);

it.effect(
  "C14: falls back to a system_notice turn item when take-back message dispatch is refused",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const threads = yield* ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* DeliveryOutbox.make;
      const input = fireInput("c14-fallback", "Rotate webhook secret in staging.");
      yield* fire.send(input);
      const wrong = yield* startTarget(input.threadId, "wrong-fallback");
      const chosen = yield* startTarget(input.threadId, "chosen-fallback");

      yield* fire.deliver(input.threadId, { to: { threadId: wrong } });
      const first = yield* readDelivery(input.threadId);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.modelSelection.instanceId', 'removed-provider')
        WHERE thread_id = ${wrong}
      `;

      const moved = yield* fire.move({
        firedThreadId: input.threadId,
        deliveryId: first.id,
        to: { environmentId: here, threadId: chosen },
      });
      expect(moved.state).toBe("sent");
      expect(yield* outbox.waiting).toEqual([]);

      const afterMove = yield* threads.getThreadProjection(wrong);
      const notice = afterMove.turnItems.find(
        (item) => item.type === "system_notice" && item.title === "Fired message taken back",
      );
      expect(notice).toBeDefined();
      if (notice?.type === "system_notice") {
        expect(notice.message).toContain("Rotate webhook secret in staging.");
        expect(notice.message).toContain(chosen);
      }
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "C14: cancels a requeued replacement run even when an earlier run for the same fired message was cancelled",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const threads = yield* ThreadManagementService;
      const orchestrator = yield* OrchestratorV2;
      const input = fireInput("c14-requeue", "Re-run nightly export.");
      yield* fire.send(input);
      const wrong = yield* startTarget(input.threadId, "wrong-requeue");
      const chosen = yield* startTarget(input.threadId, "chosen-requeue");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        threadId: wrong,
        commandId: CommandId.make("cmd-requeue-active"),
        messageId: MessageId.make("msg-requeue-active"),
        createdBy: "user",
        creationSource: "web",
        text: "Active unrelated turn.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        threadId: wrong,
        commandId: CommandId.make("cmd-requeue-prior"),
        messageId: MessageId.make("msg-requeue-prior"),
        createdBy: "user",
        creationSource: "web",
        text: "Earlier queued turn.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const priorRun = (yield* threads.getThreadProjection(wrong)).runs.find(
        (run) => run.userMessageId === MessageId.make("msg-requeue-prior"),
      )!;
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        threadId: wrong,
        commandId: CommandId.make("cmd-cancel-prior"),
        runId: priorRun.id,
      });
      yield* fire.deliver(input.threadId, { to: { threadId: wrong } });
      const first = yield* readDelivery(input.threadId);
      const beforeMove = yield* threads.getThreadProjection(wrong);
      const firedRun = beforeMove.runs.find((run) => run.userMessageId === first.to.messageId)!;
      const cancelledPrior = beforeMove.runs.find((run) => run.id === priorRun.id)!;
      expect(firedRun.status).toBe("queued");
      expect(cancelledPrior.status).toBe("cancelled");

      const now = yield* DateTime.now;
      yield* (yield* EventSinkV2).write({
        events: [
          {
            id: EventId.make("ev-older-cancelled"),
            type: "run.updated",
            threadId: wrong,
            runId: cancelledPrior.id,
            occurredAt: now,
            payload: {
              ...cancelledPrior,
              userMessageId: first.to.messageId,
            },
          },
        ],
      });

      const moved = yield* fire.move({
        firedThreadId: input.threadId,
        deliveryId: first.id,
        to: { environmentId: here, threadId: chosen },
      });
      expect(moved.state).toBe("sent");

      const afterMove = yield* threads.getThreadProjection(wrong);
      expect(afterMove.runs.find((run) => run.id === firedRun.id)?.status).toBe("cancelled");
      expect(
        afterMove.messages.some(
          (message) => message.notification?.summary === "Fired message taken back",
        ),
      ).toBe(false);
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "C5b: records a failed delivery for an unreachable target when another follow target succeeds",
  () =>
    Effect.gen(function* () {
      const fire = yield* Fire.Fire;
      const threads = yield* ThreadManagementService;
      const orchestrator = yield* OrchestratorV2;
      const f1 = fireInput("c5b-partial-1", "Check billing. Check shipping.");
      yield* fire.send(f1);
      const t1 = yield* startTarget(f1.threadId, "c5b-partial-t1");
      const t2 = yield* startTarget(f1.threadId, "c5b-partial-t2");
      yield* fire.deliver(f1.threadId, { to: { threadId: t1 }, focus: "Check billing." });
      yield* fire.deliver(f1.threadId, { to: { threadId: t2 }, focus: "Check shipping." });

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-c5b-partial-t2"),
        threadId: t2,
      });

      const f2 = fireInput("c5b-partial-2", "Use the staging keys.");
      yield* fire.send(f2);
      const followed = yield* fire.deliver(f2.threadId, {
        to: { sameAsFiredThreadId: f1.threadId },
      });
      expect(followed.state).toBe("sent");
      expect((yield* threads.getThreadProjection(t1)).messages).toHaveLength(2);

      const deliveries = (yield* threads.getThreadShell(f2.threadId))!.fired!.deliveries;
      expect(deliveries).toHaveLength(2);
      expect(deliveries.find((item) => item.to.threadId === t1)?.state).toBe("sent");
      expect(deliveries.find((item) => item.to.threadId === t2)?.state).toBe("failed");
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "C5b: recovers remaining destinations after a crash mid-delivery of a ready multi-target follow",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      const orchestrator = yield* OrchestratorV2;
      const outbox = yield* DeliveryOutbox.make;
      const f1 = fireInput("c5b-crash-1", "Update invoices. Update payouts.");
      const f2 = fireInput("c5b-crash-2", "Hold until Monday.");
      const { t1, t2 } = yield* Effect.gen(function* () {
        const fire = yield* Fire.Fire;
        yield* fire.send(f1);
        yield* fire.send(f2);
        const t1 = yield* startTarget(f1.threadId, "c5b-crash-t1");
        const t2 = yield* startTarget(f1.threadId, "c5b-crash-t2");
        yield* fire.deliver(f1.threadId, { to: { threadId: t1 }, focus: "Update invoices." });
        yield* fire.deliver(f1.threadId, { to: { threadId: t2 }, focus: "Update payouts." });
        return { t1, t2 };
      }).pipe(Effect.provide(Layer.fresh(Fire.layer)));

      const crashedLayer = Fire.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ServerActivation, Effect.never),
            Layer.succeed(ThreadManagementService, {
              ...threads,
              sendToThread: (input) =>
                input.threadId === t2
                  ? Effect.die("simulated crash before second follow target")
                  : threads.sendToThread(input),
            }),
          ),
        ),
        Layer.fresh,
      );
      const exit = yield* Fire.Fire.pipe(
        Effect.flatMap((service) =>
          service.deliver(f2.threadId, { to: { sameAsFiredThreadId: f1.threadId } }),
        ),
        Effect.exit,
        Effect.provide(crashedLayer),
      );
      expect(exit._tag).toBe("Failure");
      expect((yield* threads.getThreadProjection(t1)).messages).toHaveLength(2);
      expect((yield* threads.getThreadProjection(t2)).messages).toHaveLength(1);
      expect(yield* outbox.waitingFollows).toHaveLength(1);

      yield* Effect.gen(function* () {
        const fire = yield* Fire.Fire;
        yield* orchestrator.streamDomainEventsFrom(0).pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.metadata-updated" &&
              event.threadId === f2.threadId &&
              (event.payload.fired?.deliveries.filter((d) => d.state === "sent").length ?? 0) === 2,
          ),
          Stream.runHead,
        );
        const replayed = yield* fire.deliver(f2.threadId, {
          to: { sameAsFiredThreadId: f1.threadId },
        });
        expect(replayed.state).toBe("sent");
        expect((yield* threads.getThreadProjection(t1)).messages).toHaveLength(2);
        expect((yield* threads.getThreadProjection(t2)).messages).toHaveLength(2);
        expect(yield* outbox.waitingFollows).toEqual([]);
      }).pipe(Effect.provide(Layer.fresh(Fire.layer)));
    }).pipe(Effect.provide(DocumentText.layer.pipe(Layer.provideMerge(baseLayer())))),
);

it.effect(
  "C5b: transitions a held follow placeholder to failed when a repeated follow sees the target finish empty",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* OrchestratorV2;
        const subscribed = yield* Queue.unbounded<void>();
        const observedFire = Layer.fresh(Fire.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Fire.FireFollowWaitConfig, { inlineMs: 100, maxMs: 60_000 }),
              Layer.succeed(OrchestratorV2, {
                ...orchestrator,
                streamDomainEvents: Stream.fromEffect(Queue.offer(subscribed, undefined)).pipe(
                  Stream.flatMap(() => orchestrator.streamDomainEvents),
                ),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const fire = yield* Fire.Fire;
          const outbox = yield* DeliveryOutbox.make;
          const f1 = fireInput("c5b-repeat-1", "Maybe empty fire.");
          const f2 = fireInput("c5b-repeat-2", "Correction to maybe empty fire.");
          const f3 = fireInput("c5b-repeat-3", "Follow the correction.");
          yield* fire.send(f1);
          yield* fire.send(f2);
          yield* fire.send(f3);

          const firstWait = yield* fire
            .deliver(f2.threadId, { to: { sameAsFiredThreadId: f1.threadId } })
            .pipe(Effect.forkScoped);
          yield* Queue.take(subscribed);
          yield* TestClock.adjust("200 millis");
          expect((yield* Fiber.join(firstWait)).state).toBe("held");
          expect((yield* readDelivery(f2.threadId)).state).toBe("held");

          const secondWait = yield* fire
            .deliver(f2.threadId, { to: { sameAsFiredThreadId: f1.threadId } })
            .pipe(Effect.forkScoped);
          yield* Queue.take(subscribed);
          yield* orchestrator.dispatch({
            type: "thread.stop",
            threadId: f1.threadId,
            commandId: CommandId.make("stop-c5b-repeat-1"),
          });
          expect((yield* Effect.flip(Fiber.join(secondWait))).reason).toBe("refused");
          expect(yield* outbox.waitingFollows).toEqual([]);
          expect((yield* readDelivery(f2.threadId)).state).toBe("failed");

          yield* orchestrator.dispatch({
            type: "thread.stop",
            threadId: f2.threadId,
            commandId: CommandId.make("stop-c5b-repeat-2"),
          });
          expect(
            (yield* Effect.flip(
              fire.deliver(f3.threadId, { to: { sameAsFiredThreadId: f2.threadId } }),
            )).reason,
          ).toBe("refused");
        }).pipe(Effect.provide(observedFire));
      }).pipe(Effect.provide(DocumentText.layer.pipe(Layer.provideMerge(baseLayer())))),
    ),
);

it.effect("C5b: allows converging follow DAGs while still rejecting cycles", () =>
  Effect.gen(function* () {
    const fire = yield* Fire.Fire;
    const d = fireInput("c5b-dag-d", "Root fire.");
    const b = fireInput("c5b-dag-b", "Branch B.");
    const c = fireInput("c5b-dag-c", "Branch C.");
    const a = fireInput("c5b-dag-a", "Follow B. Follow C.");
    const e = fireInput("c5b-dag-e", "Follow A.");
    for (const item of [d, b, c, a, e]) yield* fire.send(item);

    const holdFollow = (source: ThreadId, follow: ThreadId, focus?: string) =>
      fire.deliver(source, { to: { sameAsFiredThreadId: follow }, ...(focus && { focus }) });

    expect((yield* holdFollow(b.threadId, d.threadId)).state).toBe("held");
    expect((yield* holdFollow(c.threadId, d.threadId)).state).toBe("held");
    expect((yield* holdFollow(a.threadId, b.threadId, "Follow B.")).state).toBe("held");
    expect((yield* holdFollow(a.threadId, c.threadId, "Follow C.")).state).toBe("held");
    expect((yield* holdFollow(e.threadId, a.threadId)).state).toBe("held");

    expect(
      (yield* Effect.flip(fire.deliver(d.threadId, { to: { sameAsFiredThreadId: e.threadId } })))
        .reason,
    ).toBe("refused");
  }).pipe(
    Effect.provide(
      testLayer().pipe(
        Layer.provide(Layer.succeed(Fire.FireFollowWaitConfig, { inlineMs: 0, maxMs: 60_000 })),
      ),
    ),
  ),
);
