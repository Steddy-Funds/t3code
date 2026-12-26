import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { handlerGroup } from "../wsHandlers/handlerGroup.ts";
import * as QuoteResolver from "./QuoteResolver.ts";

type QuoteMethod =
  | typeof WS_METHODS.identityResolveQuote
  | typeof WS_METHODS.identityGetSignedBlock;

export const quoteHandlers = Effect.gen(function* () {
  const quotes = yield* QuoteResolver.QuoteResolver;

  return handlerGroup<QuoteMethod>()({
    [WS_METHODS.identityResolveQuote]: (input) => quotes.resolveOne(input.request),
    [WS_METHODS.identityGetSignedBlock]: (input) => quotes.renderSignedBlock(input),
  });
});
