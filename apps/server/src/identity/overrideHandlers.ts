import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { handlerGroup } from "../wsHandlers/handlerGroup.ts";
import * as Overrides from "./Overrides.ts";

type OverrideMethod =
  | typeof WS_METHODS.identityRecordOverride
  | typeof WS_METHODS.identityGetOverrides
  | typeof WS_METHODS.identityOverrideHolders
  | typeof WS_METHODS.identityNotifyOverride
  | typeof WS_METHODS.identitySyncOverrides
  | typeof WS_METHODS.identitySubscribeOverrides;

export const overrideHandlers = Effect.gen(function* () {
  const overrides = yield* Overrides.Overrides;

  return handlerGroup<OverrideMethod>()({
    [WS_METHODS.identityRecordOverride]: (input) => overrides.record(input),
    [WS_METHODS.identityGetOverrides]: (input) =>
      overrides.ofMany(input.refs).pipe(Effect.map((list) => ({ overrides: list }))),
    [WS_METHODS.identityOverrideHolders]: (input) =>
      overrides.holders(input.ref).pipe(Effect.map((holders) => ({ holders }))),
    [WS_METHODS.identityNotifyOverride]: (input) => overrides.notify(input.ref, input.threadIds),
    [WS_METHODS.identitySyncOverrides]: (input) => overrides.sync(input.overrides),
    [WS_METHODS.identitySubscribeOverrides]: () => overrides.changes,
  });
});
