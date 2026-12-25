import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { handlerGroup } from "../wsHandlers/handlerGroup.ts";
import * as BackSigning from "./BackSigning.ts";
import * as GitHubKeys from "./GitHubKeys.ts";
import * as IdentityRoster from "./IdentityRoster.ts";
import * as Overrides from "./Overrides.ts";
import * as QuoteResolver from "./QuoteResolver.ts";
import * as SignatureCheck from "./SignatureCheck.ts";
import { backSigningHandlers } from "./backSigningHandlers.ts";
import { overrideHandlers } from "./overrideHandlers.ts";
import { quoteHandlers } from "./quoteHandlers.ts";
import { rosterHandlers } from "./rosterHandlers.ts";

export * as IdentityRoster from "./IdentityRoster.ts";
export * as GitHubKeys from "./GitHubKeys.ts";
export * as SignatureCheck from "./SignatureCheck.ts";
export * as QuoteResolver from "./QuoteResolver.ts";
export * as Overrides from "./Overrides.ts";
export * as BackSigning from "./BackSigning.ts";

export const layer = Layer.mergeAll(
  GitHubKeys.layer,
  QuoteResolver.layer,
  Layer.mergeAll(Overrides.layer, BackSigning.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(IdentityRoster.layer, SignatureCheck.layer)),
  ),
);

export const identityHandlers = Effect.gen(function* () {
  return handlerGroup<`identity.${string}`>()({
    ...(yield* rosterHandlers),
    ...(yield* quoteHandlers),
    ...(yield* overrideHandlers),
    ...(yield* backSigningHandlers),
  });
});
