// oxlint-disable effecttsgo/node-builtin-import -- The previews reach a real service process.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { assert, it } from "@effect/vitest";
import {
  AuthAdministrativeClientScopes,
  AuthOrchestrationReadScope,
  AuthSessionId,
  ComputeJobId,
  type PreviewService,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { makeWorkers } from "../compute/Workers.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as PreviewManager from "./Manager.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";

const live = NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer));

/** Serves HTTP and answers a WebSocket like a dev server's HMR socket; logs what it sees. */
const SERVICE = `
import { createHash } from "node:crypto";
import { createServer } from "node:http";
const frame = (text) => Buffer.concat([Buffer.from([0x81, text.length]), Buffer.from(text)]);
createServer((request, response) => {
  if (request.url !== "/stream") return response.end("worker " + request.headers.host);
  response.write("first");
  response.on("close", () => console.log("stream closed"));
}).on("upgrade", (request, socket) => {
  const accept = createHash("sha1")
    .update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  socket.on("error", () => {});
  socket.on("data", (data) => {
    if (data[0] !== 0x81) return socket.end();
    const mask = data.subarray(2, 6);
    socket.write(frame("worker " + data.subarray(6).map((byte, index) => byte ^ mask[index % 4])));
  });
}).listen(Number(process.argv[2]), "127.0.0.1", () => console.log("up"));
`;

/** The page main itself serves on the port, on ::1 so the worker's service can share the number. */
const listenOnMain = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{ server: NodeHttp.Server; port: number; connections: () => number }>(
        (resolve) => {
          let connections = 0;
          const server = NodeHttp.createServer((_, response) => response.end("main"))
            .on("connection", () => connections++)
            .listen(0, "::1", () =>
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

const setup = Effect.gen(function* () {
  const workers = yield* makeWorkers;
  const { service: compute, client, threadId, root, revision: bindingRevision } = workers;
  const main = yield* listenOnMain;
  const { port } = main;
  yield* Effect.promise(() => NodeFSP.writeFile(`${root}/service.mjs`, SERVICE));
  const started = yield* compute.dispatch(client, {
    threadId,
    bindingRevision,
    clientRequestId: "service",
    operation: {
      kind: "service",
      command: `exec '${process.execPath}' service.mjs ${port}`,
      cwd: root,
      port,
    },
  });
  assert(started.kind === "job");
  const service: PreviewService = { threadId, serviceJobId: started.job.jobId, port };
  const logged = (text: string) =>
    compute.jobEvents(client, { threadId, jobId: service.serviceJobId, after: 0 }).pipe(
      Stream.takeUntil((event) => event.kind === "output" && event.data.includes(text)),
      Stream.runDrain,
    );
  yield* logged("up");

  const services = yield* Layer.build(
    HttpRouter.serve(PreviewTunnel.routeLayer, { disableListenLog: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provide(PreviewTunnel.layer),
      Layer.provideMerge(PreviewManager.layer),
      Layer.provide([
        Layer.succeed(ComputeService, compute),
        ServerSettings.layerTest(),
        ServerConfig.layerTest(root, { prefix: "t3-compute-preview-" }),
        NodeCrypto.layer,
        Layer.mock(SessionStore.SessionStore, {
          cookieName: "t3_session",
          legacyCookieName: undefined,
          awaitInvalidation: () => Effect.never,
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth, {
          authenticateWebSocketUpgrade: (request) =>
            Effect.succeed({
              sessionId: AuthSessionId.make("client"),
              subject: "client",
              method: "bearer-access-token",
              scopes: request.url.includes("wsTicket=reader")
                ? [AuthOrchestrationReadScope]
                : AuthAdministrativeClientScopes,
            }),
        }),
      ]),
    ),
  );
  const { host } = new URL(
    HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
  );
  const tunnelUrl = (query: Record<string, string | number>) =>
    `ws://${host}/api/preview/tunnel?${new URLSearchParams(
      Object.entries(query).map(([name, value]) => [name, String(value)]),
    )}`;
  /** One browser connection to the service, as the desktop's listener carries it. */
  const connect = (query: Record<string, string | number> = service) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        NodeWS.createWebSocketStream(new NodeWS.WebSocket(tunnelUrl(query))).on("error", () => {}),
      ),
      (connection) => Effect.sync(() => connection.destroy()),
    );
  const get = Effect.fnUntraced(function* (path: string, query?: Record<string, string | number>) {
    const connection = yield* connect(query);
    const closed = new Promise<void>((resolve) => connection.once("close", () => resolve()));
    const response = yield* Effect.tryPromise(
      () =>
        new Promise<NodeHttp.IncomingMessage>((resolve, reject) =>
          NodeHttp.get({ host: "localhost", port, path, createConnection: () => connection })
            .on("response", resolve)
            .on("error", reject),
        ),
    );
    const firstChunk = yield* Effect.promise(
      () =>
        new Promise<string>((resolve) =>
          response.on("error", () => {}).once("data", (chunk: Buffer) => resolve(chunk.toString())),
        ),
    );
    return { firstChunk, connection, closed: Effect.promise(() => closed) };
  });
  /** The status that turned the tunnel down before it opened. */
  const refused = (query: Record<string, string | number> = service) =>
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
  return { ...workers, main, port, service, logged, connect, get, refused, manager };
});

it.layer(live, { excludeTestServices: true })("sandbox previews", (it) => {
  it.effect("carries HTTP and WebSocket to the service, not to main's page on its port", () =>
    Effect.gen(function* () {
      const { main, port, get, connect, commands, logged } = yield* setup;
      assert.equal((yield* get("/")).firstChunk, `worker localhost:${port}`);

      const connection = yield* connect();
      const answer = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            const socket = new NodeWS.WebSocket(`ws://localhost:${port}/hmr`, {
              createConnection: () => connection as NodeNet.Socket,
            });
            socket
              .on("open", () => socket.send("hot"))
              .on("message", (data: Buffer) => resolve(data.toString()))
              .on("error", reject);
          }),
      );
      assert.equal(answer, "worker hot");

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
      assert.deepInclude(error, { _tag: "PreviewServiceError", port, reason: "unavailable" });
      assert.equal(main.connections(), 0);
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

  it.effect("turns down every other thread, job, port and session", () =>
    Effect.gen(function* () {
      const { main, state, service, port, threadId, refused, get, commands } = yield* setup;
      const { serviceJobId } = service;
      assert.equal(yield* refused({ ...service, port: port === 1 ? 2 : port - 1 }), 404);
      assert.equal(yield* refused({ ...service, serviceJobId: ComputeJobId.make("other") }), 404);
      assert.equal(yield* refused({ ...service, threadId: ThreadId.make("unbound") }), 404);
      assert.equal(yield* refused({ port, threadId }), 400);
      assert.equal(yield* refused({ port, serviceJobId }), 400);
      assert.equal(yield* refused({ ...service, wsTicket: "reader" }), 403);
      state.down.add("worker-a");
      yield* get("/").pipe(Effect.flip);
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

      for (const host of ["127.0.0.1", "[::1]", "0.0.0.0", "app.localhost"]) {
        const tab = yield* manager.open({ threadId, url: `http://${host}:${port}/` });
        assert.deepEqual(tab.service, service, host);
      }
      const onServer = yield* manager.open({ threadId, url, runtime: "server" }).pipe(Effect.flip);
      assert.deepInclude(onServer, { reason: "server-browser" });
      assert.equal(
        (yield* manager.requireHostPage({ threadId, url }).pipe(Effect.flip)).reason,
        "server-browser",
      );
      const site = yield* manager.open({ threadId, url: "https://example.com/" });
      assert.isUndefined(site.service);
    }),
  );

  it.effect("keeps an unbound thread's previews on main", () =>
    Effect.gen(function* () {
      const { main, port, manager, commands } = yield* setup;
      const threadId = ThreadId.make("unbound");
      const url = `http://localhost:${port}/`;
      const { navStatus, service } = yield* manager.open({ threadId, url });
      assert.deepInclude(navStatus, { url });
      assert.isUndefined(service);
      yield* manager.requireHostPage({ threadId, url });
      assert.equal(main.connections(), 0);
      assert.isFalse(commands.some((command) => command.endsWith(" tunnel")));
    }),
  );
});
