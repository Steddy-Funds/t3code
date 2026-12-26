import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { handlerGroup } from "../wsHandlers/handlerGroup.ts";
import * as BackSigning from "./BackSigning.ts";

type BackSigningMethod =
  | typeof WS_METHODS.identityListUnsignedMessages
  | typeof WS_METHODS.identityGetConfirmPayload
  | typeof WS_METHODS.identityConfirmMessage;

export const backSigningHandlers = Effect.gen(function* () {
  const backSigning = yield* BackSigning.BackSigning;

  return handlerGroup<BackSigningMethod>()({
    [WS_METHODS.identityListUnsignedMessages]: (input) => backSigning.unsigned(input, input.cursor),
    [WS_METHODS.identityGetConfirmPayload]: (input) => backSigning.confirmPayload(input),
    [WS_METHODS.identityConfirmMessage]: (input) => backSigning.confirm(input),
  });
});
