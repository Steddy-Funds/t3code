import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as CodeIntel from "../codeIntel/CodeIntel.ts";
import * as BufferStore from "../codeIntel/BufferStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as EditPrediction from "./EditPrediction.ts";
import * as RecentChat from "./RecentChat.ts";

it.effect("overlaps model lookup with context and admits only two simultaneous streams", () =>
  Effect.gen(function* () {
    const service = yield* EditPrediction.EditPrediction;
    const client = yield* service.connect(yield* BufferStore.connect);
    const predict = service
      .predict(
        {
          document: { cwd: "/work", path: "a.tsp" },
          caret: { line: 0, character: 0 },
          history: [],
        },
        client,
      )
      .pipe(
        Effect.match({
          onFailure: (error) => error.reason,
          onSuccess: (result) => result.timing.contextMs,
        }),
      );
    const run = yield* Effect.all([predict, predict, predict], { concurrency: "unbounded" }).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(run)).toSorted()).toEqual([25, 25, "busy"]);
  }).pipe(
    Effect.provide(
      Layer.effect(EditPrediction.EditPrediction, EditPrediction.make).pipe(
        Layer.provide(
          ServerSettings.ServerSettingsService.layerTest({
            tabCompletion: { enabled: true, model: "test" },
          }),
        ),
        Layer.provide(
          Layer.mock(CodeIntel.CodeIntel)({
            documentText: () => Effect.succeed({ languageId: "tsp", text: "", revision: "r" }),
            languageRequest: () => Effect.sleep("25 millis"),
          }),
        ),
        Layer.provide(Layer.mock(RecentChat.RecentChat)({})),
        Layer.provide(
          Layer.mock(TextGenerators.TextGenerators)({
            pick: () =>
              Effect.as(Effect.sleep("25 millis"), {
                id: ProviderInstanceId.make("test"),
                label: "test",
              }),
            stream: () =>
              Stream.fromEffect(
                Effect.as(Effect.sleep("100 millis"), { _tag: "text" as const, text: "NONE" }),
              ),
          }),
        ),
      ),
    ),
  ),
);
