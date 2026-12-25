import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as AppKeys from "../appKeys/AppKeys.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadModelEnv from "./ThreadModelEnv.ts";

const KEY = `sk-t3c-${"5f".repeat(16)}`;

const variablesIn = (from: "this-machine" | "a-sandbox", publicUrl: string | null) =>
  Effect.gen(function* () {
    const modelEnv = yield* ThreadModelEnv.make;
    const variables = yield* modelEnv.forThread({
      threadId: ThreadId.make("thread"),
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      folders: ["/project"],
      from,
    });
    return Object.fromEntries(
      Object.entries(variables).map(([name, value]) => [name, Redacted.value(value)]),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({}),
        Layer.succeed(T3ProjectFileLoader.T3ProjectFileLoader, {
          load: () =>
            Effect.succeedSome({
              modelEnv: { APP_KEY: "{key}", APP_URL: "{url}/v1", OTHER_KEY: "" },
            }),
        }),
        Layer.effect(
          AppKeys.AppKeys,
          Effect.map(AppKeys.AppKeys, (keys) => ({
            ...keys,
            forThread: () =>
              Effect.succeed({
                url: "http://127.0.0.1:8317",
                publicUrl,
                key: Redacted.make(KEY),
              }),
          })),
        ).pipe(Layer.provide(AppKeys.layerNone)),
      ),
    ),
  );

it.effect("gives a sandbox the gateway's public address, and nothing when it has none", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* variablesIn("a-sandbox", "https://gateway.example"), {
      APP_KEY: KEY,
      APP_URL: "https://gateway.example/v1",
      OTHER_KEY: "",
    });
    assert.deepEqual(yield* variablesIn("a-sandbox", null), {});
    assert.equal((yield* variablesIn("this-machine", null)).APP_URL, "http://127.0.0.1:8317/v1");
  }),
);
