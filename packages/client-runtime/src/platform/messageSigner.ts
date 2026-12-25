import type { ProjectId, SignedStatement, SignResult } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface MessageSignOptions {
  readonly projectId?: ProjectId | undefined;
  readonly fingerprint?: string | undefined;
}

export class MessageSigner extends Context.Service<
  MessageSigner,
  {
    readonly sign: (
      statement: SignedStatement,
      text: string,
      options?: MessageSignOptions,
    ) => Effect.Effect<SignResult>;
  }
>()("@t3tools/client-runtime/platform/messageSigner") {}

export const unavailableLayer = Layer.succeed(MessageSigner, {
  sign: Effect.fn("MessageSigner.sign")(() =>
    Effect.succeed({ is: "unavailable", why: "client" } as const),
  ),
});
