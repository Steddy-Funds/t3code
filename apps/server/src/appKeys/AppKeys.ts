import type { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export interface ThreadAppKey {
  readonly url: string;
  readonly publicUrl: string;
  readonly key: Redacted.Redacted<string>;
}

export interface LabelledAppKey {
  readonly id: string;
  readonly url: string;
  readonly key: Redacted.Redacted<string>;
}

export interface AppKeyLimits {
  readonly stopUsd: number | null;
  readonly stopAt: DateTime.Utc | null;
}

export interface UnclaimedAppCalls {
  readonly usd: number;
  readonly partial: boolean;
  readonly strangers: ReadonlyArray<{ readonly label: string; readonly usd: number }>;
}

const refusals = {
  no_child_keys: "This thread's gateway gives no keys to apps.",
  unreachable: "The gateway did not answer.",
  label_taken: "Another key of this thread has that label.",
  thread_ended: "This thread is archived or deleted.",
} as const;

export class AppKeyRefusedError extends Schema.TaggedError<AppKeyRefusedError>()(
  "AppKeyRefusedError",
  { reason: Schema.Literals(["no_child_keys", "unreachable", "label_taken", "thread_ended"]) },
) {
  override get message(): string {
    return refusals[this.reason];
  }
}

export class AppKeys extends Context.Service<
  AppKeys,
  {
    readonly forThread: (
      threadId: ThreadId,
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ThreadAppKey | null>;
    readonly make: (input: {
      readonly threadId: ThreadId;
      readonly label: string;
      readonly usd?: number | undefined;
    }) => Effect.Effect<LabelledAppKey, AppKeyRefusedError>;
    readonly setLimits: (threadId: ThreadId, limits: AppKeyLimits) => Effect.Effect<void>;
    readonly unclaimedToday: Effect.Effect<UnclaimedAppCalls | null>;
  }
>()("t3/appKeys/AppKeys") {}

export const layerNone = Layer.succeed(
  AppKeys,
  AppKeys.of({
    forThread: Effect.fn("AppKeys.forThread")(() => Effect.succeed(null)),
    make: Effect.fn("AppKeys.make")(() =>
      Effect.fail(new AppKeyRefusedError({ reason: "no_child_keys" })),
    ),
    setLimits: Effect.fn("AppKeys.setLimits")(() => Effect.void),
    unclaimedToday: Effect.succeed(null),
  }),
);
