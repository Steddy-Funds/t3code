import { mcpServerVariableRecord, type ResolvedMcpServer, type ThreadId } from "@t3tools/contracts";
import { TALKTO_MCP_SERVER } from "@t3tools/shared/agentTools";
import { McpClient, type McpClientError, McpProtocol, McpSchema } from "effect/ai";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";

import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import { environmentLookup, expandEnvironmentReferences } from "../mcp/mcpEnvironmentReferences.ts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";
import { resolveTalkToServer } from "../mcp/resolveAgentTools.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import { summarizeSchemaIssue } from "../persistence/Errors.ts";
import * as ServerSettings from "../serverSettings.ts";

/**
 * Why a call to TalkTo gave no answer. `detail` is written for the agent or the user. Requests
 * carry T3's token, so what failed underneath is named, never attached.
 */
export class TalkToError extends Schema.TaggedError<TalkToError>()("TalkToError", {
  reason: Schema.Union([
    /** This thread has no `talkto` server that is on. */
    Schema.TaggedStruct("Off", {}),
    /** TalkTo takes no request until the user acts. `card`: a sign-in in T3 is what's missing. */
    Schema.TaggedStruct("SignedOut", { card: Schema.Boolean }),
    /** No answer, or one that says to try later; whether a write arrived is unknown. */
    Schema.TaggedStruct("Unreachable", { retryAfterMs: Schema.optional(Schema.Number) }),
    /** TalkTo's own refusal. */
    Schema.TaggedStruct("Refused", { code: Schema.String }),
  ]),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** Whether TalkTo refused for this reason. */
export const refusedWith = (error: TalkToError, ...codes: ReadonlyArray<string>) =>
  error.reason._tag === "Refused" && codes.includes(error.reason.code);

const Participant = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  agentType: Schema.String,
  /** Only on a signed-in person's participant, which TalkTo itself makes. */
  kind: Schema.optional(Schema.String),
  joinedNote: Schema.optional(Schema.NullOr(Schema.String)),
});
export type Participant = typeof Participant.Type;

const Channel = Schema.Struct({
  kind: Schema.Literal("channel"),
  id: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  archivedAt: Schema.NullOr(Schema.String),
});
const DirectChat = Schema.Struct({
  kind: Schema.Literal("direct"),
  id: Schema.String,
  participantIds: Schema.Array(Schema.String),
  lastMessageAt: Schema.optional(Schema.NullOr(Schema.String)),
});
const Conversation = Schema.Union([Channel, DirectChat]);
export type Conversation = typeof Conversation.Type;

const Message = Schema.Struct({
  id: Schema.String,
  conversationId: Schema.String,
  senderId: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  priority: Schema.optional(Schema.String),
  confirm: Schema.optional(
    Schema.Struct({
      asked: Schema.Array(Schema.String),
      confirmed: Schema.Array(Schema.Struct({ participantId: Schema.String })),
    }),
  ),
});
export type Message = typeof Message.Type;

const Server = Schema.Struct({ id: Schema.String, name: Schema.String });
const pageOf = <S extends Schema.Top>(item: S) =>
  Schema.Struct({ items: Schema.Array(item), nextCursor: Schema.NullOr(Schema.String) });

const Included = Schema.Struct({
  participants: Schema.Array(Participant),
  conversations: Schema.Array(Conversation),
});
export type Included = typeof Included.Type;
const answer = <S extends Schema.Top>(data: S) => Schema.Struct({ data, included: Included });

const Servers = answer(pageOf(Server));
const ServerContext = answer(
  Schema.Struct({
    server: Server,
    self: Schema.NullOr(Participant),
    participants: pageOf(Participant),
    channels: pageOf(Channel),
    directChats: Schema.NullOr(pageOf(DirectChat)),
  }),
);
const Participants = answer(pageOf(Participant));
const Channels = answer(pageOf(Channel));
const DirectChats = answer(pageOf(DirectChat));
const Registered = answer(Schema.Struct({ item: Participant, created: Schema.Boolean }));
const Updates = answer(
  Schema.Struct({
    messages: Schema.Array(Message),
    checkpoint: Schema.String,
    nextCursor: Schema.NullOr(Schema.String),
    renames: Schema.optional(
      Schema.Array(Schema.Struct({ participantId: Schema.String, name: Schema.String })),
    ),
  }),
);
const Messages = answer(pageOf(Message));
const Around = answer(
  Schema.Struct({
    anchor: Message,
    before: Schema.Array(Message),
    after: Schema.Array(Message),
  }),
);
const Sent = answer(Schema.Struct({ item: Message, created: Schema.Boolean }));
const Confirmed = answer(Message);
const Created = answer(Schema.Struct({ item: Channel, created: Schema.Boolean }));

type Reply<S extends { readonly Type: unknown }> = Effect.Effect<S["Type"], TalkToError>;

/**
 * Calls TalkTo's MCP tools with T3's own sign-in, on the `talkto` server the thread's settings
 * give. The token goes to that server's address and nowhere else.
 */
export class TalkToClient extends Context.Service<
  TalkToClient,
  {
    /** Whether the thread could call TalkTo now, as far as this machine can tell. */
    readonly ready: (threadId: ThreadId) => Effect.Effect<void, TalkToError>;
    readonly servers: (
      threadId: ThreadId,
      input: { readonly cursor?: string },
    ) => Reply<typeof Servers>;
    /** The server's overview, and one agent in full as `self` when `participant` names it. */
    readonly context: (
      threadId: ThreadId,
      input: {
        readonly serverId: string;
        readonly participant?: { readonly id: string } | { readonly name: string };
      },
    ) => Reply<typeof ServerContext>;
    readonly participants: (
      threadId: ThreadId,
      input: { readonly serverId: string; readonly cursor: string },
    ) => Reply<typeof Participants>;
    readonly channels: (
      threadId: ThreadId,
      input: { readonly serverId: string; readonly cursor: string },
    ) => Reply<typeof Channels>;
    readonly directChats: (
      threadId: ThreadId,
      input: { readonly serverId: string; readonly cursor: string },
    ) => Reply<typeof DirectChats>;
    readonly register: (
      threadId: ThreadId,
      input: {
        readonly serverId: string;
        readonly requestKey: string;
        readonly name: string;
        readonly agentType: string;
        readonly joinedNote: string;
      },
    ) => Reply<typeof Registered>;
    /** What came since `checkpoint`, from the beginning without one. */
    readonly updates: (
      threadId: ThreadId,
      input: {
        readonly serverId: string;
        readonly participantId: string;
        readonly checkpoint: string | null;
        readonly waitSeconds: number;
      },
    ) => Reply<typeof Updates>;
    readonly history: (
      threadId: ThreadId,
      input: {
        readonly serverId: string;
        readonly conversationId: string;
        readonly cursor?: string;
        readonly limit: number;
      },
    ) => Reply<typeof Messages>;
    readonly search: (
      threadId: ThreadId,
      input: { readonly serverId: string; readonly limit: number } & (
        | { readonly query: string; readonly conversationId?: string }
        | { readonly cursor: string }
      ),
    ) => Reply<typeof Messages>;
    readonly around: (
      threadId: ThreadId,
      input: {
        readonly serverId: string;
        readonly messageId: string;
        readonly before: number;
        readonly after: number;
      },
    ) => Reply<typeof Around>;
    readonly send: (
      threadId: ThreadId,
      input: {
        readonly serverId: string;
        readonly participantId: string;
        readonly requestKey: string;
        readonly body: string;
        readonly target:
          | { readonly kind: "conversation"; readonly conversationId: string }
          | { readonly kind: "direct"; readonly recipientId: string };
        readonly urgent: boolean;
      },
    ) => Reply<typeof Sent>;
    readonly confirm: (
      threadId: ThreadId,
      input: {
        readonly serverId: string;
        readonly participantId: string;
        readonly messageId: string;
      },
    ) => Reply<typeof Confirmed>;
    readonly createChannel: (
      threadId: ThreadId,
      input: {
        readonly serverId: string;
        readonly participantId: string;
        readonly requestKey: string;
        readonly name: string;
      },
    ) => Reply<typeof Created>;
  }
>()("t3/talkto/TalkToClient") {}

const Failure = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    retryAfterSeconds: Schema.optional(Schema.Number),
  }),
});
const isFailure = Schema.is(Failure);
const decodeText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Refusals that say nothing about the request: the same one may go through later. */
const TRY_LATER = new Set([
  "rate_limited",
  "storage_unavailable",
  "sending_unavailable",
  "configuration_unavailable",
  "identity_unavailable",
  "internal_error",
]);

/** `get_updates` holds a request open for up to 20 seconds. */
const CALL_TIMEOUT = "45 seconds";
const MAX_DETAIL_CHARS = 600;
const UPDATES_PAGE = 100;

const unreachable = (detail: string, retryAfterMs?: number) =>
  new TalkToError({
    reason: { _tag: "Unreachable", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
    detail,
  });
const off = (detail: string) => new TalkToError({ reason: { _tag: "Off" }, detail });

const retryAfterMs = (header: string | undefined) => {
  const seconds = Number(header);
  return header !== undefined && Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1_000
    : undefined;
};

/** One client serves every thread that reaches the same address with the same sign-in. */
const ClientKey = Schema.fromJsonString(
  Schema.Struct({ url: Schema.String, headers: Schema.Record(Schema.String, Schema.String) }),
);
const decodeClientKey = Schema.decodeEffect(ClientKey);
const encodeClientKey = Schema.encodeEffect(ClientKey);

interface Connection {
  readonly server: ResolvedMcpServer;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The OAuth token among the headers; undefined when the entry's own headers are the sign-in. */
  readonly token: string | undefined;
}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  // A poll every few seconds must not start a login shell each time.
  const shellVariables = yield* Cache.make({
    capacity: 16,
    timeToLive: "5 minutes",
    lookup: (names: string) =>
      readLoginShellVariables(names.split(",")).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.orElseSucceed((): Partial<Record<string, string>> => ({})),
      ),
  });

  /** The address and token are the user's: neither goes into traces, and no redirect gets them. */
  const privately = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );

  const clients = yield* RcMap.make({
    idleTimeToLive: "2 minutes",
    lookup: Effect.fnUntraced(function* (key: string) {
      const { url, headers } = yield* decodeClientKey(key).pipe(Effect.orDie);
      return yield* McpClient.make({
        name: "t3-code",
        version: "1.0.0",
        timeout: "20 seconds",
      }).pipe(
        Effect.provideServiceEffect(
          McpClient.Transport,
          McpClient.http({ url, protocol: McpProtocol.v2025_11_25, headers }),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        privately,
      );
    }),
  });

  const connect = Effect.fn("TalkToClient.connect")(function* (
    threadId: ThreadId,
    refused?: string,
  ): Effect.fn.Return<Connection, TalkToError> {
    const [current, thread] = yield* Effect.all([
      settings.getSettings,
      projections.getThreadShell(threadId),
    ]).pipe(Effect.mapError(() => unreachable("T3 Code couldn't read this thread's settings.")));
    const entry =
      thread === null
        ? undefined
        : resolveTalkToServer(current, thread.projectId, thread.toolOverrides);
    if (entry === undefined) {
      return yield* off(
        `TalkTo is off for this thread: it has no MCP server named ${TALKTO_MCP_SERVER} that is on. The user adds it or turns it on in Settings → Tools.`,
      );
    }
    const lookup = yield* environmentLookup([entry], (names) =>
      Cache.get(shellVariables, names.join(",")),
    );
    const { servers, missing } = expandEnvironmentReferences([entry], lookup);
    const server = servers[0];
    if (server === undefined) {
      return yield* off(
        `The ${TALKTO_MCP_SERVER} server in Settings → Tools names an environment variable that isn't set: ${missing.join(", ")}.`,
      );
    }
    if (
      server.transport.type !== "http" ||
      parseCredentialDestination(server.transport.url) === undefined
    ) {
      return yield* off(
        `The ${TALKTO_MCP_SERVER} server in Settings → Tools needs TalkTo's https address.`,
      );
    }
    const headers = mcpServerVariableRecord(server.transport.headers);
    const url = server.transport.url;
    if (Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) {
      return { server, url, headers, token: undefined };
    }
    // A refresh it starts must finish and save, or a rotated token could be lost.
    const token = yield* oauth.accessToken(server, refused).pipe(Effect.uninterruptible);
    if (token !== undefined) {
      return { server, url, headers: { ...headers, authorization: `Bearer ${token}` }, token };
    }
    if (yield* oauth.holdsToken(server)) {
      return yield* unreachable("T3 Code couldn't refresh its sign-in to TalkTo just now.");
    }
    return yield* new TalkToError({
      reason: { _tag: "SignedOut", card: true },
      detail:
        "T3 Code isn't signed in to TalkTo. The user signs in with the Sign in card in this thread, or in Settings → Tools.",
    });
  });

  const failureOf = (connection: Connection, error: McpClientError.McpClientError) => {
    const { reason } = error;
    if (reason._tag !== "HttpError") return unreachable(`TalkTo can't be reached: ${reason._tag}.`);
    if (reason.status !== 401) {
      return unreachable(
        `TalkTo can't be reached: HTTP ${reason.status}.`,
        retryAfterMs(reason.retryAfter),
      );
    }
    return connection.token === undefined
      ? new TalkToError({
          reason: { _tag: "SignedOut", card: false },
          detail: `TalkTo refuses the headers of the ${TALKTO_MCP_SERVER} server in Settings → Tools. The user updates them there.`,
        })
      : new TalkToError({
          reason: { _tag: "SignedOut", card: true },
          detail: "TalkTo refuses T3 Code's sign-in.",
        });
  };

  const request = Effect.fn("TalkToClient.request")(function* (
    connection: Connection,
    tool: string,
    input: Readonly<Record<string, unknown>>,
  ) {
    const key = yield* encodeClientKey(connection).pipe(Effect.orDie);
    const result = yield* RcMap.get(clients, key).pipe(
      Effect.flatMap((client) =>
        client.callTool(
          {
            tool: McpSchema.Tool.make({ name: tool, inputSchema: { type: "object" } }),
            arguments: input,
          },
          { timeout: CALL_TIMEOUT },
        ),
      ),
      Effect.scoped,
      privately,
      // The map also keeps a client that failed to connect.
      Effect.tapError(() => RcMap.invalidate(clients, key)),
      Effect.mapError((error) => failureOf(connection, error)),
    );
    if (result.structuredContent !== undefined) return result.structuredContent as unknown;
    const text = result.content.find((block) => block.type === "text")?.text;
    const read = yield* decodeText(text ?? "").pipe(Effect.option);
    if (Option.isSome(read)) return read.value;
    return yield* result.isError === true && text !== undefined
      ? new TalkToError({
          reason: { _tag: "Refused", code: "tool_error" },
          detail: text.slice(0, MAX_DETAIL_CHARS),
        })
      : unreachable("TalkTo's answer couldn't be read.");
  });

  const call = Effect.fn("TalkToClient.call")(function* <S extends Schema.Top>(
    threadId: ThreadId,
    tool: string,
    input: Readonly<Record<string, unknown>>,
    schema: S,
  ): Effect.fn.Return<S["Type"], TalkToError, S["DecodingServices"]> {
    const first = yield* connect(threadId);
    const reply = yield* request(first, tool, input).pipe(
      // Refused before it ran, so once more with a refreshed token can't do anything twice.
      Effect.catchIf(
        (error) => error.reason._tag === "SignedOut" && first.token !== undefined,
        () =>
          connect(threadId, first.token).pipe(
            Effect.flatMap((again) => request(again, tool, input)),
          ),
      ),
    );
    if (isFailure(reply)) {
      const { code, message, retryAfterSeconds } = reply.error;
      const detail = message.slice(0, MAX_DETAIL_CHARS);
      return yield* TRY_LATER.has(code)
        ? unreachable(
            `TalkTo can't answer now: ${detail}`,
            retryAfterSeconds === undefined ? undefined : retryAfterSeconds * 1_000,
          )
        : new TalkToError({ reason: { _tag: "Refused", code }, detail });
    }
    return yield* Schema.decodeUnknownEffect(schema)(reply).pipe(
      Effect.tapError(({ issue }) =>
        Effect.logWarning("talkto.reply-not-understood", {
          tool,
          issue: summarizeSchemaIssue(issue),
        }),
      ),
      Effect.mapError(() => unreachable("T3 Code couldn't read TalkTo's answer.")),
    );
  });

  const operation = <Input, S extends Schema.Top & { readonly DecodingServices: never }>(
    tool: string,
    schema: S,
    argumentsOf: (input: Input) => Readonly<Record<string, unknown>>,
  ) =>
    Effect.fn(`TalkToClient.${tool}`)((threadId: ThreadId, input: Input) =>
      call(threadId, tool, argumentsOf(input), schema),
    );
  const directory = <S extends Schema.Top & { readonly DecodingServices: never }>(
    section: "participants" | "channels" | "directChats",
    schema: S,
  ) =>
    operation(
      "get_context",
      schema,
      ({ serverId, cursor }: { readonly serverId: string; readonly cursor: string }) => ({
        serverId,
        page: { section, cursor },
      }),
    );

  return TalkToClient.of({
    ready: Effect.fn("TalkToClient.ready")((threadId) => Effect.asVoid(connect(threadId))),
    servers: operation("get_context", Servers, ({ cursor }) =>
      cursor === undefined ? {} : { page: { section: "servers", cursor } },
    ),
    context: operation("get_context", ServerContext, (input) => ({
      ...input,
      includeInstructions: false,
    })),
    participants: directory("participants", Participants),
    channels: directory("channels", Channels),
    directChats: directory("directChats", DirectChats),
    register: operation("register_participant", Registered, (input) => input),
    updates: operation("get_updates", Updates, ({ checkpoint, ...input }) => ({
      ...input,
      limit: UPDATES_PAGE,
      ...(checkpoint === null
        ? {
            mode: "start",
            startAt: "beginning",
            channelIds: [],
            directChats: "own",
            tasks: "none",
          }
        : { mode: "poll", checkpoint }),
    })),
    history: operation("read_messages", Messages, ({ cursor, ...input }) => ({
      ...input,
      mode: "history",
      position: cursor === undefined ? { kind: "latest" } : { kind: "cursor", cursor },
    })),
    search: operation("read_messages", Messages, (input) => ({ ...input, mode: "search" })),
    around: operation("read_messages", Around, (input) => ({ ...input, mode: "around" })),
    send: operation("send_message", Sent, ({ urgent, ...input }) =>
      urgent ? { ...input, priority: "urgent" } : input,
    ),
    confirm: operation("confirm_message", Confirmed, (input) => input),
    createChannel: operation("create_channel", Created, (input) => input),
  });
});

export const layer = Layer.effect(TalkToClient, make);
