import {
  type EnvironmentId,
  IdentityError,
  type IsoDateTime,
  type MessageId,
  type MessageSignature,
  type Sha256Hex,
  type SignedFileRef,
  type SignedMessageSubmission,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface SignatureCheckContext {
  readonly expectedTo?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  };
  readonly expectedMessageId?: MessageId;
  readonly files?: ReadonlyArray<SignedFileRef>;
  readonly contextSha256?: Sha256Hex;
  readonly previousDate?: IsoDateTime;
  readonly sentAt?: IsoDateTime;
  readonly checkReplay?: boolean;
  readonly allowReuseForMessageId?: MessageId;
}

const notAvailable = (operation: string) =>
  Effect.fail(
    new IdentityError({
      code: "not_available",
      message: `SignatureCheck.${operation} is not available yet.`,
    }),
  );

export class SignatureCheck extends Context.Service<
  SignatureCheck,
  {
    readonly check: (
      signature: SignedMessageSubmission,
      text: string,
      context?: SignatureCheckContext,
    ) => Effect.Effect<MessageSignature, IdentityError>;
    readonly recheckUnknown: (fingerprint: string) => Effect.Effect<number, IdentityError>;
  }
>()("t3/identity/SignatureCheck") {}

export const layer = Layer.succeed(SignatureCheck, {
  check: Effect.fn("SignatureCheck.check")(() => notAvailable("check")),
  recheckUnknown: Effect.fn("SignatureCheck.recheckUnknown")(() => notAvailable("recheckUnknown")),
});
