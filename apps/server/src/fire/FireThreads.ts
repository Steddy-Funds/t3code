import {
  ChatAttachmentId,
  ChatImageAttachment,
  CommandId,
  COMPOSER_CONTEXT_MAX_RECORDS,
  firedScreenshots,
  getProviderAttachmentLimitError,
  ImageContextRecord,
  type SignedFileRef,
  ViewContextRecord,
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
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { computeContextSha256, sha256Hex, signedBlock } from "@t3tools/shared/signedText";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PendingUploadOwners } from "../assets/PendingUploadOwners.ts";
import { deletePendingAttachment } from "../assets/AttachmentUpload.ts";
import {
  createAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import {
  appendQuoteReferences,
  chipsFromOriginalMessage,
  QuoteResolver,
} from "../identity/QuoteResolver.ts";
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

type Records = NonNullable<FireReceiveInput["records"]>;
interface Picture {
  readonly attachment: ChatImageAttachment;
  readonly bytes: Uint8Array;
  readonly file: SignedFileRef;
}

interface Delivery {
  readonly record: QuoteContextRecord;
  readonly pictures: readonly Picture[];
  readonly records: Records;
}

export const remapPictures = (
  records: Records,
  pictures: readonly Picture[],
  ids: readonly string[],
) => {
  const replacements = new Map(
    pictures.map(({ attachment }, index) => [attachment.id, ids[index]!]),
  );
  return records.map((record) =>
    record.kind === "image"
      ? { ...record, attachmentId: replacements.get(record.attachmentId)! }
      : record,
  );
};

const chipsFor = (pictures: readonly Picture[], records: Records) =>
  chipsFromOriginalMessage({
    attachments: pictures.map((picture) => picture.attachment),
    context: { version: 1, records },
  });

const matchesFiles = (
  signed: readonly SignedFileRef[],
  pictures: readonly Picture[],
  leftOut: readonly SignedFileRef[],
) => {
  if (signed.length !== pictures.length + leftOut.length) return false;
  const key = (file: SignedFileRef) => JSON.stringify([file.sha256, file.name]);
  const omitted = new Set(leftOut.map(key));
  const arrived = pictures.map(({ file }) => key(file));
  if (arrived.some((file) => omitted.has(file))) return false;
  const combined = [...arrived, ...leftOut.map(key)].sort();
  return signed
    .map(key)
    .sort()
    .every((file, index) => file === combined[index]);
};

const isImage = Schema.is(ImageContextRecord);
const isPicture = Schema.is(ChatImageAttachment);
const isView = Schema.is(ViewContextRecord);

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

  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const owners = yield* PendingUploadOwners;
  const pathFor = (attachment: ChatImageAttachment) =>
    resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });

  const readPicture = Effect.fn("FireThreads.readPicture")(function* (
    attachment: ChatImageAttachment,
  ) {
    const path = pathFor(attachment);
    if (!path) return yield* refused("Invalid picture.");
    const bytes = yield* fs
      .readFile(path)
      .pipe(Effect.mapError(() => refused("The picture is missing.")));
    if (bytes.length !== attachment.sizeBytes) return yield* refused("The picture size changed.");
    const sha256 = Hex.encode(yield* digest.digest(Digest.sha256, bytes).pipe(Effect.orDie));
    return { attachment, bytes, file: { name: attachment.name, sha256 } };
  });

  const selectPictures = Effect.fn("FireThreads.selectPictures")(function* (
    { message }: Source,
    selection: FireDelivery["screenshots"],
    fired: QuoteFired,
  ) {
    const screenshots = firedScreenshots(message);
    const omitted = new Set(
      screenshots
        .filter((_, i) => !selection?.passed.includes(i + 1))
        .map((shot) => shot.attachmentId),
    );
    const pictures: Picture[] = [];
    const leftOut: SignedFileRef[] = [];
    for (const attachment of message.attachments) {
      if (!isPicture(attachment)) return yield* refused("Only pictures can be delivered.");
      const picture = yield* readPicture(attachment);
      if (omitted.has(attachment.id)) leftOut.push(picture.file);
      else pictures.push(picture);
    }
    if (message.signature && !matchesFiles(message.signature.statement.files, pictures, leftOut)) {
      const omittedKeys = new Set(leftOut.map((file) => JSON.stringify([file.sha256, file.name])));
      const overlap = pictures.some(({ file }) =>
        omittedKeys.has(JSON.stringify([file.sha256, file.name])),
      );
      return yield* refused(
        overlap
          ? "Pass all copies of an identical screenshot or leave all of them out."
          : "The pictures do not match the signed files.",
      );
    }
    const kept = new Set(pictures.map((picture) => picture.attachment.id));
    const records = (message.context?.records ?? []).filter(
      (record): record is ImageContextRecord | ViewContextRecord =>
        isView(record) || (isImage(record) && kept.has(record.attachmentId)),
    );
    return {
      pictures,
      records,
      chips: chipsFor(pictures, records),
      fired: screenshots.length
        ? {
            ...fired,
            leftOut,
            screenshots: { passed: screenshots.length - leftOut.length, of: screenshots.length },
          }
        : fired,
    };
  });

  const arrivedPictures = Effect.fn("FireThreads.arrivedPictures")(function* (
    input: FireReceiveInput,
    caller: LinkedCall,
  ) {
    const records = input.records ?? [];
    if (records.length + 1 > COMPOSER_CONTEXT_MAX_RECORDS)
      return yield* refused("Too many context records on a fired delivery.");
    if (new Set(records.map((record) => record.contextId)).size !== records.length)
      return yield* refused("Context records must have unique ids.");
    const images = new Map<string, ImageContextRecord>();
    for (const record of records) {
      if (record.kind !== "image") continue;
      if (!input.pictures.includes(record.attachmentId) || images.has(record.attachmentId))
        return yield* refused("An image record did not match a delivered picture.");
      images.set(record.attachmentId, record);
    }
    if (new Set(input.pictures).size !== input.pictures.length)
      return yield* refused("A picture was supplied twice.");
    const attachments: ChatImageAttachment[] = [];
    for (const id of input.pictures) {
      if (parseThreadSegmentFromAttachmentId(id) !== PENDING_ATTACHMENT_THREAD_SEGMENT)
        return yield* refused("Only pictures uploaded by this link can be delivered.");
      const found = owners.lookup(id, `client:${caller.sessionId}`);
      if (found.status === "missing") return yield* unavailable("Upload the pictures again.");
      if (found.status !== "owned" || !found.upload || found.upload.type === "file")
        return yield* refused("Only pictures uploaded by this link can be delivered.");
      const upload = found.upload;
      const image = images.get(id);
      if (
        image &&
        (image.name !== upload.name ||
          image.sizeBytes !== upload.sizeBytes ||
          image.mimeType !== upload.mimeType)
      )
        return yield* refused("The image record does not match its upload.");
      attachments.push({
        ...upload,
        type: "image",
        id,
        ...(image?.source && { source: image.source }),
      });
    }
    const limit = getProviderAttachmentLimitError(attachments);
    if (limit) return yield* refused(limit);
    const pictures = yield* Effect.forEach(attachments, readPicture);
    const { screenshots, leftOut = [] } = input.fired;
    const passed = attachments.filter((image) => image.source).length;
    if ((screenshots?.passed ?? 0) !== passed || (screenshots?.of ?? 0) !== passed + leftOut.length)
      return yield* refused("The screenshot counts do not match the delivery.");
    return { pictures, records };
  });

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
    if (input.context?.records.some((record) => !isView(record) && !isImage(record)))
      return yield* refused("Fire and forget only accepts view and picture context.");
    const title = initialTitle(input.text);
    if (!title) return yield* refused("Write a message before sending it.");
    const { threadId, messageId, firedAt, text, signature } = input;
    const clientSurface = input.clientSurface ?? "mobile";
    const context = input.context && {
      version: input.context.version,
      records: input.context.records,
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
    const { pictures, records } = yield* arrivedPictures(input, caller);
    const chips = chipsFor(pictures, records);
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
        {
          ...unsigned,
          sentAt: input.firedAt ?? unsigned.sentAt,
          ...(unsigned.clientSurface === undefined && input.clientSurface !== undefined
            ? { clientSurface: input.clientSurface }
            : {}),
        },
      ]);
      if (
        !record ||
        record.quote?.found !== "original" ||
        record.quote.attestedBy !== by.environmentId
      )
        return yield* refused("Could not read the unsigned message.");
      return {
        pictures,
        records,
        record: { ...record, quote: { ...record.quote, chips }, forwardedFire: true as const },
      };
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
    const { files, contextSha256 } = block.statement;
    const leftOut = input.fired.leftOut ?? [];
    if (!matchesFiles(files, pictures, leftOut))
      return yield* refused("The pictures do not match the signed files.");
    const hashes = new Map(pictures.map(({ attachment, file }) => [attachment.id, file.sha256]));
    if (
      (records.length && !contextSha256) ||
      (!leftOut.length && computeContextSha256(records, hashes) !== contextSha256)
    )
      return yield* refused("The delivered context does not match the signature.");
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
    if (quote.found === "not_found") return { record, pictures, records };
    if (
      quote.source.environmentId !== by.environmentId ||
      quote.source.threadId !== by.threadId ||
      quote.source.messageId !== block.statement.id
    ) {
      return yield* refused("The signed quote belongs to another message.");
    }
    const clientSurface = quote.clientSurface ?? input.clientSurface;
    if (
      quote.author.createdBy !== "user" ||
      quote.signature?.verdict.is !== "valid" ||
      quote.signer?.role !== "person"
    )
      return {
        record: {
          ...record,
          quote: {
            ...quote,
            chips,
            ...(clientSurface !== undefined && { clientSurface }),
          },
        },
        pictures,
        records,
      };
    return {
      pictures,
      records,
      record: {
        ...record,
        fired: input.fired,
        quote: {
          ...quote,
          chips,
          sentAt: input.firedAt ?? quote.sentAt,
          ...(clientSurface !== undefined && { clientSurface }),
        },
      },
    };
  }, Effect.mapError(failed));

  const accept = Effect.fn("FireThreads.accept")(function* (
    to: FireReceiveInput["to"],
    fired: QuoteFired,
    delivery: Effect.Effect<Delivery, FireError>,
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
    const { record, pictures, records } = yield* delivery;
    const screenshots = record.fired ?? fired;
    const note = [
      record.forwardedFire && fired.note && `Routing agent's note: ${fired.note}`,
      screenshots.leftOut?.length &&
        screenshots.screenshots &&
        `Screenshots: ${screenshots.leftOut.length} of ${screenshots.screenshots.of} left out (in the fired thread)`,
    ]
      .filter(Boolean)
      .join("\n");
    const usedIds = new Set<string>(records.map((item) => item.contextId));
    let quoteRecord = record;
    if (usedIds.has(quoteRecord.contextId)) {
      let suffix = 2;
      let nextId = toKindScopedComposerContextId("quote", `${quoteRecord.contextId}_${suffix}`);
      while (usedIds.has(nextId)) {
        suffix += 1;
        nextId = toKindScopedComposerContextId("quote", `${quoteRecord.contextId}_${suffix}`);
      }
      quoteRecord = { ...quoteRecord, contextId: nextId };
    }
    const { text, context } = appendQuoteReferences(note, [quoteRecord]);
    const attachments: ChatImageAttachment[] = [];
    const paths: string[] = [];
    const cleanup = Effect.forEach(
      paths,
      (path) => fs.remove(path, { force: true }).pipe(Effect.ignore),
      { discard: true },
    );
    const copy = Effect.gen(function* () {
      for (const { attachment, bytes } of pictures) {
        const id = createAttachmentId(threadId);
        if (!id) return yield* refused("Invalid destination for pictures.");
        const target = { ...attachment, id: ChatAttachmentId.make(id) };
        const path = pathFor(target);
        if (!path) return yield* refused("Invalid destination for pictures.");
        paths.push(path);
        yield* fs
          .writeFile(path, bytes)
          .pipe(Effect.mapError(() => unavailable("Could not save the picture.")));
        attachments.push(target);
      }
    });
    const write = Effect.gen(function* () {
      yield* copy;
      const remapped = remapPictures(
        records,
        pictures,
        attachments.map((attachment) => attachment.id),
      );
      const message = {
        messageId,
        text,
        ...(context && { context: { ...context, records: [...context.records, ...remapped] } }),
        attachments,
        ...(linked ? { linkedSender: fired.by } : { senderThreadId: fired.by.threadId }),
      };
      const sendAs = {
        commandId,
        threadId,
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
      };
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
      Effect.onError(() =>
        previous.pipe(
          Effect.tap((result) => (result === null ? cleanup : Effect.void)),
          Effect.ignore,
        ),
      ),
    );
  }, Effect.mapError(failed));

  const receive = (input: FireReceiveInput, caller: LinkedCall) =>
    input.deliveryId !== input.fired.deliveryId
      ? Effect.fail(refused("The delivery ids must match."))
      : locked.withLock(
          receiptId(input.deliveryId, caller.sessionId),
          accept(input.to, input.fired, linkedQuote(input, caller), caller).pipe(
            Effect.ensuring(
              Effect.forEach(
                input.pictures,
                (id) =>
                  owners.owns(id, `client:${caller.sessionId}`)
                    ? deletePendingAttachment(id).pipe(
                        Effect.provideService(ServerConfig, config),
                        Effect.provideService(FileSystem.FileSystem, fs),
                        Effect.ignore,
                        Effect.andThen(owners.forget(id)),
                      )
                    : Effect.void,
                { discard: true },
              ),
            ),
          ),
        );

  const deliver = (
    to: FireReceiveInput["to"],
    fired: QuoteFired,
    original: Source,
    focus: string | undefined,
    selection: FireDelivery["screenshots"],
  ) =>
    locked.withLock(
      receiptId(fired.deliveryId),
      accept(
        to,
        fired,
        Effect.gen(function* () {
          const record = yield* originalQuote(original, focus);
          const selected = yield* selectPictures(original, selection, fired);
          return {
            pictures: selected.pictures,
            records: selected.records,
            record: {
              ...record,
              fired: selected.fired,
              quote: { ...record.quote, chips: selected.chips },
            },
          };
        }),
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
      (receipt.value.commandType !== "thread.create" &&
        receipt.value.commandType !== "message.dispatch")
    ) {
      return yield* refused("Only the server that delivered this message can move it.");
    }
    const started = receipt.value.commandType === "thread.create";
    if (started && threadId !== startedThreadId(deliveryId)) {
      return yield* refused("Only the server that started this delivery can move it.");
    }
    const thread = yield* shell(threadId);
    if (started) {
      if (caller && thread.linkOrigin?.sessionId !== caller.sessionId) {
        return yield* refused("This delivery belongs to a different link.");
      }
    } else if (caller) {
      const delivered = (yield* threads.getMessagesById(threadId, [
        deliveredMessageId(deliveryId),
      ])).get(deliveredMessageId(deliveryId));
      if (
        !delivered ||
        delivered.createdBy !== "agent" ||
        delivered.linkedSender?.environmentId !== caller.sender.environmentId ||
        delivered.linkedSender?.threadId !== caller.sender.threadId
      ) {
        return yield* refused("This delivery belongs to a different link.");
      }
    }
    const retireId = CommandId.make(`${commandId}:retire`);
    yield* orchestrator.dispatch({
      type: "thread.fire.retire",
      commandId: retireId,
      threadId,
      messageId: deliveredMessageId(deliveryId),
      to: movedTo,
      started,
    });
    if (!started) return { leftRunning: false };
    const notice = yield* threads.getTurnItem({
      threadId,
      itemId: TurnItemId.make(`turn-item:${retireId}`),
    });
    return { leftRunning: notice.item === null };
  }, Effect.mapError(deliveryFailure));

  const record = Effect.fn("FireThreads.record")(function* (
    threadId: ThreadId,
    delivery: FireDelivery,
    replaces?: FireDeliveryId,
    leftRunning?: boolean,
    dropHeld?: FireDeliveryId,
  ) {
    yield* orchestrator.dispatch({
      type: "thread.fire.record",
      commandId: CommandId.make(
        `server:fire:record:${delivery.id}:${leftRunning ? "left-running" : delivery.state}${dropHeld ? `:drop:${dropHeld}` : ""}`,
      ),
      threadId,
      delivery,
      ...(replaces && { replaces }),
      ...(dropHeld && { dropHeld }),
      ...(leftRunning && { leftRunning }),
    });
  }, Effect.mapError(failed));

  const getShell = Effect.fn("FireThreads.getShell")(function* (threadId: ThreadId) {
    return yield* threads.getThreadShell(threadId);
  }, Effect.mapError(failed));

  return {
    environmentId,
    send,
    source,
    getShell,
    destination,
    originalQuote,
    selectPictures,
    receive,
    deliver,
    retire,
    record,
  };
});

export type Threads = Effect.Success<typeof make>;
