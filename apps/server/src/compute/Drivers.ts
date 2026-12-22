// The sandbox providers installed on this host, for the local controller and for a linked main.
// A channel exists only while the create that opened it lives in this process: nothing here
// reconnects, starts or wakes a sandbox.
import {
  ComputeAdapterId,
  ComputeReuseCost,
  ComputeTargetId,
  type ComputeAdapter,
  type ComputeFailure,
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
import { BOOT_GUARD, INSTALL, launch } from "./worker/Bootstrap.ts";
import { workerBundle, type WorkerBundle } from "./worker/Bundle.ts";
import { connectWorker, frameStream } from "./worker/Host.ts";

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

/** A mark sent to a provider whose answer may be lost: a name for sbx, a label for Boat. */
const Claim = Schema.Struct({
  adapterId: ComputeAdapterId,
  name: Schema.String,
  expiresAtMs: NonNegativeInt,
});
type Claim = typeof Claim.Type;
const Saved = Schema.fromJsonString(
  Schema.Struct({ sandboxes: Schema.Array(Managed), claims: Schema.Array(Claim) }),
);
const readSaved = Schema.decodeEffect(Saved);
const writeSaved = Schema.encodeEffect(Saved);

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
  const empty: typeof Saved.Type = { sandboxes: [], claims: [] };
  const read = yield* fs.exists(filePath).pipe(
    Effect.flatMap((exists) =>
      exists ? fs.readFileString(filePath).pipe(Effect.flatMap(readSaved)) : Effect.succeed(empty),
    ),
    Effect.tapError(() =>
      Effect.logError(
        "T3 can't read its list of sandboxes, so it won't create or stop any, not even at their deadlines. Repair the file, or remove it once none of them runs, then restart.",
        { filePath },
      ),
    ),
    Effect.option,
  );
  const saved = Option.getOrElse(read, () => empty);
  // `unavailable` would read as a lost answer. This one says that nothing was done.
  const noStorage = failure("unsupported_surface", "storage");
  // The unread file may hold deadlines of running sandboxes, so nothing may replace it.
  const stored = Option.isSome(read) ? Effect.void : Effect.fail(noStorage);
  const kept = (row: { readonly expiresAtMs: number }) =>
    row.expiresAtMs > startedAt - KEEP_ENDED_MS;
  const managed = new Map(saved.sandboxes.filter(kept).map((row) => [row.targetId, row]));
  const claims = new Map(saved.claims.filter(kept).map((claim) => [claim.name, claim]));
  const save = Effect.suspend(() =>
    writeSaved({ sandboxes: [...managed.values()], claims: [...claims.values()] }),
  ).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    Effect.provideContext(files),
    saving.withPermits(1),
    Effect.mapError(() => failure("outcome_unknown", "storage")),
  );

  const providerOf = ({ adapterId }: Pick<Managed, "adapterId">) =>
    providers[adapterId.startsWith("sbx:") ? "sbx" : "boat"];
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
  const halt = Effect.fn("ComputeDrivers.halt")(function* (sandbox: Managed) {
    const row = yield* find(sandbox);
    if (row && row.status !== "stopped") yield* providerOf(sandbox).stop(row);
  });

  const haltClaimed = Effect.fn("ComputeDrivers.haltClaimed")(function* (claim: Claim) {
    if (claims.get(claim.name) !== claim) return;
    const row = (yield* providerOf(claim).list).find((row) => row.claim === claim.name);
    // The provider may still be working on a create whose client gave up.
    if (!row) return yield* failure("busy", "provider");
    if (row.status !== "stopped") yield* providerOf(claim).stop(row);
  });

  // Local sandboxes have no lifetime of their own, and Boat's is only a second line of defence.
  const atDeadline = Effect.fn("ComputeDrivers.atDeadline")(function* (
    { expiresAtMs }: { readonly expiresAtMs: number },
    stop: Effect.Effect<void, ComputeFailure>,
  ) {
    yield* Effect.sleep(Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis)));
    yield* stop.pipe(
      Effect.retry({ times: 60, schedule: Schedule.spaced("1 minute") }),
      Effect.ignore,
    );
  });
  const expire = (sandbox: Managed) =>
    atDeadline(sandbox, close(sandbox).pipe(Effect.andThen(halt(sandbox)))).pipe(
      Effect.forkIn(scope),
    );
  const expireClaim = (claim: Claim) =>
    atDeadline(claim, haltClaimed(claim)).pipe(Effect.forkIn(scope));
  yield* Effect.forEach(managed.values(), expire, { discard: true });
  yield* Effect.forEach(claims.values(), expireClaim, { discard: true });

  /**
   * Runs a root script in a running sandbox. The provider's exec would start one that stopped after
   * the listing, so the script waits until its boot proves to be older than that listing.
   */
  const enter = Effect.fn("ComputeDrivers.enter")(function* <E>(
    sandbox: Managed,
    script: string,
    input: Stream.Stream<Uint8Array, E>,
    bootId?: string,
  ) {
    const askedAt = yield* Clock.currentTimeNanos;
    const row = yield* find(sandbox);
    if (row?.status !== "running") return yield* failure("unavailable", "provider");
    const { command, args } = providerOf(sandbox).shell(row, BOOT_GUARD + script);
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, { forceKillAfter: "2 seconds" }),
    );
    const booted = yield* Deferred.make<{ id: string; uptime: number }, ComputeFailure>();
    const released = yield* Deferred.make<Uint8Array>();
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const [, id, uptime] = /^t3-boot ([0-9a-f-]{36}) (\d+\.\d+)$/.exec(line) ?? [];
        return id ? Deferred.succeed(booted, { id, uptime: Number(uptime) }) : Effect.void;
      }),
      Effect.ignore,
      Effect.andThen(Deferred.fail(booted, failure("unavailable", "channel"))),
      Effect.forkScoped,
    );
    yield* Stream.fromEffect(Deferred.await(released)).pipe(
      Stream.concat(input),
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );
    const boot = yield* Deferred.await(booted).pipe(Effect.timeout("1 minute"));
    const sinceAsked = Number((yield* Clock.currentTimeNanos) - askedAt) / 1e9;
    if (boot.uptime <= sinceAsked || (bootId && boot.id !== bootId))
      return yield* failure("unavailable", "generation");
    yield* Deferred.succeed(released, new TextEncoder().encode("go\n"));
    return { child, bootId: boot.id };
  });

  const install = Effect.fn("ComputeDrivers.install")(function* (
    sandbox: Managed,
    bundle: WorkerBundle,
  ) {
    const { child, bootId } = yield* enter(sandbox, INSTALL, Stream.succeed(bundle));
    yield* Stream.runDrain(child.stdout);
    if ((yield* child.exitCode) !== 0) return yield* failure("unavailable", "channel");
    return bootId;
  }, Effect.scoped);

  /** Installs the worker in a sandbox that was just created, then holds its pipe open. */
  const serve = Effect.fn("ComputeDrivers.serve")(function* (
    sandbox: Managed,
    bundle: WorkerBundle,
  ) {
    const { targetId, generation } = sandbox;
    const target = { targetId, generation };
    yield* find(sandbox).pipe(
      Effect.flatMap((row) =>
        row?.status === "starting" ? Effect.fail(failure("busy", "provider")) : Effect.void,
      ),
      Effect.retry({
        while: (error) => error.code === "busy",
        times: 150,
        schedule: Schedule.spaced("2 seconds"),
      }),
    );
    const bootId = yield* install(sandbox, bundle);
    const { bytes, send } = yield* frameStream;
    const { child } = yield* enter(sandbox, launch(target), bytes, bootId);
    const { channel, closed } = yield* connectWorker({ incoming: child.stdout, target, send });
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
        }).pipe(
          Effect.andThen(halt(sandbox)),
          Effect.retry({ times: 5, schedule: Schedule.spaced("10 seconds") }),
          Effect.ignore,
        ),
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
      yield* stored;
      const provider = yield* supported(route, "create");
      if (!options.worker || input.adapterId !== adapterId)
        return yield* failure("unsupported_surface", "provider");
      const now = yield* Clock.currentTimeMillis;
      const expiresAtMs = Math.min(input.validUntilMs, now + input.ttlSeconds * 1000);
      const ttlSeconds = Math.floor((expiresAtMs - now) / 1000);
      if (ttlSeconds < 1) return yield* failure("budget_exceeded", "expired");
      const cost = yield* provider.quote(input, expiresAtMs);
      let sent = false;
      const row = yield* provider
        .create(input, ttlSeconds, (name) =>
          Effect.gen(function* () {
            // An earlier create with this mark may still be under way at the provider.
            if (claims.has(name)) return yield* failure("request_conflict", "idempotency");
            const claim: Claim = { adapterId, name, expiresAtMs };
            claims.set(name, claim);
            yield* save.pipe(
              Effect.tapError(() => Effect.sync(() => claims.delete(name))),
              Effect.mapError(() => noStorage),
            );
            yield* expireClaim(claim);
            sent = true;
          }),
        )
        .pipe(
          // Alone, `unavailable` reads as a lost answer and would keep the money reserved.
          Effect.mapError((error) =>
            !sent && error.code === "unavailable" ? failure("unavailable", "quota") : error,
          ),
        );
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
      if (row.claim) claims.delete(row.claim);
      yield* expire(sandbox);
      yield* save;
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
      yield* stored;
      yield* supported(route, "create");
      const sandbox = yield* own(route, target);
      yield* close(sandbox);
      yield* halt(sandbox);
    }),

    channel: Effect.fn("ComputeDrivers.channel")(function* (route, target) {
      yield* stored;
      const sandbox = yield* own(route, target);
      const channel = sessions.get(sandbox.targetId)?.channel;
      if (!channel || sandbox.expiresAtMs <= (yield* Clock.currentTimeMillis))
        return yield* failure("unavailable", "channel");
      return channel;
    }),
  });
});

// The server can't start without this layer, so nothing in it may fail.
export const layer = Layer.effect(
  ComputeDrivers,
  Effect.gen(function* () {
    return yield* make({ sbx: "sbx", boat: "boat", worker: yield* workerBundle });
  }),
) satisfies Layer.Layer<ComputeDrivers, never, unknown>;
