import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type GatewayBudgetKeyFileRefusal, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { describe } from "vite-plus/test";

import {
  FAKE_GATEWAY_URL,
  FAKE_MANAGER_KEY,
  makeFakeBudgetGateway,
} from "../../testkit/FakeBudgetGateway.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";
import * as GatewayBudgetConnection from "./GatewayBudgetConnection.ts";
import * as GatewayBudgetKeyFile from "./GatewayBudgetKeyFile.ts";
import * as GatewayKeys from "./GatewayKeys.ts";

const makeHome = () => {
  const lines: Array<string> = [];
  const layerFiles = ServerSecretStore.layer.pipe(
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-key-file-test-" })),
    ),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerLines = Logger.layer(
    [Logger.make(({ message }) => void lines.push(String(message)))],
    { mergeWithExisting: false },
  );
  return {
    lines,
    layer: ServerSettings.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(layerFiles),
      Layer.provideMerge(layerLines),
    ),
    layerWithoutStoredSecrets: ServerSettings.layerTest({
      gatewayBudget: { url: FAKE_GATEWAY_URL },
    }).pipe(Layer.provideMerge(layerFiles), Layer.provideMerge(layerLines)),
  };
};

const startServer = Effect.gen(function* () {
  const gateway = makeFakeBudgetGateway();
  return yield* GatewayBudgetKeyFile.GatewayBudgetKeyFile.pipe(
    Effect.provide(
      GatewayBudgetKeyFile.layer.pipe(
        Layer.provide(GatewayBudgetConnection.layer),
        Layer.provide(GatewayBudgetClient.layer.pipe(Layer.provide(gateway.layer))),
        Layer.provide(SecretResolver.layer),
      ),
    ),
  );
});

const saveAddressAs = Effect.fnUntraced(function* (url: string) {
  const settings = yield* ServerSettings.ServerSettingsService;
  yield* settings.updateSettings({ gatewayBudget: { url } });
});
const saveAddress = saveAddressAs(FAKE_GATEWAY_URL);

const keyFilePath = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return (yield* Path.Path).join(stateDir, GatewayBudgetKeyFile.KEY_FILE_NAME);
});

const writeKeyFile = Effect.fnUntraced(function* (
  content: string,
  mode = 0o600,
  fileName: string = GatewayBudgetKeyFile.KEY_FILE_NAME,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* Path.Path).join(yield* keyFilePath, "..", fileName);
  yield* fs.writeFileString(path, content);
  yield* fs.chmod(path, mode);
});

const keyFileExists = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readDirectory((yield* ServerConfig.ServerConfig).stateDir)).includes(
    GatewayBudgetKeyFile.KEY_FILE_NAME,
  );
});

const storedKey = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return Option.match(yield* secrets.get("gateway-budget-key"), {
    onNone: () => null,
    onSome: (bytes) => new TextDecoder().decode(bytes),
  });
});

const refusals: ReadonlyArray<{
  readonly reason: GatewayBudgetKeyFileRefusal;
  readonly file: string;
  readonly put: Effect.Effect<
    void,
    PlatformError.PlatformError,
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >;
  readonly serverUserId?: number;
}> = [
  {
    reason: "wrong_mode",
    file: "readable by the group",
    put: writeKeyFile(FAKE_MANAGER_KEY, 0o640),
  },
  { reason: "wrong_mode", file: "readable by all", put: writeKeyFile(FAKE_MANAGER_KEY, 0o604) },
  {
    reason: "wrong_owner",
    file: "of another user",
    put: writeKeyFile(FAKE_MANAGER_KEY),
    serverUserId: (process.getuid?.() ?? 0) + 1,
  },
  {
    reason: "symlink",
    file: "a link to a good file",
    put: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* keyFilePath;
      yield* fs.writeFileString(`${path}.elsewhere`, FAKE_MANAGER_KEY, { mode: 0o600 });
      yield* fs.symlink(`${path}.elsewhere`, path);
    }),
  },
  {
    reason: "not_a_file",
    file: "a folder",
    put: Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).makeDirectory(yield* keyFilePath);
    }),
  },
  { reason: "empty", file: "no byte", put: writeKeyFile("") },
  { reason: "empty", file: "a line break alone", put: writeKeyFile("\n") },
  { reason: "not_a_key", file: "two lines", put: writeKeyFile(`${FAKE_MANAGER_KEY}\nsecond-line`) },
  { reason: "not_a_key", file: "a key too long to send", put: writeKeyFile("k".repeat(513)) },
];

describe("GatewayBudgetKeyFile", () => {
  it.effect("moves the key into the secret store, and a later file replaces it", () => {
    const { layer, lines } = makeHome();
    return Effect.gen(function* () {
      yield* saveAddress;
      const server = yield* startServer;
      assert.deepEqual(yield* server.check, { _tag: "NotConfigured" });

      yield* writeKeyFile("first-key\n");
      assert.deepEqual(yield* server.take, Option.none());
      assert.equal(yield* storedKey, "first-key");
      assert.isFalse(yield* keyFileExists);
      assert.deepEqual(yield* server.check, { _tag: "KeyRejected" });

      yield* writeKeyFile(FAKE_MANAGER_KEY);
      assert.deepEqual(yield* server.check, { _tag: "Accepted", role: "manager" });
      assert.equal(yield* storedKey, FAKE_MANAGER_KEY);
      assert.isFalse(yield* keyFileExists);
      assert.notInclude(lines.join("\n"), "first-key");
      assert.notInclude(lines.join("\n"), FAKE_MANAGER_KEY);
    }).pipe(Effect.provide(layer));
  });

  it.effect("takes the user's and the spare key too, and none of them reaches a client", () => {
    const { layer, lines } = makeHome();
    const keys = [FAKE_MANAGER_KEY, "made-up-user-key", "made-up-spare-key"];
    return Effect.gen(function* () {
      yield* saveAddress;
      const server = yield* startServer;
      const settings = yield* ServerSettings.ServerSettingsService;
      const saved = Effect.map(settings.getSettings, ({ gatewayBudget }) => gatewayBudget);
      yield* writeKeyFile(FAKE_MANAGER_KEY);
      yield* writeKeyFile("made-up-user-key", 0o644, "gateway-user.key");
      yield* writeKeyFile("made-up-spare-key", 0o600, "gateway-spare.key");
      assert.deepEqual(yield* server.check, { _tag: "Accepted", role: "manager" });
      assert.deepInclude(yield* saved, { userKey: "", spareKey: "made-up-spare-key" });

      yield* writeKeyFile("made-up-user-key", 0o600, "gateway-user.key");
      yield* server.take;
      assert.deepInclude(yield* saved, { key: FAKE_MANAGER_KEY, userKey: "made-up-user-key" });

      const client = ServerSettings.redactServerSettingsForClient(yield* settings.getSettings, {
        secretReferences: true,
      });
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const disk = yield* (yield* FileSystem.FileSystem).readFileString(settingsPath);
      for (const key of keys)
        for (const text of [JSON.stringify(client), disk, ...lines]) assert.notInclude(text, key);

      yield* saveAddressAs("https://another-gateway.example");
      assert.deepInclude(yield* saved, { key: "", userKey: "", spareKey: "" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("a replaced key file is the key of the very next choice", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const layerInstances = Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
        ...empty,
        getInstance: () =>
          Effect.succeed({
            apiAddress: () => Effect.succeed(FAKE_GATEWAY_URL),
          } as unknown as ProviderInstance),
      })),
    ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
    return Effect.gen(function* () {
      yield* saveAddress;
      const server = yield* startServer;
      const { choiceOf, changes } = yield* GatewayKeys.GatewayKeys;
      const heard = yield* Queue.unbounded<void>();
      yield* changes.pipe(
        Stream.runForEach(() => Queue.offer(heard, undefined)),
        Effect.forkScoped({ startImmediately: true }),
      );
      for (const key of ["made-up-key-1", "made-up-key-2"]) {
        yield* writeKeyFile(key, 0o600, "gateway-user.key");
        yield* server.take;
        yield* Queue.take(heard);
        const choice = yield* choiceOf(instanceId, "user");
        assert.isTrue(choice.name === "user" && Redacted.value(choice.key) === key);
      }
    }).pipe(
      Effect.provide(
        GatewayKeys.layer.pipe(
          Layer.provide(layerInstances),
          Layer.provide(SecretResolver.layer),
          Layer.provide(ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
          Layer.provideMerge(makeHome().layer),
        ),
      ),
    );
  });

  it.effect.each(refusals)(
    "leaves a refused file where it is, and says so once: $reason, $file",
    ({ reason, put, serverUserId }) => {
      const { layer, lines } = makeHome();
      return Effect.gen(function* () {
        yield* saveAddress;
        const server = yield* startServer;
        yield* put;
        assert.deepEqual(yield* server.take, Option.some(reason));
        assert.deepEqual(yield* server.check, { _tag: "KeyFileRefused", reason });
        assert.isTrue(yield* keyFileExists);
        assert.isNull(yield* storedKey);

        const path = yield* keyFilePath;
        assert.lengthOf(
          lines.filter((line) => line.includes(path)),
          1,
        );
        assert.notInclude(lines.join("\n"), FAKE_MANAGER_KEY);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.UserId, serverUserId ?? process.getuid?.()),
      );
    },
  );

  it.effect("takes a refused file once its mode is put right", () =>
    Effect.gen(function* () {
      yield* saveAddress;
      const server = yield* startServer;
      yield* writeKeyFile(FAKE_MANAGER_KEY, 0o644);
      assert.deepEqual(yield* server.take, Option.some("wrong_mode"));
      yield* (yield* FileSystem.FileSystem).chmod(yield* keyFilePath, 0o600);
      assert.deepEqual(yield* server.check, { _tag: "Accepted", role: "manager" });
    }).pipe(Effect.provide(makeHome().layer)),
  );

  it.effect.each([
    { address: "none", url: "" },
    { address: "one without a scheme", url: "gateway.example.test:8317" },
  ])("keeps the file until a usable address is saved, with $address so far", ({ url }) =>
    Effect.gen(function* () {
      yield* saveAddressAs(url);
      const server = yield* startServer;
      yield* writeKeyFile(FAKE_MANAGER_KEY);
      assert.deepEqual(yield* server.check, { _tag: "KeyFileRefused", reason: "no_address" });
      assert.isTrue(yield* keyFileExists);
      yield* saveAddress;
      assert.deepEqual(yield* server.check, { _tag: "Accepted", role: "manager" });
    }).pipe(Effect.provide(makeHome().layer)),
  );

  it.effect("keeps the file until the secret store gives the same key back", () => {
    const { layerWithoutStoredSecrets } = makeHome();
    return Effect.gen(function* () {
      const server = yield* startServer;
      yield* writeKeyFile(FAKE_MANAGER_KEY);
      assert.deepEqual(yield* server.take, Option.some("not_stored"));
      assert.isTrue(yield* keyFileExists);
    }).pipe(Effect.provide(layerWithoutStoredSecrets));
  });

  it.effect("keeps a file put there while the key before it was being stored", () =>
    Effect.gen(function* () {
      yield* saveAddress;
      yield* writeKeyFile("first-key");
      const settings = yield* ServerSettings.ServerSettingsService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* keyFilePath;
      const server = yield* startServer.pipe(
        Effect.provideService(
          ServerSettings.ServerSettingsService,
          ServerSettings.ServerSettingsService.of({
            ...settings,
            updateSettings: (patch) =>
              settings
                .updateSettings(patch)
                .pipe(
                  Effect.tap(() =>
                    patch.gatewayBudget?.key === "first-key"
                      ? fs.writeFileString(path, FAKE_MANAGER_KEY).pipe(Effect.orDie)
                      : Effect.void,
                  ),
                ),
          }),
        ),
      );
      assert.deepEqual(yield* server.take, Option.none());
      assert.equal(yield* storedKey, "first-key");
      assert.isTrue(yield* keyFileExists);
      assert.deepEqual(yield* server.check, { _tag: "Accepted", role: "manager" });
      assert.isFalse(yield* keyFileExists);
    }).pipe(Effect.provide(makeHome().layer)),
  );

  it.effect("finishes after a server that stopped between storing and removing", () =>
    Effect.gen(function* () {
      yield* saveAddress;
      yield* writeKeyFile(FAKE_MANAGER_KEY);
      const settings = yield* ServerSettings.ServerSettingsService;
      const stored = yield* Deferred.make<void>();
      const stopping = yield* startServer.pipe(
        Effect.flatMap((server) => server.take),
        Effect.provideService(
          ServerSettings.ServerSettingsService,
          ServerSettings.ServerSettingsService.of({
            ...settings,
            updateSettings: (patch) =>
              settings.updateSettings(patch).pipe(
                Effect.tap(() => Deferred.succeed(stored, undefined)),
                Effect.andThen(Effect.never),
              ),
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(stored);
      yield* Fiber.interrupt(stopping);
      assert.equal(yield* storedKey, FAKE_MANAGER_KEY);
      assert.isTrue(yield* keyFileExists);

      const next = yield* startServer;
      assert.deepEqual(yield* next.check, { _tag: "Accepted", role: "manager" });
      assert.isFalse(yield* keyFileExists);
      assert.equal(yield* storedKey, FAKE_MANAGER_KEY);
    }).pipe(Effect.provide(makeHome().layer)),
  );
});
