import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  type MessageSignature,
  type MessageSenderIdentity,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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

export const layer = Layer.effect(
  ReadPromptIdentity,
  Effect.gen(function* () {
    const roster = yield* IdentityRoster.IdentityRoster;
    const overrides = yield* Overrides.Overrides;
    return Effect.fn("PromptIdentity.read")(function* (messages: Parameters<Read>[0]) {
      const { keys } = yield* roster.current.pipe(
        Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT),
      );
      const refs = messages.flatMap(({ signature }) =>
        signature?.verdict.is === "valid"
          ? [{ ...signature.statement.to, messageId: signature.statement.id }]
          : [],
      );
      const records =
        keys.length && refs.length
          ? yield* overrides.ofMany(refs).pipe(Effect.orElseSucceed(() => []))
          : [];
      return { keys, overrides: records };
    });
  }),
);
