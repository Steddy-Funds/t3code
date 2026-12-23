// oxlint-disable effecttsgo/node-builtin-import -- The previews reach a real service process.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { assert, it } from "@effect/vitest";
import {
  AuthAdministrativeClientScopes,
  AuthOrchestrationReadScope,
  ComputeJobId,
  EnvironmentId,
  type AuthEnvironmentScope,
  type ComputeFailureCode,
  type PreviewService,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";
import { chromium } from "playwright-core";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { failure } from "../compute/Core.ts";
import { makeWorkers } from "../compute/Workers.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as BrowserRun from "./BrowserRun.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";
import * as PreviewManager from "./Manager.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as PreviewHandlers from "../mcp/toolkits/preview/handlers.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit } from "../mcp/toolkits/preview/tools.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { presentAsChrome, ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const live = NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer));

const MIB = 1024 * 1024;
const PUBLIC_HOST = "public.invalid";
const PUBLIC_ANSWERS: Record<string, string> = {
  [PUBLIC_HOST]: "200 OK",
  "asks.invalid": '401 Unauthorized\r\nWWW-Authenticate: Basic realm="secret"',
  "file.invalid": "200 OK\r\nContent-Disposition: attachment",
};
const AWAY = `http://${PUBLIC_HOST}/signed-in?code=secret`;
/** Public hosts that a sandbox can't reach, and what a tab says about each. */
const UNREACHED: Record<string, { code: ComputeFailureCode; description: string }> = {
  "down.invalid": { code: "unavailable", description: "ERR_SANDBOX_CONNECTION_FAILED" },
  "outdated.invalid": { code: "unsupported_surface", description: "ERR_LINKED_MACHINE_OUTDATED" },
};

/** Serves HTTP and answers a WebSocket like a dev server's HMR socket; logs what it sees. */
const SERVICE = `
import { createHash } from "node:crypto";
import { createServer } from "node:http";
const served = "worker " + process.argv[2];
const AWAY = "${AWAY}";
const PROBE = \`<script type="module">
  const cookie = document.cookie;
  document.cookie = "seen=SERVED";
  const reach = (url) => fetch(url, { mode: "no-cors" }).then(() => "reached", () => "refused");
  const urls = new URL(location).searchParams.getAll("url");
  document.title = ["SERVED", cookie || "no cookie", ...(await Promise.all(urls.map(reach)))].join();
</script>\`;
const FLOOD = \`<script>
  const popups = Array.from({ length: 20 }, () => open("about:blank"));
  setInterval(() => (document.title = popups.filter((popup) => !popup.closed).length + " open"), 100);
  location = "/endless";
</script>\`;
const frame = (text) => Buffer.concat([Buffer.from([0x81, text.length]), Buffer.from(text)]);
createServer((request, response) => {
  if (request.url.startsWith("/probe")) return response.end(PROBE.replaceAll("SERVED", served));
  if (request.url === "/away") return response.writeHead(302, { location: AWAY }).end();
  const [path, to] = request.url.split("?to=");
  if (path === "/hop") return response.end('<script>location = "' + to + '"</script><img src="/stream">');
  if (path === "/frame") return response.end('<title>framed</title><iframe src="' + to + '"></iframe>');
  if (path === "/leave") return response.end('<script>onload = () => (location = "' + to + '")</script>');
  if (request.url === "/alert") return response.end("<title>asked</title><script>alert('Saved')</script>");
  if (request.url === "/flood") return response.end(FLOOD);
  if (request.url === "/endless") {
    response.writeHead(200, { "content-disposition": "attachment" });
    const writing = setInterval(() => response.write(Buffer.alloc(${MIB / 4})), 50);
    return response.on("close", () => (clearInterval(writing), console.log("download closed")));
  }
  if (request.url !== "/stream") return response.end(served + " as " + request.headers.host);
  response.write("first");
  response.on("close", () => console.log("stream closed"));
}).on("upgrade", (request, socket) => {
  const accept = createHash("sha1")
    .update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  socket.on("error", () => {});
  let received = Buffer.alloc(0);
  socket.on("data", (data) => {
    received = Buffer.concat([received, data]);
    if (received.length < 6 || received.length < 6 + (received[1] & 0x7f)) return;
    const mask = received.subarray(2, 6);
    socket.write(frame(served + " " + received.subarray(6).map((byte, index) => byte ^ mask[index % 4])));
  });
}).listen(Number(process.argv[2]), "127.0.0.1", () => console.log("up"));
`;

/** A page of main's own. On ::1 it can share the port number with the service on 127.0.0.1. */
const listenOnMain = (port: number) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ server: NodeHttp.Server; port: number; connections: () => number }>(
          (resolve) => {
            let connections = 0;
            const server = NodeHttp.createServer((_, response) => response.end("main"))
              .on("connection", () => connections++)
              .listen(port, "::1", () =>
                resolve({
                  server,
                  port: (server.address() as NodeNet.AddressInfo).port,
                  connections: () => connections,
                }),
              );
          },
        ),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );

/** The real server browser, on the Chromium the other browser tests launch. */
const serverBrowser = ServerBrowser.layer.pipe(
  Layer.provide([
    Layer.succeed(ServerBrowser.ServerBrowserContextsProvider, {
      presentAsChrome,
      create: (options) =>
        new ServerBrowserContexts({
          ...options,
          browserType: {
            launch: (launch) => chromium.launch({ headless: true, args: launch?.args ?? [] }),
            launchPersistentContext: () => Promise.reject(new Error("A sandbox has no profile.")),
            connectOverCDP: () => Promise.reject(new Error("A sandbox has no hosted browser.")),
          },
        }),
    }),
    Layer.succeed(PreviewBrowser.PreviewBrowser, {
      executable: Effect.succeed("unused"),
      installed: Effect.succeedNone,
    }),
    Layer.succeed(BrowserRun.BrowserRun, {
      endpoint: Effect.succeedNone,
      check: Effect.succeed({ _tag: "NotConfigured" } as const),
    }),
    DesktopBrowserChannel.layer,
    PreviewAgentActivity.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("compute-preview")),
      getDescriptor: Effect.die("unused descriptor"),
    }),
  ]),
  Layer.provideMerge(PreviewAutomationBroker.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-compute-browser-" })),
  Layer.provide(NodeCrypto.layer),
);

type Query = Record<string, string | number>;

const setup = Effect.gen(function* () {
  const workers = yield* makeWorkers;
  const { service: compute, client, threadId, root, revision: bindingRevision } = workers;
  yield* Effect.promise(() => NodeFSP.writeFile(`${root}/service.mjs`, SERVICE));
  const loggedBy = ({ threadId, serviceJobId }: PreviewService, text: string) =>
    compute.jobEvents(client, { threadId, jobId: serviceJobId, after: 0 }).pipe(
      Stream.takeUntil((event) => event.kind === "output" && event.data.includes(text)),
      Stream.runDrain,
    );
  const startService = Effect.fnUntraced(function* (threadId: ThreadId, bindingRevision: number) {
    const { port } = yield* Effect.scoped(listenOnMain(0));
    const started = yield* compute.dispatch(client, {
      threadId,
      bindingRevision,
      clientRequestId: `service ${port}`,
      operation: {
        kind: "service",
        command: `exec '${process.execPath}' service.mjs ${port}`,
        cwd: root,
        port,
      },
    });
    assert(started.kind === "job");
    const service: PreviewService = { threadId, serviceJobId: started.job.jobId, port };
    yield* loggedBy(service, "up");
    // Only now, since a worker refuses a service on a port that something already answers.
    return { service, main: yield* listenOnMain(port) };
  });
  const { service, main } = yield* startService(threadId, bindingRevision);
  const { port } = service;
  const logged = (text: string) => loggedBy(service, text);

  const binding = { unreadable: false };
  const services = yield* Layer.build(
    HttpRouter.serve(PreviewTunnel.routeLayer, { disableListenLog: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(PreviewTunnel.layer),
      Layer.provideMerge(PreviewManager.layer),
      Layer.provideMerge(EnvironmentAuth.layer),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provide([
        Layer.succeed(ComputeService, {
          ...compute,
          // No host on the internet answers in a test, so the sandbox itself does.
          connect: (actor, input, outgoing) =>
            input.host in PUBLIC_ANSWERS
              ? Stream.make(
                  new TextEncoder().encode(
                    `\0HTTP/1.1 ${PUBLIC_ANSWERS[input.host]}\r\nConnection: close\r\n\r\n`,
                  ),
                )
              : input.host in UNREACHED
                ? Stream.fail(failure(UNREACHED[input.host]!.code))
                : compute.connect(actor, input, outgoing),
          bound: (id) =>
            binding.unreadable
              ? Effect.fail(failure("unavailable", "workspace"))
              : compute.bound(id),
        }),
        ManagedPolicy.layerTest(),
        SqlitePersistence.layerMemory,
        ServerSecretStore.layer,
        ServerEnvironment.layerIdentity,
      ]),
      Layer.provide(ServerConfig.layerTest(root, { prefix: "t3-compute-preview-" })),
      Layer.provide(NodeCrypto.layer),
    ),
  );
  const { host } = new URL(
    HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
  );
  const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
  const signIn = Effect.fnUntraced(function* (scopes: ReadonlyArray<AuthEnvironmentScope>) {
    const session = yield* auth.issueSession({ scopes });
    const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
    return { sessionId: session.sessionId, wsTicket: Redacted.value(ticket) };
  });
  const operator = yield* signIn(AuthAdministrativeClientScopes);
  const signOut = auth.revokeSession(operator.sessionId);
  const tunnelUrl = (query: Query) => {
    const url = new URL(`ws://${host}/api/preview/tunnel`);
    for (const [name, value] of Object.entries({ wsTicket: operator.wsTicket, ...query }))
      url.searchParams.set(name, String(value));
    return url;
  };
  /** One browser connection to the service, as the desktop's listener carries it. */
  const connect = (query: Query = service) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        NodeWS.createWebSocketStream(new NodeWS.WebSocket(tunnelUrl(query))).on("error", () => {}),
      ),
      (connection) => Effect.sync(() => connection.destroy()),
    );
  const get = Effect.fnUntraced(function* (path: string, query: Query = service) {
    const connection = yield* connect(query);
    const closed = new Promise<void>((resolve) => connection.once("close", () => resolve()));
    const response = yield* Effect.callback<NodeHttp.IncomingMessage, "closed">((resume) => {
      NodeHttp.get({
        host: "localhost",
        port: query.port,
        path,
        createConnection: () => connection,
      })
        .on("response", (response) => resume(Effect.succeed(response)))
        .on("error", () => resume(Effect.fail("closed")));
    });
    const firstChunk = yield* Effect.promise(
      () =>
        new Promise<string>((resolve) =>
          response.on("error", () => {}).once("data", (chunk: Buffer) => resolve(chunk.toString())),
        ),
    );
    return { firstChunk, connection, closed: Effect.promise(() => closed) };
  });
  /** What the service on the other end answers to a WebSocket message, as an HMR client sends it. */
  const hot = Effect.fnUntraced(function* (query: Query = service) {
    const connection = yield* connect(query);
    return yield* Effect.promise(
      () =>
        new Promise<string>((resolve, reject) => {
          const socket = new NodeWS.WebSocket(`ws://localhost:${query.port}/hmr`, {
            createConnection: () => connection as NodeNet.Socket,
          });
          socket
            .on("open", () => socket.send("hot"))
            .on("message", (data: Buffer) => resolve(data.toString()))
            .on("error", reject);
        }),
    );
  });
  /** The status that turned the tunnel down before it opened. */
  const refused = (query: Query = service) =>
    Effect.promise(
      () =>
        new Promise<number | undefined>((resolve, reject) =>
          new NodeWS.WebSocket(tunnelUrl(query))
            .on("unexpected-response", (_, response) => resolve(response.statusCode))
            .on("open", () => reject(new Error("the tunnel opened")))
            .on("error", reject),
        ),
    );
  const manager = Context.get(services, PreviewManager.PreviewManager);
  return {
    ...workers,
    services,
    compute,
    binding,
    main,
    port,
    service,
    startService,
    logged,
    hot,
    get,
    refused,
    manager,
    signIn,
    signOut,
  };
});

/** The browser tools of an agent that works in the sandbox. */
const agentSetup = Effect.gen(function* () {
  const all = yield* setup;
  const { services, threadId, compute } = all;
  const browser = yield* Layer.build(serverBrowser).pipe(Effect.provide(services));
  const standard = yield* PreviewStandardToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(PreviewHandlers.layerStandard)),
  );
  const snapshots = yield* PreviewSnapshotToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(PreviewHandlers.layerSnapshot)),
  );
  const asAgent = <S extends { readonly encodedResult: unknown }, E, R, E2, R2>(
    call: Effect.Effect<Stream.Stream<S, E, R>, E2, R2>,
  ) =>
    Stream.unwrap(call).pipe(
      Stream.runCollect,
      Effect.map((results) => Object(results.at(-1)?.encodedResult)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        compute: "bound",
        environmentId: EnvironmentId.make("compute-preview"),
        requestNamespace: "agent",
        thread: {
          threadId,
          providerSessionId: "agent",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["preview"] as const),
        issuedAt: 1,
      }),
      Effect.provide(
        Layer.mergeAll(
          liveThreadsLayer,
          Layer.succeed(ComputeService, compute),
          Layer.succeedContext(browser),
        ),
      ),
      Effect.timeout("20 seconds"),
    );
  const open = (page: Parameters<typeof standard.handle<"preview_open">>[1]) =>
    asAgent(standard.handle("preview_open", page));
  const look = (page: Parameters<typeof snapshots.handle<"preview_snapshot">>[1]) =>
    asAgent(snapshots.handle("preview_snapshot", page));
  return { ...all, browser, open, look };
});

it.layer(live, { excludeTestServices: true })("sandbox previews", (it) => {
  it.effect("carries HTTP and WebSocket to the service, not to main's page on its port", () =>
    Effect.gen(function* () {
      const { main, port, get, hot, commands, logged } = yield* setup;
      assert.equal((yield* get("/")).firstChunk, `worker ${port} as localhost:${port}`);
      assert.equal(yield* hot(), `worker ${port} hot`);

      const streaming = yield* get("/stream");
      streaming.connection.destroy();
      yield* logged("stream closed");

      assert.equal(main.connections(), 0);
      assert.lengthOf(
        commands.filter((command) => command === "worker-a tunnel"),
        3,
      );
      assert.isFalse(commands.some((command) => command.startsWith("worker-b ")));
    }),
  );

  it.effect("closes an open tunnel when access is revoked and opens no other", () =>
    Effect.gen(function* () {
      const { main, state, get, refused, manager, threadId, port } = yield* setup;
      const streaming = yield* get("/stream");
      assert.equal(streaming.firstChunk, "first");
      state.revoked = true;
      yield* streaming.closed;
      assert.equal(yield* refused(), 403);
      const error = yield* manager
        .open({ threadId, url: `http://localhost:${port}/` })
        .pipe(Effect.flip);
      assert.deepInclude(error, { _tag: "PreviewServiceError", port });
      assert.equal(main.connections(), 0);
    }),
  );

  it.effect("closes an open tunnel when its client's session ends", () =>
    Effect.gen(function* () {
      const { get, refused, signOut, logged } = yield* setup;
      const streaming = yield* get("/stream");
      yield* signOut;
      yield* streaming.closed;
      yield* logged("stream closed");
      assert.equal(yield* refused(), 401);
    }),
  );

  it.effect("leaves the old service behind when its thread moves to another worker", () =>
    Effect.gen(function* () {
      const { main, get, refused, manager, threadId, port, moveToSecond } = yield* setup;
      const streaming = yield* get("/stream");
      yield* moveToSecond;
      yield* streaming.closed;
      assert.equal(yield* refused(), 404);
      const error = yield* manager.open({ threadId, url: `localhost:${port}` }).pipe(Effect.flip);
      assert.equal(error._tag, "PreviewServiceError");
      assert.equal(main.connections(), 0);
    }),
  );

  it.effect("lets a page reach its sandbox's other services and nothing else on localhost", () =>
    Effect.gen(function* () {
      const { service, threadId, revision, startService, bind, moveToSecond, ...rest } =
        yield* setup;
      const { get, hot, refused, commands, main } = rest;
      const api = yield* startService(threadId, revision);
      const onApi = { ...service, port: api.service.port };
      const { port } = onApi;
      assert.equal((yield* get("/", onApi)).firstChunk, `worker ${port} as localhost:${port}`);
      assert.equal(yield* hot(onApi), `worker ${port} hot`);

      const other = yield* bind(ThreadId.make("other"));
      const foreign = yield* startService(other.threadId, other.revision);
      const plain = yield* listenOnMain(0);
      const tunnels = () => commands.filter((command) => command.endsWith(" tunnel")).length;
      const before = tunnels();
      assert.equal(yield* refused({ ...service, port: foreign.service.port }), 404);
      assert.equal(yield* refused({ ...foreign.service, threadId }), 404);
      assert.equal(yield* refused({ ...service, port: plain.port }), 404);

      const moved = yield* moveToSecond;
      const next = yield* startService(threadId, moved.revision);
      assert.equal(yield* refused({ ...service, port: next.service.port }), 404);
      assert.equal(yield* refused({ ...next.service, port }), 404);
      assert.equal(tunnels(), before);
      assert.equal(yield* hot(next.service), `worker ${next.service.port} hot`);
      for (const decoy of [main, api.main, foreign.main, plain, next.main])
        assert.equal(decoy.connections(), 0);
    }),
  );

  it.effect("turns down every other thread, job, port and session", () =>
    Effect.gen(function* () {
      const { main, state, service, port, threadId, refused, get, commands, signIn } = yield* setup;
      const { serviceJobId } = service;
      assert.equal(yield* refused({ ...service, port: port === 1 ? 2 : port - 1 }), 404);
      assert.equal(yield* refused({ ...service, serviceJobId: ComputeJobId.make("other") }), 404);
      assert.equal(yield* refused({ ...service, threadId: ThreadId.make("unbound") }), 404);
      assert.equal(yield* refused({ port, threadId }), 400);
      assert.equal(yield* refused({ port, serviceJobId }), 400);
      const { wsTicket } = yield* signIn([AuthOrchestrationReadScope]);
      assert.equal(yield* refused({ ...service, wsTicket }), 403);
      state.down.add("worker-a");
      assert.equal(yield* get("/").pipe(Effect.flip), "closed");
      assert.equal(main.connections(), 0);
      assert.isFalse(commands.some((command) => command.endsWith(" tunnel")));
    }),
  );

  it.effect("never hands a client main's own address for a sandbox page", () =>
    Effect.gen(function* () {
      const { service, port, threadId, manager } = yield* setup;
      const events = yield* manager.subscribeEvents;
      const url = `http://localhost:${port}/app`;
      const opened = yield* manager.open({ threadId, url });
      assert.deepEqual(opened.service, service);
      yield* manager.reportStatus({
        threadId,
        tabId: opened.tabId,
        navStatus: { _tag: "Success", url, title: "App" },
        canGoBack: false,
        canGoForward: false,
      });
      const sent = JSON.stringify([
        opened,
        yield* manager.list({ threadId }),
        yield* PubSub.takeUpTo(events, 10),
      ]);
      assert.include(sent, `http://sandbox.invalid:${port}/app`);
      assert.notInclude(sent, "localhost");

      for (const host of ["127.0.0.1", "[::1]", "0.0.0.0", "app.localhost", "[::ffff:127.0.0.1]"]) {
        const tab = yield* manager.open({ threadId, url: `http://${host}:${port}/` });
        assert.deepEqual(tab.service, service, host);
      }
      const site = yield* manager.open({ threadId, url: "https://example.com/" });
      assert.isUndefined(site.service);
      assert.isTrue(site.sandboxed);
      const failed = Effect.fnUntraced(function* (tabId: string) {
        yield* manager.reportStatus({
          threadId,
          tabId,
          navStatus: {
            _tag: "LoadFailed",
            url: `http://localhost:${port - 1}/`,
            title: "",
            code: -120,
            description: "ERR_SOCKS_CONNECTION_FAILED",
          },
          canGoBack: false,
          canGoForward: false,
        });
        const { sessions } = yield* manager.list({ threadId });
        return sessions.find((session) => session.tabId === tabId)?.navStatus;
      });
      for (const [tabId, reason] of [
        [site.tabId, "runs in a sandbox"],
        [opened.tabId, `no service this tab may open on port ${port - 1}`],
      ] as const) {
        const navStatus = yield* failed(tabId);
        assert(navStatus?._tag === "LoadFailed");
        assert.equal(navStatus.url, `http://sandbox.invalid:${port - 1}/`);
        assert.include(navStatus.description, reason);
      }
    }),
  );

  it.effect("shows a sandbox's page in the server's browser, cut off from all else", () =>
    Effect.gen(function* () {
      const { services, manager, main, service, bind, startService } = yield* setup;
      yield* Layer.build(serverBrowser).pipe(Effect.provide(services));
      const other = yield* bind(ThreadId.make("other"));
      const foreign = yield* startService(other.threadId, other.revision);
      const plain = yield* listenOnMain(0);
      const probe = Effect.fnUntraced(function* (on: PreviewService, urls: ReadonlyArray<string>) {
        const events = yield* manager.subscribeEvents;
        const { tabId } = yield* manager.open({
          threadId: on.threadId,
          url: `http://localhost:${on.port}/probe?${new URLSearchParams(urls.map((url): [string, string] => ["url", url]))}`,
          runtime: "server",
        });
        const title = yield* Stream.fromSubscription(events).pipe(
          Stream.filter((event) => event.tabId === tabId),
          Stream.map((event) => {
            assert.notEqual(event.type, "failed", JSON.stringify(event));
            return event.type === "navigated" && event.snapshot.navStatus._tag !== "Idle"
              ? event.snapshot.navStatus.title
              : "";
          }),
          Stream.filter((title) => title.startsWith("worker ")),
          Stream.runHead,
          Effect.timeout("20 seconds"),
        );
        return Option.getOrThrow(title);
      }, Effect.scoped);

      const refused = [
        `http://localhost:${foreign.service.port}/`,
        `http://localhost:${plain.port}/`,
        `http://[::1]:${plain.port}/`,
        `http://127.0.0.1:${plain.port}/`,
        ...Object.values(NodeOS.networkInterfaces())
          .flatMap((addresses) => addresses ?? [])
          .filter(({ family, internal }) => family === "IPv4" && !internal)
          .slice(0, 1)
          .map(({ address }) => `http://${address}:${plain.port}/`),
      ];
      assert.equal(
        yield* probe(service, [
          `http://127.0.0.1:${service.port}/`,
          `http://${PUBLIC_HOST}/`,
          ...refused,
        ]),
        [
          `worker ${service.port}`,
          "no cookie",
          "reached",
          "reached",
          ...refused.map(() => "refused"),
        ].join(),
      );
      assert.equal(yield* probe(foreign.service, []), `worker ${foreign.service.port},no cookie`);
      for (const [host, { description }] of Object.entries(UNREACHED)) {
        const events = yield* manager.subscribeEvents;
        yield* manager.open({
          threadId: service.threadId,
          url: `http://${host}/`,
          runtime: "server",
        });
        const failed = yield* Stream.fromSubscription(events).pipe(
          Stream.filter((event) => event.type === "failed"),
          Stream.runHead,
          Effect.timeout("20 seconds"),
        );
        assert.deepInclude(Option.getOrThrow(failed), { description });
      }
      for (const decoy of [main, foreign.main, plain]) assert.equal(decoy.connections(), 0);
    }),
  );

  it.effect("lets an agent look at the page its own sandbox serves, and at no other", () =>
    Effect.gen(function* () {
      const { manager, main, port, bind, startService, open, look, state } = yield* agentSetup;
      const other = yield* bind(ThreadId.make("other"));
      const foreign = yield* startService(other.threadId, other.revision);
      const foreignTab = yield* manager.open({
        threadId: other.threadId,
        url: `http://localhost:${foreign.service.port}/`,
        runtime: "server",
      });
      const servedOn = (port: number) => ({ kind: "environment-port" as const, port });

      const title = `worker ${port},no cookie`;
      const opened = yield* open({ target: { ...servedOn(port), path: "/probe" } });
      assert.deepInclude(opened, { url: `http://localhost:${port}/probe`, title });
      // Downloads name files of the machine the browser is on, and profiles are its user's.
      assert.notProperty(opened, "downloads");
      assert.notProperty(opened, "profiles");
      const seen = yield* look({ includeImage: true });
      assert.deepInclude(seen, { title });
      assert.match(seen.screenshot.data, /^iVBOR/);
      state.savedValues = [{ name: "KEY", value: "no cookie", enabled: true }];
      const hidden = yield* look({ includeImage: true });
      assert.deepInclude(hidden, { title: `worker ${port},***` });
      assert.notInclude(JSON.stringify({ ...hidden, screenshot: null }), "no cookie");
      assert.match(hidden.screenshot.data, /^iVBOR/);

      for (const [attempt, reason] of [
        [open({ url: "https://example.com/" }), "only what the sandbox serves"],
        [open({ target: servedOn(foreign.service.port) }), "failed: ERR_SOCKS_CONNECTION_FAILED"],
        [
          open({ target: servedOn(foreign.service.port), reuseExistingTab: false }),
          "runs no service",
        ],
        [look({ tabId: PreviewTabId.make(foreignTab.tabId) }), "was not found"],
        [look({ save: true }), "includeImage=true without save"],
      ] as const) {
        const error = yield* attempt.pipe(Effect.asVoid, Effect.flip);
        assert.include(error.message, reason);
      }
      for (const decoy of [main, foreign.main]) assert.equal(decoy.connections(), 0);
    }),
  );

  it.effect("shows an agent no page that its sandbox does not serve, however a tab got there", () =>
    Effect.gen(function* () {
      const { services, manager, threadId, port, open, look, browser } = yield* agentSetup;
      const on = (path: string) => ({ url: `http://localhost:${port}${path}` });
      const refusal = (attempt: ReturnType<typeof open>) =>
        attempt.pipe(
          Effect.asVoid,
          Effect.flip,
          Effect.map(({ message }) => message),
        );
      const went = `This tab went to ${PUBLIC_HOST}, which`;
      const openTabs = Effect.map(manager.list({ threadId }), ({ sessions }) => sessions.length);

      assert.include(yield* refusal(open(on("/away"))), went);
      assert.equal(yield* openTabs, 0);

      // Two tries, since a dialog left open would block the tab for the second.
      for (const _ of [1, 2]) assert.deepInclude(yield* open(on("/alert")), { title: "asked" });
      assert.equal(yield* openTabs, 1);
      const { consoleEntries, title } = yield* look({});
      assert.equal(title, "asked");
      assert.deepInclude(consoleEntries[0], { level: "dialog", text: "alert, dismissed: Saved" });

      const mine = (yield* manager.list({ threadId })).sessions[0]!.tabId;
      const events = yield* manager.subscribeEvents;
      const arrived = (url: string) =>
        Stream.fromSubscription(events).pipe(
          Stream.takeUntil(
            ({ type, ...event }) =>
              type === "navigated" &&
              "snapshot" in event &&
              event.snapshot.navStatus._tag === "Success" &&
              event.snapshot.navStatus.url === url,
          ),
          Stream.runDrain,
          Effect.timeout("20 seconds"),
        );
      const person = yield* Context.get(browser, ServerBrowser.ServerBrowser).attachViewer({
        threadId,
        tabId: mine,
        maxWidth: 800,
        maxHeight: 600,
        quality: 50,
        canOperate: true,
      });
      yield* person.input({ type: "takeControl" });
      yield* person.input({ type: "navigate", url: AWAY });
      yield* arrived(AWAY);
      const moved = yield* refusal(look({ includeImage: true }));
      assert.include(moved, went);
      assert.notInclude(moved, "secret");
      const own = yield* manager.open({ threadId, url: AWAY, runtime: "server" });
      yield* arrived(AWAY);
      assert.include(yield* refusal(look({ tabId: PreviewTabId.make(own.tabId) })), went);

      yield* person.input({ type: "navigate", url: on("/probe").url });
      yield* arrived(on("/probe").url);
      const back = yield* look({ tabId: PreviewTabId.make(mine) });
      assert.deepInclude(back, on("/probe"));
      assert.notInclude(JSON.stringify(back), PUBLIC_HOST);
      const again = yield* open({ ...on("/probe"), reuseExistingTab: false });
      assert.notInclude(JSON.stringify(again), PUBLIC_HOST);

      const settings = Context.get(services, ServerSettings.ServerSettingsService);
      yield* settings.updateSettings({ enablePreviewTunnel: false });
      assert.include(yield* refusal(open(on("/probe"))), "preview tunnel is turned off");
    }),
  );

  it.effect("tells an agent no more than the host of a site that its page led to", () =>
    Effect.gen(function* () {
      const { port, open, look } = yield* agentSetup;
      const leads = (path: string, to: string) =>
        open({ url: `http://localhost:${port}/${path}?to=http://${to}`, reuseExistingTab: false });

      const { message } = yield* leads("hop", "down.invalid/secret").pipe(
        Effect.asVoid,
        Effect.flip,
      );
      assert.include(message, "Navigation to down.invalid failed");
      const asked = yield* leads("frame", "asks.invalid/");
      assert.isNull(asked.dialog);
      const { tabId } = yield* leads("leave", "file.invalid/secret");
      const visited = look({ tabId }).pipe(
        Effect.map(({ networkEntries }) =>
          networkEntries
            .map(({ url }: { url: string }) => url)
            .filter((url: string) => url.startsWith("http://file.invalid")),
        ),
      );
      const urls = yield* visited.pipe(Effect.repeat({ until: ({ length }) => length > 0 }));
      assert.deepEqual([...new Set(urls)], ["http://file.invalid"]);
    }),
  );

  it.effect("ends a page's popups and downloads at their limits, without a click", () =>
    Effect.gen(function* () {
      const { services, manager, service, logged } = yield* setup;
      yield* Layer.build(serverBrowser).pipe(
        Effect.provide(services),
        Effect.provideService(ServerBrowser.DownloadMaxBytes, MIB),
      );
      const { threadId, port } = service;
      const events = yield* manager.subscribeEvents;
      const url = `http://localhost:${port}/flood`;
      yield* manager.open({ threadId, url, runtime: "server" });
      yield* logged("download closed").pipe(Effect.timeout("20 seconds"));
      yield* Stream.fromSubscription(events).pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "navigated" &&
            event.snapshot.navStatus._tag !== "Idle" &&
            event.snapshot.navStatus.title === "16 open",
        ),
        Stream.runDrain,
        Effect.timeout("20 seconds"),
      );
      const { sessions } = yield* manager.list({ threadId });
      assert.lengthOf(sessions, 17);
    }),
  );

  it.effect(
    "closes a thread's tabs in the server's browser when it enters or leaves a sandbox",
    () =>
      Effect.gen(function* () {
        const { compute, client, bind, binding, manager, state } = yield* setup;
        const threadId = ThreadId.make("bound later");
        const other = ThreadId.make("never bound");
        const url = "https://example.com/";
        const openOnServer = (id: ThreadId, to?: string) =>
          manager.open({ threadId: id, url: to, runtime: "server" });
        const before = yield* openOnServer(threadId, "http://localhost:3000/");
        const kept = yield* openOnServer(other, url);
        const own = yield* manager.open({ threadId, url: "http://localhost:3000/" });
        const stays = ThreadId.make("failed to bind");
        const here = yield* manager.open({ threadId: stays, url: "http://localhost:3000/" });
        state.preparing = Effect.fail(failure("unavailable", "workspace"));
        yield* bind(stays, { kind: "thread", threadId: stays }).pipe(Effect.flip);
        state.preparing = Effect.void;
        const [unmoved] = (yield* manager.list({ threadId: stays })).sessions;
        assert.deepInclude(unmoved, { tabId: here.tabId, sandboxed: false });
        assert.deepInclude(unmoved?.navStatus, { url: "http://localhost:3000/" });
        const events = yield* manager.subscribeEvents;

        const { revision } = yield* bind(threadId);
        const takeClosed = Effect.map(PubSub.takeUpTo(events, 10), (taken) =>
          taken.filter(({ type }) => type === "closed"),
        );
        const closed = yield* takeClosed;
        assert.lengthOf(closed, 1);
        assert.deepInclude(closed[0], { tabId: before.tabId, reason: "sandboxed" });
        const { sessions } = yield* manager.list({ threadId });
        assert.lengthOf(sessions, 1);
        assert.deepInclude(sessions[0], { tabId: own.tabId, sandboxed: true });
        assert.notInclude(JSON.stringify(sessions), "localhost");
        assert.equal((yield* manager.list({ threadId: other })).sessions[0]?.tabId, kept.tabId);
        const inSandbox = yield* openOnServer(threadId, url);
        assert.isTrue(inSandbox.sandboxed);

        yield* compute.unbind(client, {
          threadId,
          bindingRevision: revision,
          clientRequestId: "unbind",
        });
        const left = yield* takeClosed;
        assert.lengthOf(left, 1);
        assert.deepInclude(left[0], { tabId: inSandbox.tabId });
        const late = manager.open({ threadId, url, runtime: "server", sandboxed: true });
        assert.deepInclude(yield* late.pipe(Effect.flip), { reason: "moved" });
        assert.lengthOf(yield* PubSub.takeUpTo(events, 1), 0);
        yield* openOnServer(threadId, url);
        const [again] = (yield* manager.list({ threadId })).sessions;
        assert.deepInclude(again, { tabId: own.tabId, sandboxed: false });
        assert.deepInclude(again?.navStatus, { url: "http://localhost:3000/" });

        binding.unreadable = true;
        assert.deepInclude(yield* openOnServer(threadId, url).pipe(Effect.flip), {
          reason: "unknown",
        });
        const onClient = yield* manager.open({ threadId, url }).pipe(Effect.flip);
        assert.deepInclude(onClient, { reason: "unknown" });
      }),
  );

  it.effect("keeps an unbound thread's previews on main", () =>
    Effect.gen(function* () {
      const { main, port, manager, commands } = yield* setup;
      const threadId = ThreadId.make("unbound");
      const url = `http://localhost:${port}/`;
      const { navStatus, service, sandboxed } = yield* manager.open({ threadId, url });
      assert.deepInclude(navStatus, { url });
      assert.isUndefined(service);
      assert.isUndefined(sandboxed);
      assert.equal(main.connections(), 0);
      assert.isFalse(commands.some((command) => command.endsWith(" tunnel")));
    }),
  );
});
