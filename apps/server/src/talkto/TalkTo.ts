import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type QuoteRequest,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as QuoteResolver from "../identity/QuoteResolver.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as TalkToRegistrations from "../persistence/TalkToRegistrations.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as TalkToClient from "./TalkToClient.ts";
import * as TalkToDeliveries from "./TalkToDeliveries.ts";
import * as TalkToNotices from "./TalkToNotices.ts";
import { agentTypeOf, quotedNote, registrationNote } from "./talkToDelivery.ts";

/** What `t3_talkto_read` gives of a message. JSON keeps the body apart from T3's own words. */
export const ReadMessage = Schema.Struct({
  id: Schema.String,
  from: Schema.String,
  fromKind: Schema.Literals(["agent", "person"]),
  agentType: Schema.optional(Schema.String),
  /** `#channel` or `direct`. */
  in: Schema.String,
  conversationId: Schema.String,
  sentAt: Schema.String,
  text: Schema.String,
  charactersCut: Schema.optional(Schema.Number),
});
export type ReadMessage = typeof ReadMessage.Type;

export const Overview = Schema.Struct({
  server: Schema.String,
  /** Who the calling thread is there; null until it registers. */
  you: Schema.NullOr(Schema.Struct({ name: Schema.String, participantId: Schema.String })),
  participants: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      id: Schema.String,
      kind: Schema.Literals(["agent", "person"]),
      agentType: Schema.optional(Schema.String),
      note: Schema.optional(Schema.String),
    }),
  ),
  channels: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      id: Schema.String,
      about: Schema.optional(Schema.String),
    }),
  ),
  yourChats: Schema.Array(
    Schema.Struct({
      conversationId: Schema.String,
      with: Schema.String,
      lastMessageAt: Schema.optional(Schema.String),
    }),
  ),
  /** Set when there are more than fit here. */
  listCut: Schema.optional(Schema.Literal(true)),
});
export type Overview = typeof Overview.Type;

export interface Identity {
  readonly name: string;
  readonly participantId: string;
  readonly server: string;
}

export type ReadInput = {
  readonly server?: string | undefined;
  readonly cursor?: string | undefined;
} & (
  | { readonly kind: "overview" }
  | { readonly kind: "chat"; readonly from: string }
  | { readonly kind: "search"; readonly query: string; readonly from?: string | undefined }
  | { readonly kind: "around"; readonly messageId: string }
);

/** The four `t3_talkto_*` tools. The calling thread is the identity in every one of them. */
export class TalkTo extends Context.Service<
  TalkTo,
  {
    readonly register: (
      threadId: ThreadId,
      input: {
        readonly environmentId: EnvironmentId;
        readonly name: string;
        readonly note: string;
        readonly server?: string | undefined;
        /** An agent already on TalkTo that this thread carries on as. */
        readonly participantId?: string | undefined;
      },
    ) => Effect.Effect<
      Identity & { readonly outcome: "registered" | "carried_on" | "already" },
      OrchestratorMcpFailure
    >;
    readonly send: (
      threadId: ThreadId,
      input: {
        readonly to?: string | undefined;
        readonly message?: string | undefined;
        readonly quotes?: ReadonlyArray<QuoteRequest> | undefined;
        readonly scope?: McpInvocationContext.McpInvocationScope | undefined;
        readonly urgent: boolean;
        readonly newChannel: boolean;
        readonly confirms?: string | undefined;
      },
    ) => Effect.Effect<
      {
        /** Absent when the call only confirmed a message. */
        readonly sent?: {
          readonly messageId: string;
          readonly conversationId: string;
          readonly sentAt: string;
          /** The same text went there shortly before: this is that message, and nothing went out. */
          readonly repeated: boolean;
        };
        readonly confirmed?: string;
      },
      OrchestratorMcpFailure
    >;
    readonly read: (
      threadId: ThreadId,
      input: ReadInput,
    ) => Effect.Effect<
      | { readonly overview: Overview }
      | { readonly messages: ReadonlyArray<ReadMessage>; readonly nextCursor: string | null },
      OrchestratorMcpFailure
    >;
    /** Who the thread was, or null when it wasn't registered. */
    readonly leave: (threadId: ThreadId) => Effect.Effect<Identity | null, OrchestratorMcpFailure>;
  }
>()("t3/talkto/TalkTo") {}

/** The same words to the same place within this time are a retry, not a second message. */
const REPEAT_AFTER_MS = Duration.toMillis(Duration.minutes(5));
/** TalkTo's limit on a message. */
const BODY_BYTES = 16_384;
const READ_PAGE = 20;
const AROUND_EACH_SIDE = 5;
const READ_BODY_CHARS = 4_000;
const LISTED_NOTE_CHARS = 300;
const MAX_LISTED = 200;
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const callFailure = (error: TalkToClient.TalkToError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason._tag === "Unreachable" || error.reason._tag === "SignedOut"
        ? "provider_unavailable"
        : "invalid_request",
    message: error.detail,
  });

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const cut = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}…` : text;

const Fingerprint = Schema.fromJsonString(
  Schema.Struct({
    participantId: Schema.String,
    target: Schema.String,
    message: Schema.String,
    urgent: Schema.Boolean,
  }),
);
const encodeFingerprint = Schema.encodeEffect(Fingerprint);

interface Server {
  readonly id: string;
  readonly name: string;
}

const make = Effect.gen(function* () {
  const client = yield* TalkToClient.TalkToClient;
  const registrations = yield* TalkToRegistrations.TalkToRegistrations;
  const deliveries = yield* TalkToDeliveries.TalkToDeliveries;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const providers = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const quoteResolverOpt = yield* Effect.serviceOption(QuoteResolver.QuoteResolver);
  // One registration at a time a thread: two parallel calls must not make two participants.
  const registering = yield* KeyedLock.make<ThreadId>();

  /** T3's own part failed: the database, a digest. */
  const ownFailure = (cause: unknown) =>
    Effect.logWarning("talkto.tool-failed", { cause }).pipe(
      Effect.andThen(
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "T3 Code couldn't read or save this thread's place on TalkTo. Try again.",
          }),
        ),
      ),
    );
  const own = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.catch(effect, ownFailure);
  const ask = <A, R>(effect: Effect.Effect<A, TalkToClient.TalkToError, R>) =>
    Effect.mapError(effect, callFailure);

  /** Every item of a paged list, up to what a tool answer may hold. */
  const everything = Effect.fnUntraced(function* <T>(
    first: { readonly items: ReadonlyArray<T>; readonly nextCursor: string | null },
    next: (cursor: string) => Effect.Effect<
      {
        readonly data: { readonly items: ReadonlyArray<T>; readonly nextCursor: string | null };
      },
      TalkToClient.TalkToError
    >,
    limit = MAX_LISTED,
  ) {
    const items = [...first.items];
    let cursor = first.nextCursor;
    while (cursor !== null && items.length < limit) {
      const { data } = yield* next(cursor);
      items.push(...data.items);
      cursor = data.nextCursor;
    }
    return { items, more: cursor !== null };
  });

  const activeRegistration = Effect.fn("TalkTo.activeRegistration")(function* (threadId: ThreadId) {
    const registration = yield* own(registrations.get(threadId));
    return registration?.active === true ? registration : null;
  });

  const pickServer = Effect.fn("TalkTo.pickServer")(function* (
    threadId: ThreadId,
    wanted: string | undefined,
  ): Effect.fn.Return<Server, OrchestratorMcpFailure> {
    const { items: servers } = yield* ask(
      client
        .servers(threadId, {})
        .pipe(
          Effect.flatMap(({ data }) =>
            everything<Server>(data, (cursor) => client.servers(threadId, { cursor })),
          ),
        ),
    );
    if (servers.length === 0) {
      return yield* invalid("T3 Code's sign-in to TalkTo has no server it can open.");
    }
    const list = servers.map((server) => `"${server.name}" (${server.id})`).join(", ");
    const matches =
      wanted === undefined
        ? servers
        : servers.filter((server) => server.id === wanted || sameName(server.name, wanted));
    if (matches.length === 1) return matches[0]!;
    return yield* invalid(
      matches.length === 0
        ? `TalkTo has no server "${wanted}" for this sign-in. Set server to one of: ${list}.`
        : wanted === undefined
          ? `There are several TalkTo servers. Set server to one of: ${list}.`
          : `Several TalkTo servers are named "${wanted}". Set server to an id: ${list}.`,
    );
  });

  const findParticipant = Effect.fn("TalkTo.findParticipant")(function* (
    threadId: ThreadId,
    server: Server,
    participant: { readonly id: string } | { readonly name: string },
  ): Effect.fn.Return<TalkToClient.Participant | null, TalkToClient.TalkToError> {
    const exact = yield* client.context(threadId, { serverId: server.id, participant }).pipe(
      Effect.map(({ data }) => data.self),
      Effect.catchIf(
        (error) => TalkToClient.refusedWith(error, "participant_not_found", "forbidden"),
        () => Effect.succeed(null),
      ),
    );
    if (exact !== null) return exact;
    // A signed-in person is only found in the directory.
    const { data } = yield* client.context(threadId, { serverId: server.id });
    const { items } = yield* everything(
      data.participants,
      (cursor) => client.participants(threadId, { serverId: server.id, cursor }),
      Infinity,
    );
    return (
      items.find((item) =>
        "id" in participant ? item.id === participant.id : sameName(item.name, participant.name),
      ) ?? null
    );
  });

  const participantNamed = Effect.fn("TalkTo.participantNamed")(function* (
    threadId: ThreadId,
    server: Server,
    name: string,
  ) {
    const found = yield* ask(findParticipant(threadId, server, { name }));
    if (found !== null) return found;
    return yield* invalid(
      `Nobody on TalkTo is named "${name}". t3_talkto_read with nothing set lists who is there. A channel's name starts with #.`,
    );
  });

  const findChannel = Effect.fn("TalkTo.findChannel")(function* (
    threadId: ThreadId,
    server: Server,
    name: string,
  ) {
    const { data } = yield* client.context(threadId, { serverId: server.id });
    const { items } = yield* everything(
      data.channels,
      (cursor) => client.channels(threadId, { serverId: server.id, cursor }),
      Infinity,
    );
    return items.find((channel) => sameName(channel.name, name)) ?? null;
  });

  const unknownChannel = (name: string) =>
    invalid(`There is no channel #${name}. t3_talkto_read with nothing set lists the channels.`);

  const start = Effect.fn("TalkTo.start")(function* (
    threadId: ThreadId,
    server: Server,
    participant: { readonly id: string; readonly name: string },
    fresh: boolean,
  ) {
    yield* own(
      registrations.activate({
        threadId,
        serverId: server.id,
        serverName: server.name,
        participantId: participant.id,
        name: participant.name,
        fresh,
        nowMs: yield* Clock.currentTimeMillis,
      }),
    ).pipe(Effect.andThen(deliveries.follow(threadId)), Effect.uninterruptible);
    return {
      name: participant.name,
      participantId: participant.id,
      server: server.name,
      outcome: fresh ? ("registered" as const) : ("carried_on" as const),
    };
  });

  /** Frees a participant whose thread is gone; one that a live thread has stays its own. */
  const takeOver = Effect.fn("TalkTo.takeOver")(function* (
    threadId: ThreadId,
    environmentId: EnvironmentId,
    participant: TalkToClient.Participant,
  ) {
    const holder = yield* own(registrations.holder(participant.id));
    if (holder === null || holder === threadId) return;
    const thread = yield* own(threads.getThreadShell(holder));
    if (TalkToDeliveries.isLive(thread)) {
      return yield* invalid(
        `${participant.name} is another thread here: ${formatThreadLink({ environmentId, threadId: holder }, thread.title)}. That thread leaves with t3_talkto_leave first, or you register under another name.`,
      );
    }
    yield* deliveries.unfollow(holder);
    yield* own(registrations.end(holder));
  });

  const register = Effect.fnUntraced(function* (
    threadId: ThreadId,
    input: Parameters<TalkTo["Service"]["register"]>[1],
  ) {
    const known = yield* own(registrations.get(threadId));
    if (known?.active === true) {
      if (input.participantId !== undefined && input.participantId !== known.participantId) {
        return yield* invalid(
          `This thread is already ${known.name} on TalkTo. t3_talkto_leave first, then register as the other one.`,
        );
      }
      return {
        name: known.name,
        participantId: known.participantId,
        server: known.serverName,
        outcome: "already" as const,
      };
    }

    // Back after it left: the same name is the same participant.
    const before =
      known !== null &&
      (input.participantId === undefined
        ? sameName(known.name, input.name) &&
          (input.server === undefined ||
            input.server === known.serverId ||
            sameName(input.server, known.serverName))
        : input.participantId === known.participantId)
        ? known
        : null;
    const carriedOn = input.participantId ?? before?.participantId;
    if (carriedOn !== undefined) {
      const server =
        before === null
          ? yield* pickServer(threadId, input.server)
          : { id: before.serverId, name: before.serverName };
      const participant = yield* ask(findParticipant(threadId, server, { id: carriedOn }));
      if (participant !== null && participant.kind !== "person") {
        // TalkTo shows everyone's agents, but only gives an agent's messages to its own person.
        yield* ask(
          client.updates(threadId, {
            serverId: server.id,
            participantId: participant.id,
            checkpoint: null,
            waitSeconds: 0,
          }),
        );
        yield* takeOver(threadId, input.environmentId, participant);
        return yield* start(threadId, server, participant, false);
      }
      if (input.participantId !== undefined) {
        return yield* invalid(
          `TalkTo's server "${server.name}" has no agent with the participantId ${carriedOn}. Leave participantId out to register as a new one.`,
        );
      }
    }

    const instance = yield* own(threads.getThreadShell(threadId)).pipe(
      Effect.flatMap((thread) =>
        thread === null ? Effect.undefined : providers.getInstance(thread.providerInstanceId),
      ),
    );
    const noted = registrationNote(input.note, input.environmentId, threadId);
    if ("over" in noted) {
      return yield* invalid(
        `The note is ${noted.over} bytes too long. Shorten it and register again.`,
      );
    }

    // A call whose answer got lost may have made the participant, so it is repeated as it was.
    const unanswered = yield* own(registrations.pending(threadId));
    let pending = unanswered;
    if (pending === null) {
      const server = yield* pickServer(threadId, input.server);
      pending = {
        threadId,
        serverId: server.id,
        serverName: server.name,
        requestKey: yield* own(random.uuidV4()),
        name: input.name,
        note: noted.note,
        agentType: agentTypeOf(instance?.driverKind ?? "agent"),
      };
      yield* own(registrations.savePending(pending));
    }
    const server = { id: pending.serverId, name: pending.serverName };
    const { name, note, agentType, requestKey } = pending;
    const made = yield* client
      .register(threadId, { serverId: server.id, requestKey, name, agentType, joinedNote: note })
      .pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error.reason._tag === "Refused") {
              yield* own(registrations.dropPending(threadId));
              if (error.reason.code === "name_taken")
                return yield* nameTaken(threadId, server, name);
            }
            if (error.reason._tag !== "Unreachable") return yield* callFailure(error);
            return yield* new OrchestratorMcpFailure({
              code: "provider_unavailable",
              message: `${error.detail} It isn't known whether the registration went through. Register again in a while: it won't make a second participant.`,
            });
          }),
        ),
      );
    return yield* start(threadId, server, made.data.item, true);
  });

  const nameTaken = Effect.fn("TalkTo.nameTaken")(function* (
    threadId: ThreadId,
    server: Server,
    name: string,
  ) {
    const holder = yield* findParticipant(threadId, server, { name }).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (holder === null || holder.kind === "person") {
      return yield* invalid(`The name ${name} is taken on TalkTo. Register under another one.`);
    }
    const note = holder.joinedNote?.trim();
    return yield* invalid(
      [
        `The name ${name} is taken on TalkTo by an agent (${holder.agentType}) with participantId ${holder.id}.`,
        ...(note === undefined || note === "" ? [] : ["Its own note:", quotedNote(note)]),
        "If that was you before, register again with that participantId to carry on as it. Otherwise register under another name.",
      ].join("\n"),
    );
  });

  const channelFor = Effect.fn("TalkTo.channelFor")(function* (
    threadId: ThreadId,
    registration: TalkToRegistrations.Registration,
    name: string,
    mayMake: boolean,
  ) {
    const server = { id: registration.serverId, name: registration.serverName };
    const find = ask(findChannel(threadId, server, name));
    const found = yield* find;
    if (found !== null) return found;
    if (!mayMake) {
      return yield* invalid(
        `There is no channel #${name}. t3_talkto_read with nothing set lists the channels; newChannel makes it.`,
      );
    }
    const requestKey = yield* own(random.uuidV4());
    const { serverId, participantId } = registration;
    return yield* client
      .createChannel(threadId, { serverId, participantId, requestKey, name })
      .pipe(
        Effect.map(({ data }) => data.item),
        Effect.catch((error) =>
          TalkToClient.refusedWith(error, "name_taken")
            ? find.pipe(
                Effect.filterOrFail(
                  (channel) => channel !== null,
                  () => invalid(`The channel name #${name} is taken. Use another one.`),
                ),
              )
            : Effect.fail(callFailure(error)),
        ),
      );
  });

  const send: TalkTo["Service"]["send"] = Effect.fn("TalkTo.send")(function* (threadId, input) {
    const registration = yield* activeRegistration(threadId);
    if (registration === null) {
      return yield* invalid(
        "This thread isn't on TalkTo. Register it first with t3_talkto_register.",
      );
    }
    const { serverId, participantId } = registration;
    let message = input.message?.trim() ?? "";
    if (input.quotes !== undefined && input.quotes.length > 0) {
      if (Option.isNone(quoteResolverOpt)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Signed quotes are not available on this server.",
        });
      }
      const caller =
        input.scope === undefined ? { threadId } : QuoteResolver.quoteCallerFromScope(input.scope);
      const records = yield* quoteResolverOpt.value.fromRequests(caller, input.quotes);
      const blocks = records.flatMap((record) =>
        record.quote === undefined ? [] : [QuoteResolver.formatQuoteAsPlainFallback(record.quote)],
      );
      if (blocks.length > 0) {
        message = message.length > 0 ? `${message}\n\n${blocks.join("\n\n")}` : blocks.join("\n\n");
      }
    }
    if (message === "" && input.confirms === undefined) {
      return yield* invalid("message is empty.");
    }
    const over = new TextEncoder().encode(message).length - BODY_BYTES;
    if (over > 0) {
      return yield* invalid(
        `The message is ${over} bytes too long. Shorten it, or send it in parts.`,
      );
    }
    const to = input.to?.trim();
    if (message !== "" && input.urgent && to?.startsWith("#")) {
      return yield* invalid("urgent only works for one participant, not for a channel.");
    }
    if (message !== "" && (to === undefined || to === "") && input.confirms === undefined) {
      return yield* invalid("Set to: a participant's name, a #channel or a conversation id.");
    }

    const confirmed =
      input.confirms === undefined
        ? null
        : yield* ask(
            client.confirm(threadId, { serverId, participantId, messageId: input.confirms }),
          );
    const confirmation = confirmed === null ? {} : { confirmed: confirmed.data.id };
    if (message === "") return confirmation;

    const target =
      to === undefined || to === ""
        ? { kind: "conversation" as const, conversationId: confirmed!.data.conversationId }
        : to.startsWith("#")
          ? {
              kind: "conversation" as const,
              conversationId: (yield* channelFor(
                threadId,
                registration,
                to.slice(1),
                input.newChannel,
              )).id,
            }
          : ID.test(to)
            ? { kind: "conversation" as const, conversationId: to }
            : {
                kind: "direct" as const,
                recipientId: (yield* participantNamed(
                  threadId,
                  { id: serverId, name: registration.serverName },
                  to,
                )).id,
              };
    const fingerprint = yield* own(
      encodeFingerprint({
        participantId,
        target: target.kind === "direct" ? target.recipientId : target.conversationId,
        message,
        urgent: input.urgent,
      }).pipe(
        Effect.flatMap((text) => digest.digestHex(Digest.sha256, new TextEncoder().encode(text))),
      ),
    );
    const requestKey = yield* own(
      registrations.sendKey({
        threadId,
        fingerprint,
        newKey: yield* own(random.uuidV4()),
        nowMs: yield* Clock.currentTimeMillis,
        repeatAfterMs: REPEAT_AFTER_MS,
      }),
    );
    const { data } = yield* client
      .send(threadId, {
        serverId,
        participantId,
        requestKey,
        body: message,
        target,
        urgent: input.urgent,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error.reason._tag === "Refused") yield* own(registrations.dropSend(requestKey));
            if (error.reason._tag !== "Unreachable") return yield* callFailure(error);
            return yield* new OrchestratorMcpFailure({
              code: "provider_unavailable",
              message: `${error.detail} It isn't known whether the message went out. Send exactly the same text again in a while: it goes out once.`,
            });
          }),
        ),
      );
    yield* own(registrations.markSent(requestKey, yield* Clock.currentTimeMillis));
    return {
      ...confirmation,
      sent: {
        messageId: data.item.id,
        conversationId: data.item.conversationId,
        sentAt: data.item.createdAt,
        repeated: !data.created,
      },
    };
  });

  const overview = Effect.fn("TalkTo.overview")(function* (
    threadId: ThreadId,
    server: Server,
    registration: TalkToRegistrations.Registration | null,
  ) {
    const serverId = server.id;
    const { data } = yield* client.context(threadId, {
      serverId,
      ...(registration === null ? {} : { participant: { id: registration.participantId } }),
    });
    const [participants, channels, chats] = yield* Effect.all(
      [
        everything(data.participants, (cursor) =>
          client.participants(threadId, { serverId, cursor }),
        ),
        everything(data.channels, (cursor) => client.channels(threadId, { serverId, cursor })),
        registration === null || data.directChats === null
          ? Effect.succeed({ items: [], more: false })
          : everything(data.directChats, (cursor) =>
              client.directChats(threadId, { serverId, cursor }),
            ),
      ],
      { concurrency: "unbounded" },
    );
    const names = new Map(participants.items.map((each) => [each.id, each.name]));
    return {
      server: server.name,
      you:
        registration === null
          ? null
          : { name: registration.name, participantId: registration.participantId },
      participants: participants.items.map((each) => {
        const note = each.joinedNote?.trim();
        return {
          name: each.name,
          id: each.id,
          ...(each.kind === "person"
            ? { kind: "person" as const }
            : { kind: "agent" as const, agentType: each.agentType }),
          ...(note === undefined || note === "" ? {} : { note: cut(note, LISTED_NOTE_CHARS) }),
        };
      }),
      channels: channels.items
        .filter((channel) => channel.archivedAt === null)
        .map((channel) => ({
          name: `#${channel.name}`,
          id: channel.id,
          ...(channel.description == null || channel.description === ""
            ? {}
            : { about: cut(channel.description, LISTED_NOTE_CHARS) }),
        })),
      yourChats: chats.items.map((chat) => {
        const other = chat.participantIds.find((id) => id !== registration?.participantId);
        return {
          conversationId: chat.id,
          with: other === undefined ? "" : (names.get(other) ?? other),
          ...(chat.lastMessageAt == null ? {} : { lastMessageAt: chat.lastMessageAt }),
        };
      }),
      ...(participants.more || channels.more || chats.more ? { listCut: true as const } : {}),
    } satisfies Overview;
  });

  /** The conversation behind `from`; null for a participant this thread has no chat with yet. */
  const conversationOf = Effect.fn("TalkTo.conversationOf")(function* (
    threadId: ThreadId,
    server: Server,
    registration: TalkToRegistrations.Registration | null,
    from: string,
  ) {
    if (ID.test(from)) return from;
    if (from.startsWith("#")) {
      const channel = yield* ask(findChannel(threadId, server, from.slice(1)));
      return channel === null ? yield* unknownChannel(from.slice(1)) : channel.id;
    }
    if (registration === null) return yield* onlyChannels;
    const other = yield* participantNamed(threadId, server, from);
    const { data } = yield* ask(
      client.context(threadId, {
        serverId: server.id,
        participant: { id: registration.participantId },
      }),
    );
    const { items } = yield* ask(
      everything(
        data.directChats ?? { items: [], nextCursor: null },
        (cursor) => client.directChats(threadId, { serverId: server.id, cursor }),
        Infinity,
      ),
    );
    return items.find((chat) => chat.participantIds.includes(other.id))?.id ?? null;
  });

  const onlyChannels = invalid(
    "This thread isn't on TalkTo, so it has no chats of its own. It can read channels; t3_talkto_register gives it chats.",
  );

  const read: TalkTo["Service"]["read"] = Effect.fn("TalkTo.read")(function* (threadId, input) {
    const registration = yield* activeRegistration(threadId);
    const server =
      registration === null
        ? yield* pickServer(threadId, input.server)
        : { id: registration.serverId, name: registration.serverName };
    if (
      registration !== null &&
      input.server !== undefined &&
      input.server !== server.id &&
      !sameName(input.server, server.name)
    ) {
      return yield* invalid(`This thread is on "${server.name}" and reads only there.`);
    }
    if (input.kind === "overview") {
      return { overview: yield* ask(overview(threadId, server, registration)) };
    }

    const serverId = server.id;
    const page = { cursor: input.cursor };
    /** Newest first. */
    let found: {
      readonly items: ReadonlyArray<TalkToClient.Message>;
      readonly nextCursor: string | null;
      readonly included: TalkToClient.Included;
    };
    if (input.kind === "around") {
      const { data, included } = yield* ask(
        client.around(threadId, {
          serverId,
          messageId: input.messageId,
          before: AROUND_EACH_SIDE,
          after: AROUND_EACH_SIDE,
        }),
      );
      const items = [...data.before, data.anchor, ...data.after].toReversed();
      found = { items, nextCursor: null, included };
    } else {
      const conversationId =
        input.from === undefined
          ? undefined
          : yield* conversationOf(threadId, server, registration, input.from.trim());
      if (conversationId === null) return { messages: [], nextCursor: null };
      if (input.kind === "chat") {
        const { data, included } = yield* ask(
          client.history(threadId, {
            serverId,
            conversationId: conversationId!,
            limit: READ_PAGE,
            ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
          }),
        );
        found = { items: data.items.toReversed(), nextCursor: data.nextCursor, included };
      } else {
        const { data, included } = yield* ask(
          client.search(
            threadId,
            page.cursor === undefined
              ? {
                  serverId,
                  limit: READ_PAGE,
                  query: input.query,
                  ...(conversationId === undefined ? {} : { conversationId }),
                }
              : { serverId, limit: READ_PAGE, cursor: page.cursor },
          ),
        );
        found = { ...data, included };
      }
    }

    // TalkTo's sign-in is the user's and opens every chat; the agent gets only what is its own.
    const readable = new Map(
      found.included.conversations
        .filter(
          (each) =>
            each.kind === "channel" ||
            (registration !== null && each.participantIds.includes(registration.participantId)),
        )
        .map((each) => [each.id, each]),
    );
    const own = found.items.filter((message) => readable.has(message.conversationId));
    if (own.length === 0 && found.items.length > 0 && input.kind !== "search") {
      return yield* registration === null
        ? onlyChannels
        : invalid("That chat isn't one of this thread's own.");
    }
    const people = new Map(found.included.participants.map((each) => [each.id, each]));
    return {
      nextCursor: found.nextCursor,
      messages: own.map((message): ReadMessage => {
        const sender = people.get(message.senderId);
        const conversation = readable.get(message.conversationId)!;
        const limit =
          input.kind === "around" && message.id === input.messageId ? Infinity : READ_BODY_CHARS;
        return {
          id: message.id,
          from: sender?.name ?? message.senderId,
          ...(sender?.kind === "person"
            ? { fromKind: "person" as const }
            : { fromKind: "agent" as const, agentType: sender?.agentType ?? "unknown" }),
          in: conversation.kind === "channel" ? `#${conversation.name}` : "direct",
          conversationId: message.conversationId,
          sentAt: message.createdAt,
          text: message.body.slice(0, limit),
          ...(message.body.length > limit ? { charactersCut: message.body.length - limit } : {}),
        };
      }),
    };
  });

  return TalkTo.of({
    register: Effect.fn("TalkTo.register")((threadId, input) =>
      registering.withLock(threadId, register(threadId, input)),
    ),
    send,
    read,
    leave: Effect.fn("TalkTo.leave")(
      function* (threadId) {
        const registration = yield* activeRegistration(threadId);
        if (registration === null) return null;
        yield* own(registrations.end(threadId));
        yield* deliveries.unfollow(threadId);
        return {
          name: registration.name,
          participantId: registration.participantId,
          server: registration.serverName,
        };
      },
      (effect, threadId) => registering.withLock(threadId, effect),
    ),
  });
});

/** One instance: the tools and the background delivery share it. */
export const layer = Layer.effect(TalkTo, make).pipe(
  Layer.provide(TalkToDeliveries.layer),
  Layer.provide(Layer.mergeAll(TalkToRegistrations.layer, TalkToClient.layer, TalkToNotices.layer)),
);
