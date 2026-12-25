import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
  type OverrideRecord,
  type Sha256Hex,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import { rosterEntryContentHash } from "@t3tools/shared/signatureVerify";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as Overrides from "../identity/Overrides.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

function readLocalOverrides(
  overrides: Overrides.Overrides["Service"],
): Effect.Effect<ReadonlyArray<OverrideRecord>> {
  return Stream.runHead(overrides.changes).pipe(
    Effect.map(
      Option.match({
        onNone: (): ReadonlyArray<OverrideRecord> => [],
        onSome: (snapshot) => snapshot.overrides,
      }),
    ),
    Effect.orElseSucceed((): ReadonlyArray<OverrideRecord> => []),
  );
}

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
          yield* authenticatePeerLink();

          const rosterResult = yield* identityRoster.sync(args.payload.rosterEntries).pipe(
            Effect.tapError((cause) =>
              Effect.logError("Could not sync identity roster entries from a linked environment.", {
                cause,
              }),
            ),
            Effect.mapError(
              () =>
                new EnvironmentHttpInternalServerError({
                  message: "Could not sync identity roster entries.",
                }),
            ),
          );

          yield* overrides.sync(args.payload.overrides).pipe(
            Effect.catchIf(
              (error) => error._tag === "IdentityError" && error.code === "not_available",
              () => Effect.succeed({ added: 0, rejected: 0 }),
            ),
            Effect.tapError((cause) =>
              Effect.logError("Could not sync override records from a linked environment.", {
                cause,
              }),
            ),
            Effect.mapError(
              () =>
                new EnvironmentHttpInternalServerError({
                  message: "Could not sync override records.",
                }),
            ),
          );

          const acceptedHashes = new Set<string>(
            rosterResult.roster.log.map((entry) => rosterEntryContentHash(entry)),
          );
          const rejectedRosterHashes: Sha256Hex[] = [];
          for (const entry of args.payload.rosterEntries) {
            const hash = rosterEntryContentHash(entry);
            if (!acceptedHashes.has(hash)) {
              rejectedRosterHashes.push(hash);
            }
          }

          const localRosterEntries = rosterResult.roster.log.filter(
            (entry): entry is SignedRosterEntry => entry.pinned !== true,
          );
          const localOverrides = yield* readLocalOverrides(overrides);

          return {
            rosterEntries: localRosterEntries,
            overrides: [...localOverrides],
            rejectedRosterHashes,
          };
        }),
      );
  }),
);
