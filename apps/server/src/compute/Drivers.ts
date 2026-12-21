// The sandbox providers installed on this host, for the local controller and for a linked main.
// A channel exists only while the create that opened it lives in this process: nothing here
// reconnects, starts or wakes a sandbox.
import {
  ComputeAdapterId,
  ComputeReuseCost,
  ComputeTargetId,
  type ComputeAdapter,
  type ComputeProvider,
  type ComputeSandboxTarget,
  type ComputeWorkerRequest,
  ComputeWorkspaceId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { makeBoat } from "./boat/BoatDriver.ts";
import type { ComputeRoute, ComputeTransport, ComputeWorkerChannel } from "./ComputePorts.ts";
import { failure, fingerprint, operationId, sameTarget } from "./Core.ts";
import type { SandboxProvider } from "./SandboxProvider.ts";
import { makeSbx } from "./sbx/SbxDriver.ts";
import { workerBundle, type WorkerBundle } from "./worker/Bundle.ts";
import { encodeFrame } from "./worker/Frames.ts";
import { connectWorker } from "./worker/Host.ts";

const KEEP_ENDED_MS = 7 * 24 * 60 * 60 * 1000;

/** A sandbox this server created. The provider's own name for it is never proof of that. */
const Managed = Schema.Struct({
  adapterId: ComputeAdapterId,
  targetId: ComputeTargetId,
  generation: PositiveInt,
  resourceId: Schema.String,
  createdAt: Schema.NullOr(Schema.String),
  product: Schema.String,
  expiresAtMs: NonNegativeInt,
  cost: ComputeReuseCost,
});
type Managed = typeof Managed.Type;
const ManagedFile = Schema.fromJsonString(Schema.Array(Managed));
const readManaged = Schema.decodeEffect(ManagedFile);
const writeManaged = Schema.encodeEffect(ManagedFile);

interface Session {
  channel: ComputeWorkerChannel | null;
  readonly fiber: Fiber.Fiber<void>;
}

export interface DriverOptions {
  readonly sbx: string;
  readonly boat: string;
  readonly worker: WorkerBundle | null;
}

export class ComputeDrivers extends Context.Service<ComputeDrivers, ComputeTransport>()(
  "t3/compute/Drivers/ComputeDrivers",
) {}

export const make = Effect.fn("ComputeDrivers.make")(function* (options: DriverOptions) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const providers: Record<ComputeProvider, SandboxProvider> = {
    sbx: yield* makeSbx(options.sbx),
    boat: yield* makeBoat(options.boat),
  };
  const sessions = new Map<string, Session>();
  const filePath = path.join(stateDir, "compute-sandboxes.json");
  const saving = yield* Semaphore.make(1);

  const startedAt = yield* Clock.currentTimeMillis;
  const saved = (yield* fs.exists(filePath))
    ? yield* readManaged(yield* fs.readFileString(filePath))
    : [];
  const managed = new Map(
    saved
      .filter((row) => row.expiresAtMs > startedAt - KEEP_ENDED_MS)
      .map((row) => [row.targetId, row]),
  );
  const save = Effect.suspend(() => writeManaged([...managed.values()])).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    Effect.provideContext(files),
    saving.withPermits(1),
    Effect.mapError(() => failure("outcome_unknown", "storage")),
  );

  const providerOf = (sandbox: Managed) =>
    providers[sandbox.adapterId.startsWith("sbx:") ? "sbx" : "boat"];
  const find = (sandbox: Managed) =>
    providerOf(sandbox).list.pipe(
      Effect.map((rows) =>
        rows.find(
          (row) => row.resourceId === sandbox.resourceId && row.createdAt === sandbox.createdAt,
        ),
      ),
    );
  const close = Effect.fn("ComputeDrivers.close")(function* (sandbox: Managed) {
    const session = sessions.get(sandbox.targetId);
    if (session) yield* Fiber.interrupt(session.fiber);
  });

  // Local sandboxes have no lifetime of their own, and Boat's is only a second line of defence.
  const expire = Effect.fn("ComputeDrivers.expire")(function* (sandbox: Managed) {
    yield* Effect.sleep(Math.max(0, sandbox.expiresAtMs - (yield* Clock.currentTimeMillis)));
    yield* close(sandbox);
    yield* Effect.gen(function* () {
      const row = yield* find(sandbox);
      if (row && row.status !== "stopped") yield* providerOf(sandbox).stop(row.resourceId);
    }).pipe(Effect.retry({ times: 60, schedule: Schedule.spaced("1 minute") }), Effect.ignore);
  });
  for (const sandbox of managed.values()) yield* expire(sandbox).pipe(Effect.forkIn(scope));

  const shell = (sandbox: Managed, script: string) => {
    const { command, args } = providerOf(sandbox).shell(sandbox.resourceId, script);
    return spawner.spawn(ChildProcess.make(command, args, { forceKillAfter: "2 seconds" }));
  };

  const stage = Effect.fn("ComputeDrivers.stage")(function* (
    sandbox: Managed,
    bundle: WorkerBundle,
  ) {
    const folder = '"$HOME/t3-compute/worker/node_modules"';
    const archive = yield* spawner.spawn(
      ChildProcess.make("tar", bundle.archive, { env: { COPYFILE_DISABLE: "1" }, extendEnv: true }),
    );
    const unpack = yield* shell(sandbox, `mkdir -p ${folder} && tar -xf - -C ${folder}`);
    yield* Effect.all(
      [
        Stream.run(archive.stdout, unpack.stdin),
        Stream.runDrain(archive.stderr),
        Stream.runDrain(unpack.stdout),
        Stream.runDrain(unpack.stderr),
      ],
      { concurrency: "unbounded", discard: true },
    );
    if ((yield* archive.exitCode) !== 0 || (yield* unpack.exitCode) !== 0)
      return yield* failure("unavailable", "channel");
  }, Effect.scoped);

  /** Installs the worker in a sandbox that was just created, then holds its pipe open. */
  const serve = Effect.fn("ComputeDrivers.serve")(function* (
    sandbox: Managed,
    bundle: WorkerBundle,
  ) {
    const { targetId, generation } = sandbox;
    yield* find(sandbox).pipe(
      Effect.flatMap((row) =>
        row?.status === "running"
          ? Effect.void
          : Effect.fail(failure(row?.status === "starting" ? "busy" : "unavailable", "provider")),
      ),
      Effect.retry({
        while: (error) => error.code === "busy",
        times: 150,
        schedule: Schedule.spaced("2 seconds"),
      }),
    );
    yield* stage(sandbox, bundle);
    const child = yield* shell(
      sandbox,
      `exec node "$HOME/t3-compute/worker/node_modules/compute-worker.mjs" ${targetId} ${generation}`,
    );
    const outgoing = yield* Queue.bounded<Uint8Array>(16);
    yield* Stream.fromQueue(outgoing).pipe(
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.ensuring(Queue.shutdown(outgoing)),
      Effect.forkScoped,
    );
    yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
    const { channel, closed } = yield* connectWorker({
      incoming: child.stdout,
      target: { targetId, generation },
      send: Effect.fnUntraced(function* (frame) {
        if (!(yield* Queue.offer(outgoing, yield* encodeFrame(frame))))
          return yield* failure("unavailable", "channel");
      }),
    });
    const session = sessions.get(targetId);
    if (session) session.channel = channel;
    yield* closed;
  }, Effect.scoped);

  const open = Effect.fn("ComputeDrivers.open")(function* (sandbox: Managed, bundle: WorkerBundle) {
    const { targetId } = sandbox;
    const fiber = yield* serve(sandbox, bundle).pipe(
      Effect.catch((error) =>
        Effect.logWarning("A new sandbox's worker did not start", {
          targetId,
          code: error._tag === "ComputeFailure" ? error.code : error._tag,
        }).pipe(Effect.andThen(providerOf(sandbox).stop(sandbox.resourceId)), Effect.ignore),
      ),
      Effect.ensuring(Effect.sync(() => sessions.delete(targetId))),
      Effect.forkIn(scope, { startImmediately: false }),
    );
    sessions.set(targetId, { channel: null, fiber });
  });

  const sampleOf = Effect.fn("ComputeDrivers.sample")(function* (
    sandbox: Managed,
    channel: ComputeWorkerChannel,
  ) {
    // The guest's clock may differ from ours, and freshness is judged against ours.
    const sampledAtMs = yield* Clock.currentTimeMillis;
    const request: ComputeWorkerRequest = {
      version: 1,
      operationId: operationId(),
      target: { targetId: sandbox.targetId, generation: sandbox.generation },
      context: {
        threadId: ThreadId.make("compute-inventory"),
        bindingRevision: 0,
        policyRevision: 1,
        workspaceId: ComputeWorkspaceId.make("compute-inventory"),
        roots: ["/"],
      },
      command: { kind: "sample" },
    };
    const result = yield* channel.request(request).pipe(Effect.timeout("5 seconds"));
    return result.kind === "sample"
      ? { ...result.sample, sampledAtMs, receivedAtMs: sampledAtMs }
      : null;
  });

  const supported = Effect.fn("ComputeDrivers.supported")(function* (
    { adapter }: Pick<ComputeRoute, "adapter">,
    capability: "inventory" | "create",
  ) {
    const provider = providers[adapter.provider];
    const { inventory, create } = yield* provider.supports;
    if (!(capability === "inventory" ? inventory : create && options.worker))
      return yield* failure("unsupported_surface", "provider");
    return provider;
  });

  const own = (route: ComputeRoute, target: Parameters<ComputeTransport["stop"]>[1]) => {
    const sandbox = managed.get(target.targetId);
    return sandbox && sandbox.adapterId === route.adapter.adapterId && sameTarget(sandbox, target)
      ? Effect.succeed(sandbox)
      : Effect.fail(failure("denied", "generation"));
  };

  return ComputeDrivers.of({
    enrolled: Effect.fn("ComputeDrivers.enrolled")(function* (environmentId, provider) {
      const { label, supports } = providers[provider];
      const { inventory, create } = yield* supports;
      if (!inventory) return yield* failure("unsupported_surface", "provider");
      return {
        adapterId: ComputeAdapterId.make(`${provider}:${environmentId}`),
        environmentId,
        linkId: null,
        provider,
        revision: 1,
        name: label,
        enabled: true,
        capabilities: [
          "inventory",
          ...(create && options.worker ? (["channel", "create", "stop"] as const) : []),
        ],
      } satisfies ComputeAdapter;
    }),

    inventory: Effect.fn("ComputeDrivers.inventory")(function* (route) {
      const { adapterId, environmentId, provider } = route.adapter;
      const rows = yield* (yield* supported(route, "inventory")).list;
      if (new Set(rows.map((row) => row.resourceId)).size !== rows.length)
        return yield* failure("unavailable", "protocol");
      return yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* (row) {
          const { resourceId, name, status } = row;
          const targetId = ComputeTargetId.make(fingerprint([adapterId, resourceId]));
          const known = managed.get(targetId);
          const mine = known && known.createdAt === row.createdAt ? known : null;
          const channel = status === "running" ? sessions.get(targetId)?.channel : null;
          const sample =
            mine && channel
              ? yield* sampleOf(mine, channel).pipe(Effect.orElseSucceed(() => null))
              : null;
          return {
            kind: "sandbox",
            targetId,
            generation: mine ? mine.generation : (known?.generation ?? 0) + 1,
            adapterId,
            environmentId,
            provider,
            resourceId,
            product: mine?.product ?? row.product,
            name: name.trim().slice(0, 256) || resourceId,
            status,
            channelReady: sample !== null,
            managed: mine !== null,
            lastPingAtMs: sample?.sampledAtMs ?? null,
            expiresAtMs: mine?.expiresAtMs ?? null,
            sample,
            cost: mine?.cost ?? { kind: "unknown" },
          } satisfies ComputeSandboxTarget;
        }),
        { concurrency: 4 },
      );
    }),

    create: Effect.fn("ComputeDrivers.create")(function* (route, input) {
      const { adapterId, environmentId, provider: kind } = route.adapter;
      const provider = yield* supported(route, "create");
      if (!options.worker || input.adapterId !== adapterId)
        return yield* failure("denied", "provider");
      const now = yield* Clock.currentTimeMillis;
      const expiresAtMs = Math.min(input.validUntilMs, now + input.ttlSeconds * 1000);
      const ttlSeconds = Math.floor((expiresAtMs - now) / 1000);
      if (ttlSeconds < 1) return yield* failure("budget_exceeded", "expired");
      const cost = yield* provider.quote(input, expiresAtMs);
      const row = yield* provider.create(input, ttlSeconds);
      const targetId = ComputeTargetId.make(fingerprint([adapterId, row.resourceId]));
      const sandbox: Managed = {
        adapterId,
        targetId,
        generation: (managed.get(targetId)?.generation ?? 0) + 1,
        resourceId: row.resourceId,
        createdAt: row.createdAt,
        product: input.product,
        expiresAtMs,
        cost,
      };
      managed.set(targetId, sandbox);
      yield* save;
      yield* expire(sandbox).pipe(Effect.forkIn(scope));
      yield* open(sandbox, options.worker);
      return {
        kind: "sandbox",
        targetId,
        generation: sandbox.generation,
        adapterId,
        environmentId,
        provider: kind,
        resourceId: row.resourceId,
        product: input.product,
        name: row.name.trim().slice(0, 256) || row.resourceId,
        status: row.status,
        channelReady: false,
        managed: true,
        lastPingAtMs: null,
        expiresAtMs,
        sample: null,
        cost,
      } satisfies ComputeSandboxTarget;
    }, Effect.uninterruptible),

    stop: Effect.fn("ComputeDrivers.stop")(function* (route, target) {
      const provider = yield* supported(route, "create");
      const sandbox = yield* own(route, target);
      yield* close(sandbox);
      yield* provider.stop(sandbox.resourceId);
    }),

    channel: Effect.fn("ComputeDrivers.channel")(function* (route, target) {
      const sandbox = yield* own(route, target);
      const channel = sessions.get(sandbox.targetId)?.channel;
      if (!channel || sandbox.expiresAtMs <= (yield* Clock.currentTimeMillis))
        return yield* failure("unavailable", "channel");
      return channel;
    }),
  });
});

export const layer = Layer.effect(
  ComputeDrivers,
  Effect.gen(function* () {
    return yield* make({ sbx: "sbx", boat: "boat", worker: yield* workerBundle });
  }),
);
