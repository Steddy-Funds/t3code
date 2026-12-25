import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const FirstRead = Schema.Struct({
  version: Schema.Literal(1),
  gatewayUrl: Schema.String,
  firstReadAt: Schema.DateTimeUtcFromString,
});
const FirstReadJson = Schema.fromJsonString(FirstRead);
const decodeFirstRead = Schema.decodeUnknownOption(FirstReadJson);
const encodeFirstRead = Schema.encodeEffect(FirstReadJson);

export class GatewayBudgetFirstRead extends Context.Service<
  GatewayBudgetFirstRead,
  {
    readonly of: (gatewayUrl: string, now: DateTime.Utc) => Effect.Effect<DateTime.Utc>;
  }
>()("t3/gatewayBudget/GatewayBudgetFirstRead") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, "gateway-budget.json");
  let known: typeof FirstRead.Type | null = null;

  const remember = Effect.fn("GatewayBudgetFirstRead.remember")(
    function* (firstRead: typeof FirstRead.Type) {
      yield* writeFileStringAtomically({ filePath, contents: yield* encodeFirstRead(firstRead) });
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catch((cause) => Effect.logWarning("gateway-budget.first-read-not-kept", { cause })),
      ),
  );

  const of = Effect.fn("GatewayBudgetFirstRead.of")(function* (
    gatewayUrl: string,
    now: DateTime.Utc,
  ) {
    known ??= yield* fileSystem.readFileString(filePath).pipe(
      Effect.map(decodeFirstRead),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );
    if (known?.gatewayUrl !== gatewayUrl) {
      known = { version: 1, gatewayUrl, firstReadAt: now };
      yield* remember(known);
    }
    return known.firstReadAt;
  });

  return GatewayBudgetFirstRead.of({ of });
});

export const layer = Layer.effect(GatewayBudgetFirstRead, make);
