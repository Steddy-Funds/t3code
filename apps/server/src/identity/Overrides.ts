import {
  IdentityError,
  type IdentityNotifyOverrideResult,
  type IdentityOverridesSnapshot,
  type IdentityRecordOverrideInput,
  type IdentitySyncOverridesResult,
  type MessageRef,
  type OverrideHolder,
  type OverrideRecord,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

const EMPTY_OVERRIDES_SNAPSHOT: IdentityOverridesSnapshot = { overrides: [] };

const notAvailable = (operation: string) =>
  Effect.fail(
    new IdentityError({
      code: "not_available",
      message: `Overrides.${operation} is not available yet.`,
    }),
  );

export class Overrides extends Context.Service<
  Overrides,
  {
    readonly record: (
      input: IdentityRecordOverrideInput,
    ) => Effect.Effect<OverrideRecord, IdentityError>;
    readonly of: (ref: MessageRef) => Effect.Effect<OverrideRecord | null, IdentityError>;
    readonly ofMany: (
      refs: ReadonlyArray<MessageRef>,
    ) => Effect.Effect<ReadonlyArray<OverrideRecord>, IdentityError>;
    readonly holders: (
      ref: MessageRef,
    ) => Effect.Effect<ReadonlyArray<OverrideHolder>, IdentityError>;
    readonly notify: (
      ref: MessageRef,
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<IdentityNotifyOverrideResult, IdentityError>;
    readonly sync: (
      overrides: ReadonlyArray<OverrideRecord>,
    ) => Effect.Effect<IdentitySyncOverridesResult, IdentityError>;
    readonly changes: Stream.Stream<IdentityOverridesSnapshot, IdentityError>;
  }
>()("t3/identity/Overrides") {}

export const layer = Layer.succeed(Overrides, {
  record: Effect.fn("Overrides.record")(() => notAvailable("record")),
  of: Effect.fn("Overrides.of")(() => Effect.succeed(null)),
  ofMany: Effect.fn("Overrides.ofMany")(() => Effect.succeed([])),
  holders: Effect.fn("Overrides.holders")(() => Effect.succeed([])),
  notify: Effect.fn("Overrides.notify")(() => notAvailable("notify")),
  sync: Effect.fn("Overrides.sync")(() => notAvailable("sync")),
  changes: Stream.make(EMPTY_OVERRIDES_SNAPSHOT),
});
