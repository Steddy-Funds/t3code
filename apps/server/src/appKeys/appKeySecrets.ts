import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as Redacted from "effect/Redacted";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const SECRET_NAME = "app-keys";
const APP_KEY_PREFIX = "sk-t3c-";

export interface ChildKeyName {
  readonly threadId: ThreadId;
  readonly label: string;
  readonly parentHash: string;
}

const bytes = (text: string) => new TextEncoder().encode(text);

export const make = Effect.fn("AppKeySecrets.make")(function* (environmentId: EnvironmentId) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const mac = yield* Mac.Mac;
  const digest = yield* Digest.Digest;
  const readSigningKey = yield* Effect.cachedWithTTL(
    Effect.flatMap(secrets.getOrCreateRandom(SECRET_NAME, 32), (secret) =>
      Mac.key(Mac.hmacSha256, secret),
    ),
    (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  );
  const nameOf = ({ threadId, label, parentHash }: ChildKeyName) =>
    bytes(`${environmentId}/${parentHash}/${threadId}/${label}`);

  return {
    idOf: (name: ChildKeyName) => digest.digestHex(Digest.sha256, nameOf(name)),
    keyOf: Effect.fn("AppKeySecrets.keyOf")(function* (name: ChildKeyName) {
      const tag = yield* mac.sign(yield* readSigningKey, nameOf(name));
      return Redacted.make(`${APP_KEY_PREFIX}${Hex.encode(tag).slice(0, 32)}`);
    }),
    hashOf: (key: Redacted.Redacted<string>) =>
      digest.digestHex(Digest.sha256, bytes(Redacted.value(key))),
  };
});
