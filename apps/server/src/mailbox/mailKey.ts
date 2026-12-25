import { type MailKey, MailKeyHash } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

const bytesOf = (text: string) => new TextEncoder().encode(text);

export const mailKeyHashOf = Effect.fn("mailKeyHashOf")(function* (key: MailKey) {
  const digest = yield* Digest.Digest;
  return MailKeyHash.make(yield* digest.digestHex(Digest.sha256, bytesOf(Redacted.value(key))));
});

export const sameMailKey = (left: string, right: string) =>
  Mac.timingSafeEqual(bytesOf(left), bytesOf(right));
