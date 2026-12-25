import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";

import * as AppKeys from "../../../appKeys/AppKeys.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as AppKeyHandlers from "./handlers.ts";
import { AppKeyToolkit } from "./tools.ts";

const caller = ThreadId.make("thread-caller");

const byThread: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:keys"),
  requestNamespace: "provider:caller",
  thread: {
    threadId: caller,
    providerSessionId: "provider:caller",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
};
const byLinkedMachine: McpInvocationContext.McpInvocationScope = {
  ...byThread,
  thread: undefined,
  client: { sessionId: "session", label: "Elsewhere", access: "full-access", linked: true },
};

const layerSecrets = SecretRequests.layer.pipe(
  Layer.provideMerge(
    ServerSecretStore.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "app-key-test-" })),
    ),
  ),
  Layer.provide(
    Layer.succeed(
      SecretResolver.SecretResolver,
      SecretResolver.SecretResolver.of({
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
        label: (provider) => Effect.succeed(provider),
      }),
    ),
  ),
  Layer.provide(liveThreadsLayer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const keyOf = (made: number) => `sk-t3c-${String(made).repeat(32)}`;

const fixture = (refusal?: AppKeys.AppKeyRefusedError["reason"]) => {
  const asked: Array<unknown> = [];
  const layerKeys = Layer.effect(
    AppKeys.AppKeys,
    Effect.map(AppKeys.AppKeys, (none) =>
      AppKeys.AppKeys.of({
        ...none,
        make: (input) => {
          asked.push(input);
          return refusal === undefined
            ? Effect.succeed({
                id: `key-${asked.length}`,
                url: "https://gateway.example",
                key: Redacted.make(keyOf(asked.length)),
              })
            : Effect.fail(new AppKeys.AppKeyRefusedError({ reason: refusal }));
        },
      }),
    ),
  ).pipe(Layer.provide(AppKeys.layerNone));
  const layer = McpToolAccess.HandlersLayer.layer(AppKeyHandlers.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(liveThreadsLayer, layerKeys, layerSecrets)),
  );
  const call = (input: Schema.Json, scope = byThread) =>
    AppKeyToolkit.pipe(
      Effect.flatMap((kit) =>
        kit.handle("t3_app_key", input as never).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result),
        ),
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    );
  return { asked, call, layer };
};

const keyFiles = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const { directory } = yield* ServerSecretStore.ServerSecretStore;
  const folder = `${directory}/files`;
  return (yield* files.exists(folder))
    ? (yield* files.readDirectory(folder)).map((name) => `${folder}/${name}`)
    : [];
});

const isMade = Schema.is(Schema.Struct({ file: Schema.String, url: Schema.String }));

it.effect("makes a key for the calling thread only, and answers with its file, not the key", () => {
  const { asked, call, layer } = fixture();
  return Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const answers = [
      yield* call({ label: "  parser\n eval ", usd: 50, threadId: "thread-other" }),
      yield* call({ label: "smoke" }),
    ];
    assert.deepEqual(asked, [
      { threadId: caller, label: "parser eval", usd: 50 },
      { threadId: caller, label: "smoke", usd: undefined },
    ]);
    assert.notInclude(JSON.stringify(answers), "sk-t3c-");
    for (const [at, answer] of answers.entries()) {
      if (!isMade(answer)) return assert.fail(JSON.stringify(answer));
      assert.strictEqual(answer.url, "https://gateway.example");
      assert.strictEqual(yield* files.readFileString(answer.file), keyOf(at + 1));
      assert.strictEqual((yield* files.stat(answer.file)).mode & 0o777, 0o600);
      assert.include(yield* keyFiles, answer.file);
    }
  }).pipe(Effect.provide(layer));
});

it.effect("is neither offered to a linked machine nor answers one", () => {
  const { asked, call, layer } = fixture();
  return Effect.gen(function* () {
    const tool = AppKeyToolkit.tools.t3_app_key;
    assert.deepEqual(Object.keys(tool.parametersSchema.fields), ["label", "usd"]);
    assert.strictEqual(
      Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen),
      McpInvocationContext.hiddenFromOutsideClients,
    );
    const answer = yield* call({ label: "eval" }, byLinkedMachine);
    assert.propertyVal(answer, "code", "thread_credential_required");
    assert.lengthOf(asked, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("asks for no key with a label or a cap that can't be", () => {
  const { asked, call, layer } = fixture();
  return Effect.gen(function* () {
    for (const input of [{ label: " " }, { label: "x".repeat(61) }, { label: "eval", usd: 0 }])
      assert.propertyVal(yield* call(input), "code", "invalid_request");
    assert.lengthOf(asked, 0);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  ["no_child_keys", "capability_denied"],
  ["unreachable", "orchestration_error"],
  ["label_taken", "invalid_request"],
  ["thread_ended", "invalid_request"],
] as const)("says why there is no key, and writes no file: %s", ([reason, code]) => {
  const { call, layer } = fixture(reason);
  return Effect.gen(function* () {
    const answer = yield* call({ label: "eval" });
    assert.propertyVal(answer, "code", code);
    assert.propertyVal(answer, "message", new AppKeys.AppKeyRefusedError({ reason }).message);
    assert.lengthOf(yield* keyFiles, 0);
  }).pipe(Effect.provide(layer));
});
