import {
  type IdentityConfirmMessageInput,
  type IdentityConfirmMessageResult,
  type IdentityConfirmPayloadInput,
  type IdentityConfirmPayloadResult,
  IdentityError,
  type UnsignedMessagesFilter,
  type UnsignedMessagesPage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const notAvailable = (operation: string) =>
  Effect.fail(
    new IdentityError({
      code: "not_available",
      message: `BackSigning.${operation} is not available yet.`,
    }),
  );

export class BackSigning extends Context.Service<
  BackSigning,
  {
    readonly unsigned: (
      filter: UnsignedMessagesFilter,
      cursor?: string,
    ) => Effect.Effect<UnsignedMessagesPage, IdentityError>;
    readonly confirmPayload: (
      input: IdentityConfirmPayloadInput,
    ) => Effect.Effect<IdentityConfirmPayloadResult, IdentityError>;
    readonly confirm: (
      input: IdentityConfirmMessageInput,
    ) => Effect.Effect<IdentityConfirmMessageResult, IdentityError>;
  }
>()("t3/identity/BackSigning") {}

export const layer = Layer.succeed(BackSigning, {
  unsigned: Effect.fn("BackSigning.unsigned")(() =>
    Effect.succeed({ items: [], nextCursor: null }),
  ),
  confirmPayload: Effect.fn("BackSigning.confirmPayload")(() => notAvailable("confirmPayload")),
  confirm: Effect.fn("BackSigning.confirm")(() => notAvailable("confirm")),
});
