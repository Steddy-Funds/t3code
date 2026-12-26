import {
  PEER_LINK_BUDGET_LINES_ROUTE,
  ThreadBudgetLinesInput,
  ThreadBudgetLinesResult,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BudgetLinesHere from "./BudgetLinesHere.ts";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" };

const encodeResult = Schema.encodeEffect(Schema.toCodecJson(ThreadBudgetLinesResult));

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

export const layer = HttpRouter.add(
  "POST",
  PEER_LINK_BUDGET_LINES_ROUTE,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const settings = yield* ServerSettings.ServerSettingsService;
    const here = yield* BudgetLinesHere.BudgetLinesHere;
    const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
    if (Option.isNone(client)) return refusal(401, "unauthorized");
    if (!client.value.peerLink) return refusal(403, "not_a_link_session");
    if (settings.managedPolicy?.limits?.linkedEnvironments === false)
      return refusal(403, "linked_environments_off");
    const input = yield* HttpServerRequest.schemaBodyJson(
      Schema.toCodecJson(ThreadBudgetLinesInput),
    ).pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
      Effect.option,
    );
    if (Option.isNone(input)) return refusal(400, "invalid_request");
    const body = yield* here.take(client.value.sessionId, input.value).pipe(
      Effect.flatMap(encodeResult),
      Effect.tapError((error) => Effect.logWarning("thread-budget.lines-not-taken", { error })),
      Effect.option,
    );
    if (Option.isNone(body)) return refusal(500, "lines_not_taken");
    const response = HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE });
    const { linkExpiresAt } = client.value;
    return linkExpiresAt === undefined
      ? response
      : HttpServerResponse.setHeader(
          response,
          McpInvocationContext.LINK_EXPIRES_AT_HEADER,
          DateTime.formatIso(linkExpiresAt),
        );
  }),
);
