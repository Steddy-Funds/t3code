// Carries a remote desktop's preview traffic to this machine's loopback ports, one TCP
// connection per WebSocket. Raw bytes, so pages keep their own origin, HMR sockets and TLS.
// With `threadId` and `serviceJobId` it carries a sandbox service instead, and never dials here.
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import {
  allowsPreviewTunnel,
  AuthTerminalOperateScope,
  type ComputeFailure,
  PreviewService,
  type ThreadId,
} from "@t3tools/contracts";
import { makeOwnsConnection } from "@t3tools/shared/loopbackOwner";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import type { ComputeActor } from "../compute/ComputePorts.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { failure } from "../compute/Core.ts";
import { makePublicProxy, refuse, socksReply } from "../htmlRender/publicProxy.ts";
import { requestUrl } from "../requestUrl.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { loopbackUrl } from "./Manager.ts";

const PREVIEW_TUNNEL_ROUTE = "/api/preview/tunnel";
/**
 * Marks a refusal about the port itself, so a client can tell "nothing listens there" from a proxy
 * in front of the environment answering 502 because the environment is down.
 */
export const PREVIEW_TUNNEL_PORT_REFUSED_HEADER = "x-t3-tunnel-port-refused";
/** Marks a refusal because the tunnel is switched off here, by the setting or by policy. */
export const PREVIEW_TUNNEL_DISABLED_HEADER = "x-t3-tunnel-disabled";

const CONNECT_TIMEOUT = "5 seconds";

export class PreviewTunnelPortRefusedError extends Schema.TaggedError<PreviewTunnelPortRefusedError>()(
  "PreviewTunnelPortRefusedError",
  { port: Schema.Number },
) {
  override get message(): string {
    return `Port ${this.port} is this T3 Code server's own port.`;
  }
}

export class PreviewTunnelDisabledError extends Schema.TaggedError<PreviewTunnelDisabledError>()(
  "PreviewTunnelDisabledError",
  {},
) {
  override get message(): string {
    return "The preview tunnel is turned off on this T3 Code server.";
  }
}

export class PreviewTunnelConnectError extends Schema.TaggedError<PreviewTunnelConnectError>()(
  "PreviewTunnelConnectError",
  { port: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Nothing accepted a connection on loopback port ${this.port}.`;
  }
}

export class PreviewTunnelServiceError extends Schema.TaggedError<PreviewTunnelServiceError>()(
  "PreviewTunnelServiceError",
  { port: Schema.Number, denied: Schema.Boolean },
) {
  override get message(): string {
    return this.denied
      ? `You may not open port ${this.port} of this thread's sandbox.`
      : `This tab's sandbox runs no service on port ${this.port}.`;
  }
}

export class PreviewTunnel extends Context.Service<
  PreviewTunnel,
  {
    readonly enabled: Effect.Effect<boolean>;
    /** Connects to a loopback port. `servedPort` is the port the request arrived on. */
    readonly connect: (input: {
      readonly port: number;
      readonly servedPort: number | undefined;
    }) => Effect.Effect<
      { readonly reader: Socket.Reader; readonly writer: Socket.Writer },
      PreviewTunnelDisabledError | PreviewTunnelPortRefusedError | PreviewTunnelConnectError,
      Scope.Scope
    >;
    /**
     * Connects a page of the service `serviceJobId` to `port`, which any service of its sandbox may
     * hold. Checks that `actor` may reach that one now; the stream keeps checking while it is open.
     */
    readonly connectService: (
      actor: ComputeActor,
      page: PreviewService,
    ) => Effect.Effect<
      (
        outgoing: Stream.Stream<Uint8Array, ComputeFailure>,
      ) => Stream.Stream<Uint8Array, ComputeFailure>,
      PreviewTunnelDisabledError | PreviewTunnelServiceError
    >;
    /**
     * A SOCKS5 listener for the server's own browser. Everything goes out through the sandbox of
     * `threadId`: localhost by the checks of `connectService`, and of the rest public addresses only.
     * `outdated` tells whether the linked machine that runs the sandbox last refused a public address
     * because its T3 Code is too old to connect to one.
     */
    readonly sandboxProxy: (
      threadId: ThreadId,
    ) => Effect.Effect<
      { readonly port: number; readonly outdated: () => boolean },
      Error,
      Scope.Scope
    >;
    /**
     * Subscribes now, before `connect` reads the setting, so a switch-off during dialling isn't
     * missed. The returned effect completes once the tunnel is switched off.
     */
    readonly watchTurnedOff: Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
  }
>()("t3/preview/PreviewTunnel") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService;
  const compute = yield* ComputeService;
  const ownsConnection = yield* makeOwnsConnection;
  const managedPolicy = serverSettings.managedPolicy;
  const allowedBy = (settings: { readonly enablePreviewTunnel: boolean }) =>
    allowsPreviewTunnel({ settings, managedPolicy });
  // Unreadable settings fail closed: the tunnel is raw TCP into the host.
  const enabled = serverSettings.getSettings.pipe(
    Effect.map(allowedBy),
    Effect.orElseSucceed(() => false),
  );
  const watchTurnedOff = serverSettings.subscribeChanges.pipe(
    Effect.map((changes) =>
      changes.pipe(
        Stream.filter((settings) => !allowedBy(settings)),
        Stream.runHead,
        // A change stream that ends without switching the tunnel off never does.
        Effect.flatMap((change) => (Option.isSome(change) ? Effect.void : Effect.never)),
      ),
    ),
  );

  const dial = Effect.fnUntraced(function* (host: string, port: number) {
    const socket = yield* NodeSocket.makeNet({ host, port, openTimeout: CONNECT_TIMEOUT });
    return { reader: yield* socket.reader, writer: yield* socket.writer };
  });

  const connect: PreviewTunnel["Service"]["connect"] = Effect.fn("PreviewTunnel.connect")(
    function* ({ port, servedPort }) {
      yield* Effect.annotateCurrentSpan({ port });
      if (!(yield* enabled)) return yield* new PreviewTunnelDisabledError();
      // Tunnelling to this server would hand the page an unauthenticated loopback client.
      if (port === servedPort) {
        return yield* new PreviewTunnelPortRefusedError({ port });
      }
      return yield* dial("127.0.0.1", port).pipe(
        Effect.catch(() => dial("::1", port)),
        Effect.mapError((cause) => new PreviewTunnelConnectError({ port, cause })),
      );
    },
  );

  const connectService: PreviewTunnel["Service"]["connectService"] = Effect.fn(
    "PreviewTunnel.connectService",
  )(function* (actor, { threadId, serviceJobId, port }) {
    if (!(yield* enabled)) return yield* new PreviewTunnelDisabledError();
    const service = yield* compute
      .service(actor, { threadId, port, tabJobId: serviceJobId })
      .pipe(
        Effect.mapError(
          ({ code }) => new PreviewTunnelServiceError({ port, denied: code === "denied" }),
        ),
      );
    if (!service) return yield* new PreviewTunnelServiceError({ port, denied: false });
    return (outgoing) => compute.tunnel(actor, service, outgoing);
  });

  const sandboxProxy: PreviewTunnel["Service"]["sandboxProxy"] = Effect.fn(
    "PreviewTunnel.sandboxProxy",
  )(function* (threadId) {
    const actor = { kind: "thread", threadId } as const;
    const context = yield* Effect.context<never>();
    const runFork = Effect.runForkWith(context);
    // On macOS each check runs a command, and a page can open dozens of connections at once.
    const checks = yield* Semaphore.make(4);
    let outdated = false;
    const openLocal = Effect.fnUntraced(function* (port: number) {
      const service = yield* compute.service(actor, { threadId, port });
      return service && (yield* connectService(actor, service));
    });
    const carry = Effect.fnUntraced(function* (client: NodeNet.Socket, host: string, port: number) {
      const local = loopbackUrl(`http://${NodeNet.isIPv6(host) ? `[${host}]` : host}/`) !== null;
      const turnedOff = local ? yield* watchTurnedOff : Effect.never;
      const open: Effect.Success<ReturnType<typeof connectService>> | null = local
        ? yield* openLocal(port)
        : (outgoing) => compute.connect(actor, { threadId, host, port }, outgoing);
      if (!open) return refuse(client, 2);
      let connected = local;
      if (connected) client.write(socksReply(0));
      yield* carrySocket(client, (outgoing) =>
        open(outgoing).pipe(
          Stream.mapEffect((bytes) =>
            Effect.sync(() => {
              if (connected) return bytes;
              connected = true;
              client.write(socksReply(0));
              return bytes.subarray(1);
            }),
          ),
        ),
      ).pipe(
        Effect.raceFirst(turnedOff),
        Effect.catch(({ code }) =>
          Effect.sync(() => {
            if (!connected) refuse(client, 2);
            if (!local) outdated = code === "unsupported_surface";
          }),
        ),
        Effect.ignoreCause,
      );
      client.destroySoon();
    }, Effect.scoped);
    const { port } = yield* makePublicProxy({
      // Chromium can't sign in to a SOCKS5 proxy, and other users of this machine reach its loopback.
      admits: (client) => Effect.runPromiseWith(context)(checks.withPermit(ownsConnection(client))),
      carry: (client, { host, port, rest }) => {
        client.pause();
        if (rest.length > 0) client.unshift(rest);
        runFork(
          carry(client, host, port).pipe(
            Effect.catchCause(() => Effect.sync(() => refuse(client, 2))),
          ),
        );
      },
    });
    return { port, outdated: () => outdated };
  });

  return PreviewTunnel.of({ enabled, connect, connectService, sandboxProxy, watchTurnedOff });
});

export const layer = Layer.effect(PreviewTunnel, make);

const SEND_HIGH_WATER_BYTES = 1024 * 1024;

// Effect's WebSocket writer never waits for its send buffer, so a slow client would queue a
// whole response in memory. `ws` writes its frames to the upgraded TCP socket; wait on that.
const drained = (connection: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (connection.writableLength <= SEND_HIGH_WATER_BYTES || connection.destroyed) {
      return resume(Effect.void);
    }
    const stopWaiting = () => connection.off("drain", done).off("close", done);
    const done = () => {
      stopWaiting();
      resume(Effect.void);
    };
    connection.on("drain", done).on("close", done);
    return Effect.sync(stopWaiting);
  });

const pump =
  /* Runs for the life of the connection; a span per direction adds no diagnostic value. */
  Effect.fnUntraced(function* (
    reader: Socket.Reader,
    writer: Socket.Writer,
    backpressure: Effect.Effect<void> = Effect.void,
  ) {
    while (true) {
      yield* writer.writeAll(yield* reader.pull);
      yield* backpressure;
    }
  });

const closed = (connection: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (connection.destroyed) return resume(Effect.void);
    const done = () => resume(Effect.void);
    connection.once("close", done);
    return Effect.sync(() => connection.off("close", done));
  });

/** Sends what arrives on `client` into a sandbox and writes the answer back, until either ends. */
export const carrySocket = (
  client: NodeNet.Socket,
  open: (
    outgoing: Stream.Stream<Uint8Array, ComputeFailure>,
  ) => Stream.Stream<Uint8Array, ComputeFailure>,
) =>
  open(
    EffectNodeStream.fromReadable<Uint8Array, ComputeFailure>({
      evaluate: () => client,
      onError: () => failure("unavailable", "channel"),
      closeOnDone: false,
    }),
  ).pipe(
    Stream.runForEach((bytes) =>
      Effect.sync(() => client.write(bytes)).pipe(Effect.andThen(drained(client))),
    ),
    Effect.raceFirst(closed(client)),
  );

const decodeService = Schema.decodeUnknownOption(PreviewService);

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const query = Option.getOrUndefined(url)?.searchParams;
  const port = Number(query?.get("port") ?? Number.NaN);
  const threadId = query?.get("threadId") ?? null;
  const serviceJobId = query?.get("serviceJobId") ?? null;
  const forService = threadId !== null || serviceJobId !== null;
  const service = Option.getOrUndefined(decodeService({ threadId, serviceJobId, port }));
  if (
    request.headers.upgrade?.toLowerCase() !== "websocket" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    (forService && !service)
  ) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const sessions = yield* SessionStore.SessionStore;
  const tunnel = yield* PreviewTunnel;
  const connection = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const servedPort = connection.localPort;
  return yield* Effect.gen(function* () {
    const turnedOff = yield* tunnel.watchTurnedOff;
    // A tunnel is raw TCP, so it closes with its session like the RPC socket.
    // So does switching the tunnel off.
    const ended = Effect.raceFirst(
      sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint),
      turnedOff,
    );
    if (service) {
      const { sessionId, scopes } = session;
      const open = yield* tunnel.connectService({ kind: "client", sessionId, scopes }, service);
      const client = yield* request.upgrade;
      const pull = yield* Socket.readerBytes(client);
      const writer = yield* client.writer;
      const outgoing = Stream.fromEffectRepeat(pull).pipe(
        Stream.flatMap(Stream.fromIterable),
        Stream.mapError(() => failure("unavailable", "channel")),
      );
      yield* open(outgoing).pipe(
        Stream.runForEach((bytes) => writer.write(bytes).pipe(Effect.andThen(drained(connection)))),
        // The worker keeps answering after a client stops sending, so watch the socket itself.
        Effect.raceFirst(closed(connection)),
        Effect.raceFirst(ended),
        Effect.ignoreCause,
      );
      return HttpServerResponse.empty();
    }
    // Dialled before the upgrade so a dead port fails the handshake instead of an open socket.
    const upstream = yield* tunnel.connect({ port, servedPort });
    const client = yield* request.upgrade;
    const clientReader = yield* client.reader;
    const clientWriter = yield* client.writer;
    yield* Effect.raceFirst(
      Effect.raceFirst(
        pump(upstream.reader, clientWriter, drained(connection)),
        pump(clientReader, upstream.writer),
      ),
      ended,
    ).pipe(Effect.ignoreCause);
    return HttpServerResponse.empty();
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      PreviewTunnelDisabledError: (error) =>
        Effect.succeed(
          HttpServerResponse.text(error.message, { status: 403, headers: DISABLED_HEADERS }),
        ),
      PreviewTunnelPortRefusedError: (error) =>
        Effect.succeed(
          HttpServerResponse.text(error.message, { status: 403, headers: PORT_REFUSED_HEADERS }),
        ),
      PreviewTunnelServiceError: (error) =>
        Effect.succeed(
          HttpServerResponse.text(
            error.message,
            error.denied ? { status: 403 } : { status: 404, headers: PORT_REFUSED_HEADERS },
          ),
        ),
      // Desktop dials a dead port to check for a shared machine, and intrusion filters block on 403.
      // Not 502: Cloudflare, in front of T3 Connect, swaps an origin 502 for its own page.
      PreviewTunnelConnectError: (error) =>
        Effect.succeed(
          HttpServerResponse.text(error.message, { status: 404, headers: PORT_REFUSED_HEADERS }),
        ),
    }),
  );
});

const PORT_REFUSED_HEADERS = { [PREVIEW_TUNNEL_PORT_REFUSED_HEADER]: "1" };
const DISABLED_HEADERS = { [PREVIEW_TUNNEL_DISABLED_HEADER]: "1" };

export const routeLayer = HttpRouter.add("GET", PREVIEW_TUNNEL_ROUTE, handler);
