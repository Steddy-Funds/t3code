import { MessageSigner } from "@t3tools/client-runtime/platform";
import type { SignedStatement, SignResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  mobileSigningFailure,
  mobileSigningKeys,
  resolveMobileSigningKey,
  type MobileSigningKeys,
} from "./signingKeys";

export function makeMobileMessageSigner(
  keys: Pick<MobileSigningKeys, "getKeysState" | "signMessage"> = mobileSigningKeys,
): MessageSigner.MessageSigner["Service"] {
  return MessageSigner.MessageSigner.of({
    resolveKey: Effect.fn("MessageSigner.mobile.resolveKey")(
      (options?: MessageSigner.MessageSignOptions) =>
        Effect.tryPromise({
          try: async () => resolveMobileSigningKey(await keys.getKeysState(), options),
          catch: mobileSigningFailure,
        }).pipe(Effect.catch(Effect.succeed)),
    ),
    sign: Effect.fn("MessageSigner.mobile.sign")(
      (
        statement: SignedStatement,
        text: string,
        options?: MessageSigner.MessageSignOptions,
      ): Effect.Effect<SignResult> =>
        Effect.tryPromise({
          try: async () => {
            const result = await keys.signMessage({ ...options, statement, text });
            return result.is === "unavailable" ? mobileSigningFailure(result) : result;
          },
          catch: mobileSigningFailure,
        }).pipe(Effect.catch(Effect.succeed)),
    ),
  });
}

export const layer = Layer.succeed(MessageSigner.MessageSigner, makeMobileMessageSigner());
