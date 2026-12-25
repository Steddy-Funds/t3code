import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Redacted from "effect/Redacted";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const SECRET_NAME = "app-keys";
const APP_KEY_PREFIX = "sk-t3c-";

const bytes = (text: string) => new TextEncoder().encode(text);

export const make = Effect.fn("AppKeySecrets.make")(function* (environmentId: EnvironmentId) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const mac = yield* Mac.Mac;
  const digest = yield* Digest.Digest;
  const readSigningKey = yield* Effect.cached(
    Effect.flatMap(secrets.getOrCreateRandom(SECRET_NAME, 32), (secret) =>
      Mac.key(Mac.hmacSha256, secret),
    ),
  );
  const nameOf = (threadId: ThreadId, label: string) => `${environmentId}/${threadId}/${label}`;

  return {
    idOf: (threadId: ThreadId, label: string) =>
      digest.digestHex(Digest.sha256, bytes(nameOf(threadId, label))),
    keyOf: Effect.fn("AppKeySecrets.keyOf")(function* (threadId: ThreadId, label: string) {
      const tag = yield* mac.sign(yield* readSigningKey, bytes(nameOf(threadId, label)));
      return Redacted.make(`${APP_KEY_PREFIX}${Hex.encode(tag).slice(0, 32)}`);
    }),
    hashOf: (key: Redacted.Redacted<string>) =>
      digest.digestHex(Digest.sha256, bytes(Redacted.value(key))),
  };
});
