import type { RosterKey } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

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

export const watchRoster = Effect.gen(function* () {
  const roster = yield* IdentityRoster.IdentityRoster;
  const check = yield* SignatureCheck.SignatureCheck;
  let previous = new Map<string, RosterKey>();
  yield* roster.changes.pipe(
    Stream.runForEach(
      Effect.fn("Identity.onRoster")(function* (snapshot) {
        const next = new Map(snapshot.keys.map((k) => [k.fingerprint, k]));
        for (const [fp, key] of next) {
          const before = previous.get(fp);
          if (!before || before.removedAt !== key.removedAt || before.publicKey !== key.publicKey) {
            yield* check.recheckUnknown(fp).pipe(Effect.ignore);
            if (key.removedAt) yield* check.recheckRemoved(fp).pipe(Effect.ignore);
          }
        }
        for (const fp of previous.keys())
          if (!next.has(fp)) yield* check.recheckRemoved(fp).pipe(Effect.ignore);
        previous = next;
      }),
    ),
    Effect.ignore({ log: true }),
    Effect.forkScoped,
  );
});

const rosterAndCheck = SignatureCheck.layer.pipe(
  Layer.provideMerge(IdentityRoster.layer),
  Layer.provideMerge(SignatureCheck.layerAttachBridge),
);

export const layerBase = Layer.mergeAll(rosterAndCheck, GitHubKeys.layer);

export const layerOrchestration = Layer.mergeAll(Overrides.layer, BackSigning.layer);

export const layer = layerOrchestration.pipe(Layer.provideMerge(layerBase));

export const identityHandlers = Effect.gen(function* () {
  return handlerGroup<`identity.${string}`>()({
    ...(yield* rosterHandlers),
    ...(yield* quoteHandlers),
    ...(yield* overrideHandlers),
    ...(yield* backSigningHandlers),
  });
});

export const layerWithQuotes = QuoteResolver.layer.pipe(Layer.provideMerge(layer));
