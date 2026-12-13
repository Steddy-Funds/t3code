import { report } from "./common.mjs";
import * as Effect from "../../apps/server/node_modules/effect/dist/Effect.js";
import * as Fiber from "../../apps/server/node_modules/effect/dist/Fiber.js";
import * as TestClock from "../../apps/server/node_modules/effect/dist/testing/TestClock.js";
import * as Stream from "../../apps/server/node_modules/effect/dist/Stream.js";
import * as Layer from "../../apps/server/node_modules/effect/dist/Layer.js";
import * as BufferStore from "../../apps/server/src/codeIntel/BufferStore.ts";
import * as Prediction from "../../apps/server/src/editPrediction/EditPrediction.ts";
import { CodeIntel } from "../../apps/server/src/codeIntel/CodeIntel.ts";
import { ServerSettingsService } from "../../apps/server/src/serverSettings.ts";
import { TextGenerators } from "../../apps/server/src/textGeneration/TextGenerators.ts";
import { RecentChat } from "../../apps/server/src/editPrediction/RecentChat.ts";

const layer = Layer.effect(Prediction.EditPrediction, Prediction.make).pipe(
  Layer.provide(
    ServerSettingsService.layerTest({ tabCompletion: { enabled: true, model: "test" } }),
  ),
  Layer.provide(
    Layer.mock(CodeIntel)({
      documentText: () => Effect.succeed({ languageId: "tsp", text: "", revision: "r" }),
      languageRequest: () => Effect.sleep(25),
    }),
  ),
  Layer.provide(Layer.mock(RecentChat)({})),
  Layer.provide(
    Layer.mock(TextGenerators)({
      pick: () => Effect.as(Effect.sleep(25), { id: "test", label: "test" }),
      stream: () => Stream.fromEffect(Effect.as(Effect.sleep(100), { _tag: "text", text: "NONE" })),
    }),
  ),
);
const program = Effect.gen(function* () {
  const service = yield* Prediction.EditPrediction;
  const client = yield* service.connect(yield* BufferStore.connect);
  const ask = service
    .predict(
      { document: { cwd: "/work", path: "a.tsp" }, caret: { line: 0, character: 0 }, history: [] },
      client,
    )
    .pipe(Effect.match({ onSuccess: (x) => x.timing.contextMs, onFailure: (e) => e.reason }));
  const timings = [],
    counts = [];
  for (let i = 0; i < 20; i++) {
    const run = yield* Effect.all([ask, ask, ask], { concurrency: "unbounded" }).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust(1000);
    const results = yield* Fiber.join(run);
    if (results.some((x) => x !== "busy" && !Number.isFinite(x)))
      throw Error(JSON.stringify(results));
    const admitted = results.filter(Number.isFinite);
    timings.push(...admitted);
    counts.push(admitted.length);
  }
  report("25 ms generator lookup + 25 ms cursor", timings, "virtual ms");
  report("admitted from simultaneous burst of 3", counts, "streams");
});
await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(layer), Effect.provide(TestClock.layer())),
);
