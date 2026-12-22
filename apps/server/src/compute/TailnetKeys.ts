// Join keys for sandboxes, made with the user's own Tailscale OAuth client. Its secret stays in this
// server's secret store: a sandbox only ever gets a key that is good for one join.
import {
  ComputeTailnetCredentials,
  ComputeTailnetJoin,
  ComputeTailnetLevel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import type { ComputeTailnetPort } from "./ComputePorts.ts";
import { failure } from "./Core.ts";
import { TAILNET_TAGS } from "./worker/Tailnet.ts";

const API = "https://api.tailscale.com/api/v2";
const SECRET = "compute-tailnet-client";
const Stored = Schema.fromJsonString(ComputeTailnetCredentials);
const encodeStored = Schema.encodeEffect(Stored);
const decodeStored = Schema.decodeEffect(Stored);
const Token = Schema.Struct({ access_token: Schema.String });
const Key = Schema.Struct({ id: Schema.String, key: ComputeTailnetJoin.fields.key });

const notKept = () => failure("unavailable", "storage");
/** The answer itself is left out of what is logged and shown, since it can hold a key. */
const publicError = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.response &&
  [400, 401, 403].includes(error.response.status)
    ? failure("denied", "policy")
    : failure("unavailable", "policy");

export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore;
  const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);

  const signIn = Effect.fn("ComputeTailnetKeys.signIn")(function* ({
    id,
    secret,
  }: ComputeTailnetCredentials) {
    const { access_token } = yield* HttpClientRequest.post(`${API}/oauth/token`).pipe(
      HttpClientRequest.bodyUrlParams({
        client_id: id,
        client_secret: secret,
        grant_type: "client_credentials",
      }),
      http.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Token)),
    );
    return (request: HttpClientRequest.HttpClientRequest) =>
      http.execute(HttpClientRequest.bearerToken(request, access_token));
  });

  const make = Effect.fn("ComputeTailnetKeys.make")(function* (
    send: Effect.Success<ReturnType<typeof signIn>>,
    level: ComputeTailnetLevel,
  ) {
    return yield* HttpClientRequest.post(`${API}/tailnet/-/keys`).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        description: "T3 sandbox",
        expirySeconds: 300,
        capabilities: {
          devices: {
            create: {
              reusable: false,
              ephemeral: true,
              preauthorized: true,
              tags: [TAILNET_TAGS[level]],
            },
          },
        },
      }),
      send,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Key)),
    );
  });

  const read = secrets.get(SECRET).pipe(Effect.mapError(notKept));

  return {
    saved: Effect.map(read, Option.isSome),
    save: Effect.fn("ComputeTailnetKeys.save")(function* (client) {
      if (!client) return yield* secrets.remove(SECRET).pipe(Effect.mapError(notKept));
      yield* Effect.gen(function* () {
        const send = yield* signIn(client);
        for (const level of ComputeTailnetLevel.literals) {
          const { id } = yield* make(send, level);
          // One that stays is of no use to anyone, and ends in five minutes.
          yield* send(HttpClientRequest.delete(`${API}/tailnet/-/keys/${id}`)).pipe(Effect.ignore);
        }
      }).pipe(Effect.timeout("30 seconds"), Effect.mapError(publicError));
      yield* encodeStored(client).pipe(
        Effect.flatMap((json) => secrets.set(SECRET, new TextEncoder().encode(json))),
        Effect.mapError(notKept),
      );
    }),
    makeKey: Effect.fn("ComputeTailnetKeys.makeKey")(function* (level) {
      const stored = yield* read;
      if (Option.isNone(stored)) return yield* failure("not_found", "policy");
      const client = yield* decodeStored(new TextDecoder().decode(stored.value)).pipe(
        Effect.mapError(notKept),
      );
      const { key } = yield* signIn(client).pipe(
        Effect.flatMap((send) => make(send, level)),
        Effect.timeout("15 seconds"),
        Effect.mapError(publicError),
      );
      return Redacted.make(key);
    }),
  } satisfies ComputeTailnetPort;
});
