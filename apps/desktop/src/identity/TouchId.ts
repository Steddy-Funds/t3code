import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

export class TouchIdDeniedError extends Schema.TaggedError<TouchIdDeniedError>()(
  "TouchIdDeniedError",
  {
    message: Schema.String,
  },
) {}

export class TouchId extends Context.Service<
  TouchId,
  {
    readonly authorize: (reason: string) => Effect.Effect<void, TouchIdDeniedError>;
  }
>()("@t3tools/desktop/identity/TouchId") {}

export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;

  return TouchId.of({
    authorize: Effect.fn("TouchId.authorize")(function* (reason: string) {
      if (platform !== "darwin") {
        return;
      }
      yield* Effect.tryPromise({
        try: async () => {
          if (Electron.systemPreferences.canPromptTouchID())
            await Electron.systemPreferences.promptTouchID(reason);
        },
        catch: () =>
          new TouchIdDeniedError({ message: "Touch ID authorization was cancelled or denied." }),
      });
    }),
  });
});

export const layer = Layer.effect(TouchId, make);
