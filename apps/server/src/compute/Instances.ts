// The sandbox providers of this machine. Each account is an instance of its own, with its key in the
// secret store and a folder that only its provider's client uses.
import {
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeFailure,
  ComputeProviderInstanceId,
  type ComputeProvider,
  type ComputeProviderCheck,
  type ComputeSaveProviderInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { boatAccount, makeBoat } from "./boat/BoatDriver.ts";
import { failure, newAdapterId } from "./Core.ts";
import type { KeptStarts, SandboxProvider } from "./SandboxProvider.ts";
import { makeSbx } from "./sbx/SbxDriver.ts";
import { makeSbxSetup } from "./sbx/SbxSetup.ts";

export type ComputeAccountInput = NonNullable<ComputeSaveProviderInput["account"]>;

export interface InstanceOptions {
  readonly environmentId: EnvironmentId;
  readonly sbx: string;
  readonly boat: string;
  /** Those that were added here, with their accounts. */
  readonly added: ReadonlyArray<ComputeAdapter>;
}

interface Instance extends Pick<ComputeAdapter, "provider" | "instanceId"> {
  readonly driver: SandboxProvider;
  last: {
    readonly atMs: number;
    readonly result: Result.Result<ComputeProviderCheck, ComputeFailure>;
  } | null;
}

const secretName = (id: ComputeProviderInstanceId) => `compute-provider-${id}`;
const notKept = () => failure("unavailable", "storage");
const unsupported = () => failure("unsupported_surface", "provider");

/** Asks the provider, unless it was asked within `maxAgeMs`. */
const checkOf = Effect.fnUntraced(function* (instance: Instance, maxAgeMs = 0) {
  const atMs = yield* Clock.currentTimeMillis;
  const { driver, last } = instance;
  if (last && atMs - last.atMs < maxAgeMs) return yield* Effect.fromResult(last.result);
  const available = yield* driver.available;
  const result = yield* Effect.result(available ? driver.check : Effect.fail(unsupported()));
  instance.last = { atMs, result };
  return yield* Effect.fromResult(result);
});

export const makeInstances = Effect.fn("ComputeInstances.make")(function* (
  options: InstanceOptions,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const secrets = yield* ServerSecretStore;
  const context = yield* Effect.context<
    ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
  >();
  const instances = new Map<ComputeAdapterId, Instance>();
  const idOf = (id: ComputeProviderInstanceId) => newAdapterId(id, options.environmentId);
  const folderOf = (id: ComputeProviderInstanceId) => path.join(stateDir, "compute-accounts", id);

  const boatFor = (instanceId: ComputeProviderInstanceId, folder: string, key: string) =>
    makeBoat(options.boat, boatAccount(folder, key)).pipe(
      Effect.map((driver): Instance => ({ provider: "boat", instanceId, driver, last: null })),
      Effect.provideContext(context),
    );

  /** By the machine's own sign-in. A linked machine may use these without anything added here. */
  const machine = new Map<ComputeProvider, Instance & { readonly accounts: boolean }>();
  const drivers = [
    ["sbx", yield* makeSbx(options.sbx), false],
    ["boat", yield* makeBoat(options.boat), true],
  ] as const;
  for (const [provider, driver, accounts] of drivers) {
    const instanceId = ComputeProviderInstanceId.make(provider);
    const instance = { provider, instanceId, driver, accounts, last: null };
    machine.set(provider, instance);
    instances.set(idOf(instanceId), instance);
  }
  const machineOf = Effect.fnUntraced(function* (provider: ComputeProvider) {
    return machine.get(provider) ?? (yield* unsupported());
  });

  const accountFolder = Effect.fnUntraced(function* (id: ComputeProviderInstanceId) {
    const folder = folderOf(id);
    yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
    yield* fs.chmod(folder, 0o700);
    return folder;
  });

  for (const { adapterId, instanceId, provider, account, environmentId } of options.added) {
    const shared = machine.get(provider);
    if (!shared || environmentId !== options.environmentId) continue;
    if (account?.by !== "key") {
      instances.set(adapterId, { ...shared, instanceId });
      continue;
    }
    const kept = yield* secrets.get(secretName(instanceId)).pipe(Effect.option);
    const key = Option.flatten(kept).pipe(Option.map((bytes) => new TextDecoder().decode(bytes)));
    if (Option.isNone(key))
      yield* Effect.logWarning("The key of a compute provider can't be read", { instanceId });
    // Without its key it is signed out. It never falls back to the machine's own account.
    const instance = yield* accountFolder(instanceId).pipe(
      Effect.flatMap((folder) =>
        boatFor(
          instanceId,
          folder,
          Option.getOrElse(key, () => ""),
        ),
      ),
      Effect.option,
    );
    if (Option.isSome(instance)) instances.set(adapterId, instance.value);
    else instances.delete(adapterId);
  }

  const get = Effect.fnUntraced(function* (adapterId: ComputeAdapterId) {
    return instances.get(adapterId) ?? (yield* unsupported());
  });

  const dropAccount = (id: ComputeProviderInstanceId) =>
    Effect.andThen(
      secrets.remove(secretName(id)),
      fs.remove(folderOf(id), { recursive: true, force: true }),
    ).pipe(Effect.mapError(notKept));

  return {
    get,

    /** Getting Docker Sandboxes onto this machine. */
    setup: yield* makeSbxSetup({ command: options.sbx, stateDir }),

    /** What the provider says of the account it uses. */
    check: Effect.fn("ComputeInstances.check")(function* (
      adapterId: ComputeAdapterId,
      maxAgeMs?: number,
    ) {
      return yield* checkOf(yield* get(adapterId), maxAgeMs);
    }),

    /** How many more sandboxes fit there. */
    room: Effect.fn("ComputeInstances.room")(
      function* (adapterId: ComputeAdapterId) {
        const instance = yield* get(adapterId);
        return instance.driver.room(yield* checkOf(instance, 60_000));
      },
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => 0),
    ),

    closeBrowser: Effect.fn("ComputeInstances.closeBrowser")(function* (provider: ComputeProvider) {
      const { driver } = yield* machineOf(provider);
      if (!driver.closeBrowser || !(yield* driver.available)) return yield* unsupported();
      yield* driver.closeBrowser;
    }),

    /** Null only when a start there is known to be possible for one that leaves those `kept`. */
    noStarts: Effect.fn("ComputeInstances.noStarts")(function* (
      adapterId: ComputeAdapterId,
      kept: KeptStarts,
    ) {
      const instance = yield* get(adapterId);
      const { driver } = instance;
      if (!driver.noStarts) return yield* Effect.as(checkOf(instance), null);
      if (!(yield* driver.available)) return yield* unsupported();
      return yield* driver.noStarts(kept);
    }),

    /** Tries an account before it is saved. */
    test: Effect.fn("ComputeInstances.test")(function* (
      provider: ComputeProvider,
      account: ComputeAccountInput,
      maxAgeMs?: number,
    ) {
      const shared = yield* machineOf(provider);
      if (account.by === "machine") return yield* checkOf(shared, maxAgeMs);
      if (!shared.accounts) return yield* failure("invalid_request", "provider");
      const folder = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-compute-account-" })
        .pipe(Effect.mapError(notKept));
      return yield* checkOf(yield* boatFor(shared.instanceId, folder, account.key));
    }, Effect.scoped),

    use: Effect.fn("ComputeInstances.use")(function* (
      instanceId: ComputeProviderInstanceId,
      provider: ComputeProvider,
      account: ComputeAccountInput,
    ) {
      const shared = yield* machineOf(provider);
      if (account.by === "machine") {
        yield* dropAccount(instanceId);
        instances.set(idOf(instanceId), { ...shared, instanceId });
        return;
      }
      if (!shared.accounts) return yield* failure("invalid_request", "provider");
      const folder = yield* accountFolder(instanceId).pipe(Effect.mapError(notKept));
      yield* secrets
        .set(secretName(instanceId), new TextEncoder().encode(account.key))
        .pipe(Effect.mapError(notKept));
      instances.set(idOf(instanceId), yield* boatFor(instanceId, folder, account.key));
    }, Effect.asVoid),

    forget: Effect.fn("ComputeInstances.forget")(function* (instanceId: ComputeProviderInstanceId) {
      yield* dropAccount(instanceId);
      const shared = [...machine.values()].find((one) => one.instanceId === instanceId);
      if (shared) instances.set(idOf(instanceId), shared);
      else instances.delete(idOf(instanceId));
    }),

    /** Every kind there is, whether its client is here and whether it has accounts of its own. */
    kinds: Effect.forEach([...machine.values()], ({ provider, driver, accounts }) =>
      Effect.map(driver.available, (installed) => ({
        provider,
        accounts,
        installed,
        label: driver.label,
        sizes: driver.sizes,
      })),
    ),
  };
});
export type ComputeInstances = Effect.Success<ReturnType<typeof makeInstances>>;
