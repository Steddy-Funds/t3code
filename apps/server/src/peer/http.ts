import {
  EnvironmentHttpApi,
  managedCapabilityDenial,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts";
import { answerExchange } from "./PeerIdentitySync.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as Overrides from "../identity/Overrides.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * A link session is accepted on `/mcp` and here, nowhere else. This is a route and not an MCP
 * tool so that no agent's tool list can hold it: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const identityRoster = yield* IdentityRoster.IdentityRoster;
    const overrides = yield* Overrides.Overrides;
    const settings = yield* ServerSettings.ServerSettingsService;
    const disabled = managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments");

    const authenticatePeerLink = Effect.fn("environment.peerLink.authenticate")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* noStore;
      // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
      if (request.headers.origin !== undefined) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "This route does not accept browser requests.",
        });
      }
      const caller = yield* auth.authenticateMcpClient(request).pipe(
        Effect.mapError((error) =>
          EnvironmentAuth.isServerAuthCredentialError(error)
            ? new EnvironmentHttpUnauthorizedError({
                message: "Only a linked environment's session is accepted here.",
              })
            : new EnvironmentHttpInternalServerError({
                message: "The session could not be checked.",
              }),
        ),
      );
      if (!caller.peerLink) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "Only a linked environment's session is accepted here.",
        });
      }
      return caller;
    });

    return handlers
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const caller = yield* authenticatePeerLink();
          return yield* issuer.issue(caller, args.payload).pipe(
            Effect.catchTags({
              PeerClientPairingRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      )
      .handle(
        "identitySync",
        Effect.fn("environment.peerLink.identitySync")(function* (args) {
          if (disabled !== undefined)
            return yield* new EnvironmentHttpForbiddenError({ message: disabled });
          const { linkExpiresAt } = yield* authenticatePeerLink();
          if (linkExpiresAt !== undefined) {
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.succeed(
                HttpServerResponse.setHeader(
                  response,
                  McpInvocationContext.LINK_EXPIRES_AT_HEADER,
                  DateTime.formatIso(linkExpiresAt),
                ),
              ),
            );
          }
          return yield* answerExchange(identityRoster, overrides, args.payload).pipe(
            Effect.tapError((error) =>
              Effect.logError("Identity exchange failed.", { code: error.code }),
            ),
            Effect.mapError(
              () =>
                new EnvironmentHttpInternalServerError({
                  message: "Could not exchange identity records.",
                }),
            ),
          );
        }),
      );
  }),
);
