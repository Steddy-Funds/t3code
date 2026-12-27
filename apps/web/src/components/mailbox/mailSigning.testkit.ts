import { MessageSigner } from "@t3tools/client-runtime/platform";
import type { SignedStatement } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export function mailSigningFixture() {
  const calls: Array<{ statement: SignedStatement; text: string }> = [];
  let failure: { call: number; message: string } | undefined;
  let available = true;
  return {
    calls,
    failOn: (call: number, message: string) => {
      failure = { call, message };
    },
    reset: () => {
      calls.length = 0;
      failure = undefined;
      available = true;
    },
    disable: () => {
      available = false;
    },
    layer: Layer.succeed(MessageSigner.MessageSigner, {
      resolveKey: () =>
        available
          ? Effect.succeed({
              is: "available" as const,
              fingerprint: "A".repeat(40),
              signers: ["github:tester"],
            })
          : MessageSigner.unavailable.resolveKey(),
      sign: (statement, text) =>
        Effect.sync(() => {
          calls.push({ statement, text });
          return calls.length === failure?.call
            ? { is: "failed" as const, message: failure.message }
            : { is: "signed" as const, armored: `proof-${calls.length}-${statement.id}` };
        }),
    }),
  };
}
