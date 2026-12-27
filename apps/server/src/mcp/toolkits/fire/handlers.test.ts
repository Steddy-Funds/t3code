import { expect, it } from "@effect/vitest";
import {
  type AuthClientMetadata,
  CommandId,
  MessageId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Redacted from "effect/Redacted";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import { makeDpopKey } from "../../../auth/dpop.testkit.ts";
import { SessionStore } from "../../../auth/SessionStore.ts";
import { deriveAuthClientMetadata } from "../../../auth/utils.ts";
import { ServerConfig } from "../../../config.ts";
import { Fire } from "../../../fire/Fire.ts";
import {
  fireInput,
  here,
  instanceId,
  readDelivery,
  startTarget,
  testLayer,
} from "../../../fire/Fire.testkit.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorV2 } from "../../../orchestration-v2/Orchestrator.ts";
import { fireHandlers } from "../../../wsHandlers/fire.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import { McpInvocationContext, type McpInvocationScope } from "../../McpInvocationContext.ts";
import * as FireHandlers from "./handlers.ts";
import { FireToolkit } from "./tools.ts";

const clientInfo = { name: "fixture", version: "1" };
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});
const clientScope: McpInvocationScope = {
  environmentId: here,
  requestNamespace: "outside",
  thread: undefined,
  client: { sessionId: "outside", label: "Client", access: "full-access" },
  capabilities: new Set(["orchestration", "worktree"]),
  issuedAt: 0,
};
const caller = (threadId: ThreadId, fired = false): McpInvocationScope => ({
  ...clientScope,
  requestNamespace: "provider",
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "provider",
    providerInstanceId: instanceId,
    ...(fired && { fired: true }),
  },
});
const layer = Layer.mergeAll(
  McpHttpServer.toolkitRegistration(FireToolkit, FireHandlers.layer),
  McpHttpServer.layerOrchestratorToolkit,
  McpHttpServer.layerThreadToolkit,
  McpHttpServer.layerToolSearch,
).pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer), Layer.provideMerge(testLayer()));

it.effect(
  "only an active fired thread can deliver, with the user's rights, and only peers can receive or retire",
  () =>
    Effect.gen(function* () {
      const service = yield* Fire;
      const threads = yield* ThreadManagementService;
      const input = fireInput();
      yield* service.send(input);
      const threadId = yield* startTarget(input.threadId);
      expect((yield* threads.getThreadShell(input.threadId))?.runtimeMode).toBe(
        "approval-required",
      );
      expect((yield* threads.getThreadShell(threadId))?.runtimeMode).toBe("full-access");
      const server = yield* McpServer.McpServer;
      const call = (scope: McpInvocationScope, name: string, args: Record<string, unknown> = {}) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const fired = caller(input.threadId, true);
      const ordinary = caller(threadId);
      for (const scope of [ordinary, fired]) {
        const found = yield* call(scope, "tool_search", {
          query: "t3_fire_deliver t3_fire_receive t3_fire_retire",
        });
        expect(found.structuredContent).toMatchObject({
          tools: scope === fired ? [{ name: "t3_fire_deliver" }] : [],
        });
      }
      for (const scope of [clientScope, ordinary, fired]) {
        const hidden = ["fire.send", "fire.move", "t3_fire_receive", "t3_fire_retire"];
        if (scope !== fired) hidden.push("t3_fire_deliver");
        for (const name of hidden) {
          expect((yield* Effect.flip(call(scope, name))).message).toContain("not found");
        }
      }
      const listed = yield* call(fired, "t3_thread_list", { allProjects: true });
      expect(listed.structuredContent).toMatchObject({
        threads: expect.arrayContaining([
          expect.objectContaining({ threadId: input.threadId, fired: true }),
        ]),
      });
      const matches = yield* call(fired, "t3_thread_search", { query: "export" });
      expect(matches.structuredContent).toMatchObject({
        matches: expect.arrayContaining([
          expect.objectContaining({ threadId: input.threadId, fired: true }),
        ]),
      });
      const to = { threadId };
      expect(
        (yield* call(fired, "t3_fire_deliver", { to: { threadId: input.threadId } })).isError,
      ).toBe(true);
      expect(
        (yield* call(fired, "t3_fire_deliver", { to, focus: "words not in this message" })).isError,
      ).toBe(true);
      const forged = yield* Effect.flip(
        call(fired, "t3_fire_deliver", { to, text: "forged text" }),
      );
      expect(forged.message).toContain('Unknown argument "text"');
      expect((yield* threads.getThreadProjection(threadId)).messages).toHaveLength(0);
      expect((yield* call(fired, "t3_fire_deliver", { to })).structuredContent).toMatchObject({
        state: "sent",
      });
      expect((yield* threads.getThreadProjection(threadId)).messages).toMatchObject([
        {
          context: {
            records: [{ quote: { text: input.text }, fired: { by: { threadId: input.threadId } } }],
          },
        },
      ]);
      const inactive = yield* call(caller(threadId, true), "t3_fire_deliver", {
        to: { title: "Another thread" },
      });
      expect(inactive.isError).toBe(true);
      const orchestrator = yield* OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId: input.threadId,
        commandId: CommandId.make("end-first-run"),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        threadId: input.threadId,
        commandId: CommandId.make("agent-request"),
        messageId: MessageId.make("agent-request"),
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: threadId,
        text: "Deliver it again.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* threads.getThreadShell(input.threadId))?.activeRunId;
      expect(run).toBeTruthy();
      const again = yield* call(fired, "t3_fire_deliver", { to, focus: "export" });
      expect(again.isError).toBe(true);
      expect((yield* threads.getThreadProjection(threadId)).messages).toHaveLength(1);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId: input.threadId,
        commandId: CommandId.make("end-agent-run"),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        threadId: input.threadId,
        commandId: CommandId.make("follow-up"),
        messageId: MessageId.make("follow-up"),
        createdBy: "user",
        creationSource: "mobile",
        text: "Also send the export part to this thread.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      expect(
        (yield* call(fired, "t3_fire_deliver", { to, focus: "export" })).structuredContent,
      ).toMatchObject({ state: "sent" });
      expect((yield* threads.getThreadProjection(threadId)).messages).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
);

const desktopCredential = "desktop-bootstrap-token";
const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(
    Layer.effect(
      ServerConfig,
      ServerConfig.pipe(
        Effect.map((config) => ({ ...config, desktopBootstrapToken: desktopCredential })),
      ),
    ),
  ),
  Layer.provideMerge(testLayer()),
);

it.effect(
  "both fire RPCs reject issued sessions regardless of subject and accept paired clients",
  () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore;
      const fire = yield* Fire;
      const input = fireInput();
      yield* fire.send(input);
      const threadId = yield* startTarget(input.threadId);
      yield* fire.deliver(input.threadId, { to: { title: "First delivery" } });
      const move = {
        firedThreadId: input.threadId,
        deliveryId: (yield* readDelivery(input.threadId)).id,
        to: { environmentId: here, threadId },
      };
      const host = "127.0.0.1:3773";
      const url = `http://${host}/ws`;
      const request = (headers: Record<string, string>, query = "") =>
        HttpServerRequest.fromWeb(new Request(url + query, { headers: { host, ...headers } }));
      const ticket = Effect.fn("test.ticket")(function* (
        token: string,
        proofKey?: ReturnType<typeof makeDpopKey>,
      ) {
        const session = yield* sessions.verify(token);
        const issued = yield* auth.issueWebSocketTicket(session, { use: "rpc" });
        const wsTicket = Redacted.value(issued.ticket);
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
        const proof = proofKey?.sign({ method: "GET", url, token: wsTicket, iat });
        return yield* auth.authenticateWebSocketUpgrade(
          request({}, `?wsTicket=${wsTicket}${proof ? `&dpop=${proof}` : ""}`),
          "rpc",
        );
      });
      const bearer = (token: string) =>
        auth.authenticateWebSocketUpgrade(
          request({ authorization: `Bearer ${token}`, "user-agent": "Mobile" }),
          "rpc",
        );
      for (const options of [
        undefined,
        { subject: "cli" },
        { subject: "one-time-token", label: "Mobile" },
      ]) {
        const issued = yield* auth.issueSession(options);
        for (const session of [yield* ticket(issued.token), yield* bearer(issued.token)]) {
          const handlers = yield* fireHandlers(session);
          expect(yield* Effect.flip(handlers[WS_METHODS.fireSend](input))).toMatchObject({
            reason: "refused",
          });
          expect(yield* Effect.flip(handlers[WS_METHODS.fireMove](move))).toMatchObject({
            reason: "refused",
          });
        }
      }
      expect((yield* readDelivery(input.threadId)).state).toBe("sent");
      const accepted = Effect.fn("test.accepted")(function* (
        session: EnvironmentAuth.AuthenticatedSession,
      ) {
        const handlers = yield* fireHandlers(session);
        expect((yield* handlers[WS_METHODS.fireSend](input)).resumed).toBe(true);
        expect((yield* handlers[WS_METHODS.fireMove](move)).to.threadId).toBe(threadId);
      });
      const pair = Effect.fn("test.pair")(function* (
        client: AuthClientMetadata,
        proofKey?: ReturnType<typeof makeDpopKey>,
      ) {
        const { credential } = yield* auth.issuePairingCredential();
        const { access_token } = yield* auth.exchangeBootstrapCredentialForAccessToken(
          credential,
          undefined,
          client,
          proofKey && { proofKeyThumbprint: proofKey.thumbprint },
        );
        yield* accepted(yield* ticket(access_token, proofKey));
        if (!proofKey) yield* accepted(yield* bearer(access_token));
      });
      yield* pair({ deviceType: "mobile" }, makeDpopKey());
      yield* pair({ deviceType: "unknown" });
      const botName = request({ "user-agent": "ChatRobot/1.0" });
      yield* pair(
        deriveAuthClientMetadata({ request: botName, presented: { deviceType: "mobile" } }),
      );
      yield* pair(deriveAuthClientMetadata({ request: botName }));
      const browser = yield* auth.createBrowserSession(
        (yield* auth.issuePairingCredential()).credential,
        { deviceType: "desktop" },
      );
      yield* accepted(
        yield* auth.authenticateWebSocketUpgrade(
          request({
            cookie: `${sessions.cookieName}=${browser.sessionToken}`,
            origin: `http://${host}`,
          }),
          "rpc",
        ),
      );
      const desktop = yield* auth.exchangeBootstrapCredentialForAccessToken(
        desktopCredential,
        undefined,
        { deviceType: "desktop" },
      );
      yield* accepted(yield* ticket(desktop.access_token));
    }).pipe(Effect.provide(layerAuth)),
);
