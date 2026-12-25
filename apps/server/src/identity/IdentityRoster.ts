import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  IdentityError,
  type IdentityPinFirstInput,
  type IdentityRosterSnapshot,
  type IdentitySyncRosterResult,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

const notAvailable = (operation: string) =>
  Effect.fail(
    new IdentityError({
      code: "not_available",
      message: `IdentityRoster.${operation} is not available yet.`,
    }),
  );

export class IdentityRoster extends Context.Service<
  IdentityRoster,
  {
    readonly current: Effect.Effect<IdentityRosterSnapshot, IdentityError>;
    readonly changes: Stream.Stream<IdentityRosterSnapshot, IdentityError>;
    readonly pinFirst: (
      input: IdentityPinFirstInput,
    ) => Effect.Effect<IdentityRosterSnapshot, IdentityError>;
    readonly append: (
      entry: SignedRosterEntry,
    ) => Effect.Effect<IdentityRosterSnapshot, IdentityError>;
    readonly sync: (
      entries: ReadonlyArray<SignedRosterEntry>,
    ) => Effect.Effect<IdentitySyncRosterResult, IdentityError>;
  }
>()("t3/identity/IdentityRoster") {}

export const layer = Layer.succeed(IdentityRoster, {
  current: Effect.succeed(EMPTY_IDENTITY_ROSTER_SNAPSHOT),
  changes: Stream.make(EMPTY_IDENTITY_ROSTER_SNAPSHOT),
  pinFirst: Effect.fn("IdentityRoster.pinFirst")(() => notAvailable("pinFirst")),
  append: Effect.fn("IdentityRoster.append")(() => notAvailable("append")),
  sync: Effect.fn("IdentityRoster.sync")(() => notAvailable("sync")),
});
