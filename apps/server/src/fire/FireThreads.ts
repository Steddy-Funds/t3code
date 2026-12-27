import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type FireDelivery,
  type FireDeliveryId,
  FireError,
  type FireInput,
  type FireReceiveInput,
  type FireReceiveResult,
  type FireResult,
  isProviderNativeSubagentThread,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type ProjectId,
  ProviderInstanceId,
  type QuoteContextRecord,
  type QuoteFired,
  ThreadId,
  type ThreadFired,
  type ThreadPlace,
  TurnItemId,
} from "@t3tools/contracts";
import { stripClientQuoteRecords } from "@t3tools/shared/composerContextReferences";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { sha256Hex, signedBlock } from "@t3tools/shared/signedText";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { appendQuoteReferences, QuoteResolver } from "../identity/QuoteResolver.ts";
import { resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import type { StartedModes } from "../mcp/McpToolAccess.ts";
import type { FireRetireInput } from "../mcp/toolkits/fire/tools.ts";
import { CommandReceiptStoreV2 } from "../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkWriteError } from "../orchestration-v2/EventSink.ts";
import { OrchestratorDispatchError, OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchError, ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export const keyOf = (...parts: ReadonlyArray<unknown>) => sha256Hex(JSON.stringify(parts));

export const refused = (detail: string) => new FireError({ reason: "refused", detail });
export const missing = (detail: string) => new FireError({ reason: "not-found", detail });
export const unavailable = (detail: string) => new FireError({ reason: "unavailable", detail });

const isFireError = Schema.is(FireError);
const isSignedOnly = Schema.is(ThreadMessageIntake.SignedOnlyRejectionError);

export const failed = (error: { readonly message: string }) =>
  isFireError(error)
    ? error
    : isSignedOnly(error)
      ? new FireError({ reason: "refused", detail: error.message, signedOnly: error.signedOnly })
      : new FireError({ reason: "failed", detail: error.message });

const isLaunchError = Schema.is(ThreadLaunchError);
const isDispatchError = Schema.is(OrchestratorDispatchError);
const isWriteError = Schema.is(EventSinkWriteError);

const deliveryFailure = (error: { readonly message: string }) => {
  const cause = isLaunchError(error) ? error.cause : error;
  return isDispatchError(cause) && isWriteError(cause.cause)
    ? unavailable(error.message)
    : failed(error);
};

export interface Source {
  readonly by: ThreadPlace;
  readonly fired: ThreadFired;
  readonly message: OrchestrationV2ConversationMessage;
}

export interface LinkedCall {
  readonly sessionId: string;
  readonly sender: ThreadPlace;
  readonly modes?: StartedModes;
}

const receiptId = (deliveryId: FireDeliveryId, sessionId?: string) =>
  CommandId.make(`server:fire:receive:${keyOf(sessionId, deliveryId)}`);

export const deliveredMessageId = (deliveryId: FireDeliveryId) =>
  MessageId.make(`message:fire:${deliveryId}`);

export const startedThreadId = (deliveryId: FireDeliveryId) =>
  ThreadId.make(`thread:fire:${deliveryId}`);

const initialTitle = (text: string) =>
  text
    .trim()
    .replace(/\s+/gu, " ")
    .slice(0, 512)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();

export const checkFocus = (text: string, focus: string | undefined) =>
  focus === undefined || (focus.length > 0 && text.includes(focus))
    ? Effect.void
    : Effect.fail(refused("Focus must be an exact passage of the fired message."));

export const make = Effect.gen(function* () {
  const environmentId = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;
  const threads = yield* ThreadManagementService;
  const orchestrator = yield* OrchestratorV2;
  const launches = yield* ThreadLaunchService;
  const intake =
    yield* Effect.context<Effect.Services<ReturnType<typeof ThreadMessageIntake.launchThread>>>();
  const settings = yield* ServerSettingsService;
  const projects = yield* ProjectService;
  const folders = yield* ManagedProjectFolders;
  const providers = yield* ProviderRegistry;
  const receipts = yield* CommandReceiptStoreV2;
  const resolver = yield* QuoteResolver;
  const locked = yield* KeyedLock.make<string>();

  const shell = Effect.fn("FireThreads.shell")(function* (threadId: ThreadId) {
    const thread = yield* threads.getThreadShell(threadId);
    if (!thread || thread.deletedAt !== null) return yield* missing("The thread no longer exists.");
    return thread;
  });

  const destination = Effect.fn("FireThreads.destination")(function* (threadId: ThreadId) {
    const thread = yield* shell(threadId);
    if (thread.fired) return yield* refused("A fired thread cannot receive a fired message.");
    if (thread.archivedAt !== null) return yield* refused("Choose a thread that isn't archived.");
    if (isProviderNativeSubagentThread(thread)) return yield* refused("This thread is read-only.");
    if (thread.handoff?.state === "departing" || thread.handoff?.state === "departed") {
      return yield* refused(`This thread is moving or has moved to ${thread.handoff.label}.`);
    }
    return thread;
  });

  const source = Effect.fn("FireThreads.source")(function* (threadId: ThreadId) {
    const thread = yield* shell(threadId);
    if (!thread.fired) return yield* refused("Only fired threads can deliver a message.");
    const { messageId } = thread.fired;
    const message = (yield* threads.getMessagesById(threadId, [messageId])).get(messageId);
    if (!message?.fired || message.createdBy !== "user" || message.context?.editedByAgent) {
      return yield* refused("The original fired message is no longer available.");
    }
    return {
      by: { environmentId, threadId, title: thread.title },
      fired: thread.fired,
      message,
    } satisfies Source;
  }, Effect.mapError(failed));

  const defaults = Effect.fn("FireThreads.defaults")(function* (
    requested: ProjectId | undefined,
    routing: boolean,
    modes?: StartedModes,
  ) {
    const projectId = requested ?? (yield* folders.ensureScratchProject).projectId;
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project)) return yield* missing("The project no longer exists.");
    const current = yield* settings.getSettings;
    const effective = routing
      ? current
      : resolveProjectSettings(current, projectId, project.value).settings;
    const available = yield* providers.getProviders;
    const modelSelection = resolveNewThreadModelSelection({
      defaultSelection: effective.defaultModelSelection,
      ...(routing && { explicitSelection: current.fire.modelSelection }),
      fallbackSelection: effective.fallbackModelSelection,
      providers: available,
      settings: effective,
      projectId,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    }).selection ?? { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL };
    const mode = modes
      ? yield* resolveRuntimeMode(modes.runtimeMode, effective.defaultRuntimeMode).pipe(
          Effect.orElseSucceed(() => modes.runtimeMode),
        )
      : effective.defaultRuntimeMode;
    const runtimeMode = yield* resolveRuntimeMode(mode, undefined, {
      modelSelection,
      supportedRuntimeModes: available.find(
        (provider) => provider.instanceId === modelSelection.instanceId,
      )?.supportedRuntimeModes,
    });
    return {
      projectId,
      modelSelection,
      runtimeMode,
      interactionMode: modes?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
      workspaceStrategy: { type: "root" as const },
      titleRenamed: true,
      generateTitle: false,
      ...(modes?.linkOrigin && { linkOrigin: modes.linkOrigin }),
    };
  });

  const sendOnce = Effect.fn("FireThreads.sendOnce")(function* (input: FireInput) {
    if (input.attachments.some((attachment) => attachment.type !== "image"))
      return yield* refused(
        "Fire and forget only accepts text and pictures. Send other files in a thread.",
      );
    const title = initialTitle(input.text);
    if (!title) return yield* refused("Write a message before sending it.");
    const { threadId, messageId, firedAt, text, signature } = input;
    const clientSurface = input.clientSurface ?? "mobile";
    const context = input.context && {
      version: input.context.version,
      records: stripClientQuoteRecords(input.context.records),
      ...(input.context.typedLength !== undefined && { typedLength: input.context.typedLength }),
    };
    const commandId = CommandId.make(`server:fire:send:${keyOf(input.commandId)}`);
    const receipt = yield* receipts.getByCommandId(commandId);
    if (Option.isSome(receipt)) {
      if (
        receipt.value.status !== "accepted" ||
        receipt.value.threadId !== threadId ||
        receipt.value.commandType !== "thread.create"
      )
        return yield* refused("This fire id is already in use.");
      const original = yield* source(threadId);
      const replayRecords = (records: NonNullable<FireInput["context"]>["records"] | undefined) =>
        (records ?? []).map((record) =>
          record.kind === "image" ? { ...record, attachmentId: "" } : record,
        );
      if (
        original.message.id !== messageId ||
        original.message.text !== text ||
        !Equal.equals(
          replayRecords(original.message.context?.records),
          replayRecords(context?.records),
        )
      ) {
        return yield* refused("This fire id belongs to another message.");
      }
      return { threadId, resumed: true } satisfies FireResult;
    }
    yield* ThreadMessageIntake.launchThread({
      ...(yield* defaults(undefined, true)),
      commandId,
      threadId,
      title,
      createdBy: "user",
      creationSource: clientSurface === "mobile" ? "mobile" : "web",
      place: "machine",
      fired: { messageId, firedAt, deliveries: [] },
      initialMessage: {
        messageId,
        text,
        attachments: input.attachments,
        clientSurface,
        ...(context && { context }),
        ...(signature && { signature }),
      },
    }).pipe(Effect.provide(intake));
    return { threadId, resumed: false } satisfies FireResult;
  }, Effect.mapError(failed));

  const send = (input: FireInput) => locked.withLock(`send:${input.commandId}`, sendOnce(input));

  const originalQuote = Effect.fn("FireThreads.originalQuote")(function* (
    original: Source,
    focus?: string,
  ) {
    yield* checkFocus(original.message.text, focus);
    const { threadId } = original.by;
    const [record] = yield* resolver.fromRequests({ environmentId, threadId }, [
      { threadId, environmentId, messageId: original.message.id, ...(focus && { focus }) },
    ]);
    const quote = record?.quote;
    if (
      !record ||
      quote?.found !== "original" ||
      quote.text !== original.message.text ||
      quote.source.messageId !== original.message.id ||
      quote.source.threadId !== threadId ||
      quote.source.environmentId !== environmentId ||
      quote.author.createdBy !== "user"
    ) {
      return yield* refused("Could not quote the original fired message.");
    }
    return { ...record, quote: { ...quote, sentAt: original.fired.firedAt } };
  }, Effect.mapError(failed));

  const linkedQuote = Effect.fn("FireThreads.linkedQuote")(function* (
    input: FireReceiveInput,
    caller: LinkedCall,
  ) {
    const { by } = input.fired;
    if (
      by.environmentId === environmentId ||
      by.environmentId !== caller.sender.environmentId ||
      by.threadId !== caller.sender.threadId
    ) {
      return yield* refused("The fired message does not match the linked sender or delivery.");
    }
    if (input.pictures.length || input.chips.length)
      return yield* refused("Only text can be delivered.");
    const { carried, unsigned, focus } = input;
    if (unsigned !== undefined) {
      if (
        carried !== undefined ||
        unsigned.author.createdBy !== "user" ||
        unsigned.source.threadId !== by.threadId ||
        unsigned.source.environmentId !== by.environmentId ||
        unsigned.focus !== focus ||
        unsigned.chips?.length ||
        unsigned.answers?.length
      ) {
        return yield* refused("The unsigned quote does not match this delivery.");
      }
      yield* checkFocus(unsigned.text, focus);
      if ((yield* settings.getSettings).signedMessagesOnly) {
        return yield* new ThreadMessageIntake.SignedOnlyRejectionError({
          signedOnly: { reason: "unsigned" },
        });
      }
      const [record] = yield* resolver.fromPeerAttested(by.environmentId, [
        { ...unsigned, sentAt: input.firedAt ?? unsigned.sentAt },
      ]);
      if (
        !record ||
        record.quote?.found !== "original" ||
        record.quote.attestedBy !== by.environmentId
      )
        return yield* refused("Could not read the unsigned message.");
      return { ...record, forwardedFire: true as const };
    }
    const block = carried && signedBlock.parse(carried);
    if (
      !block ||
      block.statement.kind !== "message" ||
      block.statement.to.environmentId !== by.environmentId ||
      block.statement.to.threadId !== by.threadId
    ) {
      return yield* refused("The signed message does not match this fired thread.");
    }
    yield* checkFocus(block.words, focus);
    const [record] = yield* resolver.fromRequests(
      { externalUntrusted: true, linkedEnvironments: false, linkOriginSessionId: caller.sessionId },
      [
        {
          messageId: block.statement.id,
          threadId: by.threadId,
          environmentId: by.environmentId,
          ...(focus && { focus }),
          carried,
        },
      ],
    );
    const quote = record?.quote;
    if (!record || !quote || quote.text !== block.words) {
      return yield* refused("Could not read the original signed message.");
    }
    if (quote.found === "not_found") return record;
    if (
      quote.source.environmentId !== by.environmentId ||
      quote.source.threadId !== by.threadId ||
      quote.source.messageId !== block.statement.id
    ) {
      return yield* refused("The signed quote belongs to another message.");
    }
    if (
      quote.author.createdBy !== "user" ||
      quote.signature?.verdict.is !== "valid" ||
      quote.signer?.role !== "person"
    )
      return record;
    return {
      ...record,
      fired: input.fired,
      quote: { ...quote, sentAt: input.firedAt ?? quote.sentAt },
    };
  }, Effect.mapError(failed));

  const accept = Effect.fn("FireThreads.accept")(function* (
    to: FireReceiveInput["to"],
    fired: QuoteFired,
    quote: Effect.Effect<QuoteContextRecord, FireError>,
    linked?: LinkedCall,
  ) {
    const commandId = receiptId(fired.deliveryId, linked?.sessionId);
    const messageId = deliveredMessageId(fired.deliveryId);
    const threadId = "threadId" in to ? to.threadId : startedThreadId(fired.deliveryId);
    const previous = Effect.gen(function* () {
      const receipt = yield* receipts
        .getByCommandId(commandId)
        .pipe(Effect.mapError(() => unavailable("Could not check whether the message arrived.")));
      if (Option.isNone(receipt)) return null;
      if (
        receipt.value.status !== "accepted" ||
        receipt.value.threadId !== threadId ||
        receipt.value.commandType !== ("threadId" in to ? "message.dispatch" : "thread.create")
      ) {
        return yield* refused("This delivery id is already in use.");
      }
      const original = yield* shell(threadId);
      return { threadId, messageId, title: original.title } satisfies FireReceiveResult;
    });
    const replay = yield* previous;
    if (replay) return replay;
    const record = yield* quote;
    const note = record.forwardedFire && fired.note ? `Routing agent's note: ${fired.note}` : "";
    const { text, context } = appendQuoteReferences(note, [record]);
    const message = {
      messageId,
      text,
      ...(context && { context }),
      attachments: [],
      ...(linked ? { linkedSender: fired.by } : { senderThreadId: fired.by.threadId }),
    };
    const sendAs = {
      commandId,
      threadId,
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
    };
    const write = Effect.gen(function* () {
      if ("threadId" in to) {
        const thread = yield* destination(threadId);
        yield* threads.sendToThread({
          ...sendAs,
          ...message,
          projectId: thread.projectId,
          mode: "queue",
        });
        return { threadId, messageId, title: thread.title };
      }
      const launched = yield* launches.launch({
        ...sendAs,
        ...(yield* defaults(to.projectId, false, linked?.modes)),
        title: initialTitle(to.title),
        initialMessage: message,
      });
      return { threadId, messageId, title: launched.projection.thread.title };
    });
    return yield* write.pipe(
      Effect.catch((error) =>
        previous.pipe(
          Effect.filterOrFail(
            (result) => result !== null,
            () => deliveryFailure(error),
          ),
        ),
      ),
    );
  }, Effect.mapError(failed));

  const receive = (input: FireReceiveInput, caller: LinkedCall) =>
    input.deliveryId !== input.fired.deliveryId
      ? Effect.fail(refused("The delivery ids must match."))
      : locked.withLock(
          receiptId(input.deliveryId, caller.sessionId),
          accept(input.to, input.fired, linkedQuote(input, caller), caller),
        );

  const deliver = (
    to: FireReceiveInput["to"],
    fired: QuoteFired,
    original: Source,
    focus?: string,
  ) =>
    locked.withLock(
      receiptId(fired.deliveryId),
      accept(
        to,
        fired,
        originalQuote(original, focus).pipe(Effect.map((record) => ({ ...record, fired }))),
      ),
    );

  const retire = Effect.fn("FireThreads.retire")(function* (
    input: FireRetireInput,
    caller?: LinkedCall,
  ) {
    const { threadId, deliveryId, movedTo } = input;
    const commandId = receiptId(deliveryId, caller?.sessionId);
    const receipt = yield* receipts.getByCommandId(commandId);
    if (
      Option.isNone(receipt) ||
      receipt.value.threadId !== threadId ||
      receipt.value.status !== "accepted" ||
      receipt.value.commandType !== "thread.create" ||
      threadId !== startedThreadId(deliveryId)
    ) {
      return yield* refused("Only the server that started this delivery can move it.");
    }
    const thread = yield* shell(threadId);
    if (caller && thread.linkOrigin?.sessionId !== caller.sessionId) {
      return yield* refused("This delivery belongs to a different link.");
    }
    const retireId = CommandId.make(`${commandId}:retire`);
    yield* orchestrator.dispatch({
      type: "thread.fire.retire",
      commandId: retireId,
      threadId,
      messageId: deliveredMessageId(deliveryId),
      to: movedTo,
    });
    const notice = yield* threads.getTurnItem({
      threadId,
      itemId: TurnItemId.make(`turn-item:${retireId}`),
    });
    return { leftRunning: notice.item === null };
  }, Effect.mapError(failed));

  const record = Effect.fn("FireThreads.record")(function* (
    threadId: ThreadId,
    delivery: FireDelivery,
    replaces?: FireDeliveryId,
    leftRunning?: boolean,
  ) {
    yield* orchestrator.dispatch({
      type: "thread.fire.record",
      commandId: CommandId.make(
        `server:fire:record:${delivery.id}:${leftRunning ? "left-running" : delivery.state}`,
      ),
      threadId,
      delivery,
      ...(replaces && { replaces }),
      ...(leftRunning && { leftRunning }),
    });
  }, Effect.mapError(failed));

  return {
    environmentId,
    send,
    source,
    destination,
    originalQuote,
    receive,
    deliver,
    retire,
    record,
  };
});

export type Threads = Effect.Success<typeof make>;
