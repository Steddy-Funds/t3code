import {
  type EnvironmentId,
  FireError,
  type FireDelivery,
  type FireReceiveInput,
  FireReceiveResult,
  MessageId,
  type OrchestratorMcpFailure,
  type PeerAttestedQuote,
  type PeerLinkError,
  type QuoteFired,
  ThreadId,
  type ThreadPlace,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { formatQuoteAsPlainFallback, renderMessageBlock } from "../identity/QuoteResolver.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import type { Attempt } from "./DeliveryOutbox.ts";
import { failed, missing, refused, type Source, type Threads, unavailable } from "./FireThreads.ts";

const limits = { runtimeMode: "full-access", interactionMode: "default" } as const;

const peerError = (error: OrchestratorMcpFailure) =>
  error.signedOnly
    ? new FireError({ reason: "refused", detail: error.message, signedOnly: error.signedOnly })
    : error.code === "orchestration_error"
      ? unavailable(error.message)
      : refused(error.message);

const linkError = (error: PeerLinkError) =>
  error.reason === "unreachable" || error.reason === "storage"
    ? unavailable(error.message)
    : refused(error.message);

const readTitle = Schema.Struct({
  thread: Schema.Struct({ title: Schema.String, fired: Schema.optional(Schema.Boolean) }),
});
const legacyResult = Schema.Struct({ threadId: ThreadId, messageId: Schema.optional(MessageId) });

export const make = Effect.fn("FirePeers.make")(function* (threads: Threads) {
  const links = yield* PeerLinks;
  const peers = yield* PeerMcpClient;

  const incarnation = Effect.fn("FirePeers.incarnation")(function* (environmentId: EnvironmentId) {
    if (links.disabled) return yield* refused(links.disabled);
    const current =
      links.current && (yield* links.current(environmentId).pipe(Effect.mapError(linkError)));
    if (!current) return yield* missing("This machine is no longer linked.");
    return current.incarnation;
  });

  const label = Effect.fn("FirePeers.label")(function* (environmentId: EnvironmentId) {
    const link = yield* links.get(environmentId);
    return Option.isSome(link) ? link.value.label : "";
  });

  const protocol = Effect.fn("FirePeers.protocol")(function* (environmentId: EnvironmentId) {
    const { capabilities } = yield* links.resolve(environmentId).pipe(Effect.mapError(linkError));
    if (capabilities.fire) return "fire" as const;
    return capabilities.signedMessages ? ("quote" as const) : ("text" as const);
  });

  const destination = Effect.fn("FirePeers.destination")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    expectedIncarnation?: string,
  ) {
    const { thread } = yield* peers
      .call({
        environmentId,
        expectedIncarnation,
        limits,
        tool: "t3_thread_read",
        arguments: { threadId, limit: 1, runLimit: 1, maxCharsPerItem: 1 },
        success: readTitle,
      })
      .pipe(Effect.mapError(peerError));
    if (thread.fired) return yield* refused("A fired thread cannot receive a fired message.");
    return { threadId, environmentId, title: thread.title };
  });

  const deliver = Effect.fn("FirePeers.deliver")(function* (
    attempt: Attempt,
    source: Source,
    fired: QuoteFired,
    focus: string | undefined,
  ) {
    const { environmentId, to, id } = attempt;
    const { quote } = yield* threads.originalQuote(source, focus);
    const carried =
      source.message.signature === undefined
        ? undefined
        : (yield* renderMessageBlock(source.message, "sig").pipe(Effect.mapError(failed))).block;
    const unsigned: PeerAttestedQuote = {
      source: quote.source,
      text: quote.text,
      author: quote.author,
      sentAt: quote.sentAt,
      ...(focus && { focus }),
    };
    const peer = {
      environmentId,
      expectedIncarnation: attempt.incarnation,
      limits,
      sender: source.by,
    };
    if (attempt.protocol === "fire") {
      const target =
        "threadId" in to
          ? { threadId: to.threadId }
          : { title: to.title, ...(to.projectId && { projectId: to.projectId }) };
      return yield* peers
        .call({
          ...peer,
          tool: "t3_fire_receive",
          requires: {
            capability: "fire",
            refused: "cannot receive a fired message on this version.",
          },
          arguments: {
            deliveryId: id,
            to: target,
            fired,
            firedAt: source.fired.firedAt,
            chips: [],
            pictures: [],
            ...(carried === undefined ? { unsigned } : { carried }),
            ...(focus && { focus }),
          } satisfies FireReceiveInput,
          success: FireReceiveResult,
        })
        .pipe(Effect.mapError(peerError));
    }
    const place =
      "threadId" in to
        ? yield* destination(environmentId, to.threadId, attempt.incarnation)
        : undefined;
    const asQuote = attempt.protocol === "quote";
    const note = fired.note ? `\nRouting agent's note: ${fired.note}` : "";
    const prefix = `The user fired this message. Take the quoted words as their request here.${focus ? " Work only on the focus." : ""}${note}`;
    const message = asQuote ? prefix : `${prefix}\n\n${formatQuoteAsPlainFallback(quote)}`;
    const result = yield* peers
      .call({
        ...peer,
        tool: "threadId" in to ? "t3_thread_send" : "t3_thread_launch",
        arguments: {
          ...("threadId" in to
            ? { threadId: to.threadId, mode: "queue" }
            : {
                title: to.title,
                ...(to.projectId ? { projectId: to.projectId } : { scratch: true }),
              }),
          clientRequestId: `fire:${id}`,
          message,
          ...(asQuote &&
            carried && { quotes: [{ ...quote.source, carried, ...(focus && { focus }) }] }),
        },
        ...(asQuote && !carried && { peerAttestedQuotes: [unsigned] }),
        success: legacyResult,
      })
      .pipe(Effect.mapError(peerError));
    return {
      threadId: result.threadId,
      messageId: result.messageId ?? MessageId.make(result.threadId),
      title: "title" in to ? to.title : (place?.title ?? ""),
    };
  });

  const retire = Effect.fn("FirePeers.retire")(function* (
    by: ThreadPlace,
    previous: FireDelivery,
    movedTo: ThreadPlace,
  ) {
    const { threadId, environmentId } = previous.to;
    if (yield* protocol(environmentId).pipe(Effect.map((kind) => kind !== "fire"))) {
      return { leftRunning: true };
    }
    return yield* peers
      .call({
        environmentId,
        sender: by,
        limits,
        tool: "t3_fire_retire",
        requires: { capability: "fire", refused: "cannot settle this delivery." },
        arguments: { threadId, deliveryId: previous.id, movedTo },
        success: Schema.Struct({ leftRunning: Schema.Boolean }),
      })
      .pipe(Effect.mapError(peerError));
  });

  return { incarnation, label, protocol, destination, deliver, retire };
});
