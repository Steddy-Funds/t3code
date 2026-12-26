import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  type MessageSignature,
  type MessageSenderIdentity,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as Overrides from "../identity/Overrides.ts";

type Read = (
  messages: ReadonlyArray<{ readonly signature?: MessageSignature | undefined }>,
) => Effect.Effect<MessageSenderIdentity>;
export const ReadPromptIdentity = Context.Reference<Read>(
  "t3/orchestration-v2/ReadPromptIdentity",
  {
    defaultValue: () => () => Effect.succeed({ keys: [], overrides: [] }),
  },
);

type OverridesReader = Overrides.Overrides["Service"]["ofMany"];

class PromptIdentityOverridesBridge extends Context.Service<
  PromptIdentityOverridesBridge,
  {
    readonly set: (read: OverridesReader) => Effect.Effect<void>;
    readonly get: Effect.Effect<OverridesReader | undefined>;
  }
>()("t3/orchestration-v2/PromptIdentity/PromptIdentityOverridesBridge") {}

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const roster = yield* IdentityRoster.IdentityRoster;
    const initial = yield* Effect.serviceOption(Overrides.Overrides);
    const bridgeRef = yield* Ref.make<OverridesReader | undefined>(
      Option.isSome(initial) ? initial.value.ofMany : undefined,
    );
    const bridge = PromptIdentityOverridesBridge.of({
      set: Effect.fn("PromptIdentityOverridesBridge.set")((read) => Ref.set(bridgeRef, read)),
      get: Ref.get(bridgeRef),
    });
    const read: Read = Effect.fn("PromptIdentity.read")(function* (messages: Parameters<Read>[0]) {
      const { keys } = yield* roster.current.pipe(
        Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT),
      );
      const valid = messages.flatMap(({ signature }) =>
        signature?.verdict.is === "valid"
          ? [
              {
                ref: { ...signature.statement.to, messageId: signature.statement.id },
                signer: { fingerprint: signature.fingerprint },
              },
            ]
          : [],
      );
      const ofMany = yield* bridge.get;
      const records =
        keys.length && valid.length && ofMany
          ? yield* ofMany(
              valid.map((entry) => entry.ref),
              valid.map((entry) => entry.signer),
            ).pipe(Effect.orElseSucceed(() => []))
          : [];
      return { keys, overrides: records };
    });
    return Context.make(ReadPromptIdentity, read).pipe(
      Context.add(PromptIdentityOverridesBridge, bridge),
    );
  }),
);

export const bindOverrides = Effect.gen(function* () {
  const bridge = yield* PromptIdentityOverridesBridge;
  const overrides = yield* Overrides.Overrides;
  yield* bridge.set(overrides.ofMany);
});
