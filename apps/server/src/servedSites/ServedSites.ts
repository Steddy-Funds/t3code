import {
  isServedSiteTearingDown,
  type ServedSite,
  ServedSiteError,
  ServedSiteId,
  type ServedSiteDismissInput,
  type ServedSiteProcess,
  type ServedSiteRemovedReason,
  type ServedSitesSnapshot,
  type ServedSiteStopInput,
  type ServedSiteVisibility,
  type ThreadId,
} from "@t3tools/contracts";
import { buildTailscaleHttpsBaseUrl } from "@t3tools/tailscale";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServedSitesRepository from "../persistence/ServedSites.ts";
import { tableLiveness } from "../resourceTelemetry/ProcessOwnership.ts";
import * as Settings from "../serverSettings.ts";
import {
  chooseServePort,
  dedupeSiteName,
  interpretExpose,
  isActive,
  servesPort,
  slugSiteName,
} from "./rules.ts";
import * as Host from "./ServedSitesHost.ts";

const WATCH_INTERVAL = Duration.seconds(2);
const REMOVED_TTL_MS = 60 * 60 * 1000;
const EXPOSE_TIMEOUT = Duration.seconds(120);
const UNEXPOSE_TIMEOUT = Duration.seconds(60);
const STOP_COMMAND_TIMEOUT = Duration.seconds(60);
const STOP_EXIT_WAIT_MS = 15_000;
const SHUTDOWN_TIMEOUT = Duration.seconds(5);
const STOP_EXIT_POLL = Duration.millis(500);

export const PUBLIC_NOT_CONFIGURED =
  "public URLs are not configured on this server (servedSites.publicExposeCommand)";
const withoutAwaitingExit = ({ awaitingExit: _awaitingExit, ...site }: ServedSite) => site;

export const ROUTE_TAKEN = (servePort: number) =>
  `Tailscale port ${servePort} now serves something else, so this site was taken down.`;

export const RESTARTED_DURING_TEARDOWN = "The T3 server restarted while taking the site down.";
export const STOP_INTERRUPTED = "Stop was interrupted by a server restart.";
export const STOPPED_WHILE_PUBLISHING = "The site was stopped while publishing.";

export const STOP_COMMAND_LEFT_PIDS = "Stop command ran, but the server is still running.";

/** A server in a sandbox. This machine sees none of its processes, so it says itself when it ends. */
export interface SandboxServer {
  /** Its port on this machine's loopback, while the scope is open. */
  readonly listen: Effect.Effect<number, ServedSiteError, Scope.Scope>;
  readonly ended: Effect.Effect<void>;
  readonly stop: Effect.Effect<void, ServedSiteError>;
}

export interface PublishInput {
  readonly threadId: ThreadId;
  readonly projectCwd: string;
  readonly port: number;
  readonly pids?: ReadonlyArray<number> | undefined;
  readonly name?: string | undefined;
  readonly visibility: ServedSiteVisibility;
  readonly stopCommand?: string | undefined;
  /** Where `port` is. Without it, this machine. */
  readonly server?: SandboxServer | undefined;
}

export class ServedSites extends Context.Service<
  ServedSites,
  {
    /** Publishes a listening local port on the tailnet, and publicly through the hook. */
    readonly publish: (input: PublishInput) => Effect.Effect<ServedSite, ServedSiteError>;
    readonly list: Effect.Effect<ReadonlyArray<ServedSite>>;
    /** The current list, then the list after every change. */
    readonly changes: Stream.Stream<ServedSitesSnapshot>;
    readonly stop: (input: ServedSiteStopInput) => Effect.Effect<ServedSite, ServedSiteError>;
    readonly dismiss: (input: ServedSiteDismissInput) => Effect.Effect<void, ServedSiteError>;
  }
>()("t3/servedSites/ServedSites") {}

const invalid = (detail: string) => new ServedSiteError({ reason: "invalid", detail });
const notFound = (siteId: string) =>
  new ServedSiteError({ reason: "not-found", detail: `No site ${siteId}.` });

const make = Effect.gen(function* () {
  const repository = yield* ServedSitesRepository.ServedSitesRepository;
  const tailscale = yield* Host.SiteTailscale;
  const hook = yield* Host.SiteHookRunner;
  const processes = yield* Host.SiteProcesses;
  const settings = yield* Settings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const scope = yield* Effect.scope;

  const sites = yield* SubscriptionRef.make<ReadonlyArray<ServedSite>>([]);
  // Reconcile replaces the in-memory list with the stored rows; changes wait so none is lost.
  const reconciled = yield* Deferred.make<void>();
  const lock = yield* Semaphore.make(1);
  /** How a site in `stopping` is removed once its processes exit. */
  const stopKinds = new Map<ServedSiteId, ServedSiteRemovedReason>();
  const tearingDown = new Set<ServedSiteId>();
  /** What `lastError` becomes once a retried teardown removes the site. Lost on restart. */
  const pendingErrors = new Map<ServedSiteId, string | null>();
  /** The active sites whose server is in a sandbox. Such a server ends with this process. */
  const sandboxed = new Map<
    ServedSiteId,
    { readonly server: SandboxServer; readonly scope: Scope.Closeable }
  >();
  // A newer stop for a site (Force stop) interrupts the one still running.
  const stopRuns = yield* FiberMap.make<ServedSiteId>();
  const exposing = yield* FiberMap.make<ServedSiteId, Host.HookRun>();

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const find = (siteId: ServedSiteId) =>
    SubscriptionRef.get(sites).pipe(Effect.map((list) => list.find((site) => site.id === siteId)));

  // Memory is authoritative while the server runs; a failed write only loses the record on restart.
  const saveUnlocked = (site: ServedSite) =>
    repository.upsert(site).pipe(
      Effect.catch((error) => Effect.logWarning("served site was not saved", error)),
      Effect.andThen(
        SubscriptionRef.update(sites, (list) =>
          list.some((each) => each.id === site.id)
            ? list.map((each) => (each.id === site.id ? site : each))
            : [...list, site],
        ),
      ),
      Effect.as(site),
    );

  const update = (siteId: ServedSiteId, change: (site: ServedSite) => ServedSite) =>
    lock.withPermits(1)(
      find(siteId).pipe(
        Effect.flatMap((site) =>
          site === undefined ? Effect.undefined : saveUnlocked(change(site)),
        ),
      ),
    );

  /** Not awaited: the fiber that calls it may be the one watching the server, in that scope. */
  const letGo = (siteId: ServedSiteId) =>
    Effect.suspend(() => {
      const held = sandboxed.get(siteId);
      sandboxed.delete(siteId);
      return held ? Effect.forkIn(Scope.close(held.scope, Exit.void), scope) : Effect.void;
    });

  const removeRecord = (siteId: ServedSiteId) =>
    repository.remove(siteId).pipe(
      Effect.catch((error) => Effect.logWarning("served site was not deleted", error)),
      Effect.andThen(
        SubscriptionRef.update(sites, (list) => list.filter((site) => site.id !== siteId)),
      ),
    );

  const hookPrefix = settings.getSettings.pipe(
    Effect.map((current) => current.servedSites.publicExposeCommand),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );

  // Site and environment ids keep two T3 servers sharing one hook apart.
  const hookEnv = (site: ServedSite) => ({
    T3_SITE_ID: site.id,
    T3_SITE_THREAD_ID: site.threadId,
    T3_SITE_PROJECT_CWD: site.projectCwd,
    T3_ENVIRONMENT_ID: environmentId,
  });

  const unexpose = Effect.fn("ServedSites.unexpose")(function* (site: ServedSite) {
    const prefix = yield* hookPrefix;
    if (prefix.length === 0) return;
    const run = yield* hook.run({
      argv: [...prefix, "unexpose", site.name],
      env: hookEnv(site),
      cwd: config.baseDir,
      timeout: UNEXPOSE_TIMEOUT,
    });
    if (run._tag === "exited" && run.code === 0) return;
    yield* Effect.logWarning("served site unexpose failed", { site: site.name, run });
    return yield* new ServedSiteError({
      reason: "failed",
      detail:
        run._tag === "exited"
          ? `The public URL hook's unexpose exited ${run.code}${run.stderr.trim() === "" ? "" : `: ${run.stderr.trim().slice(0, 500)}`}`
          : run._tag === "timed-out"
            ? "The public URL hook's unexpose timed out."
            : `Could not run the public URL hook: ${run.detail}`,
    });
  });

  /**
   * Takes the routes down and marks the record; each site tears down once at a time. Only a route
   * that still proxies to the site is removed. When a step fails the record stays active with its
   * `removedReason` set, and the watcher retries.
   */
  const teardown = Effect.fn("ServedSites.teardown")(function* (
    site: ServedSite,
    reason: ServedSiteRemovedReason,
    options: { readonly lastError?: string; readonly exposed?: boolean } = {},
  ) {
    if (tearingDown.has(site.id)) return;
    tearingDown.add(site.id);
    yield* Effect.gen(function* () {
      const current = (yield* find(site.id)) ?? site;
      const finalError =
        options.lastError ??
        (isServedSiteTearingDown(current)
          ? (pendingErrors.get(site.id) ?? null)
          : current.lastError);
      const cleaned = yield* Effect.gen(function* () {
        if (current.servePort !== null) {
          const routes = yield* tailscale.routes;
          if (routes.proxies(current.servePort, current.localPort)) {
            yield* tailscale.unserve(current.servePort);
          }
        }
        if (options.exposed ?? current.visibility === "public") yield* unexpose(current);
      }).pipe(Effect.result);
      if (cleaned._tag === "Failure") {
        pendingErrors.set(site.id, finalError);
        yield* update(site.id, (latest) => ({
          ...latest,
          removedReason: reason,
          lastError: `Could not take the site down, retrying.\n${cleaned.failure.detail}`,
        }));
        return;
      }
      pendingErrors.delete(site.id);
      const removedAt = yield* nowIso;
      yield* update(site.id, (latest) => ({
        ...withoutAwaitingExit(latest),
        status: reason === "publish-failed" ? "failed" : "removed",
        removedReason: reason,
        removedAt,
        lastError: finalError,
      }));
      yield* letGo(site.id);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          tearingDown.delete(site.id);
          stopKinds.delete(site.id);
        }),
      ),
    );
  });

  const retryTeardowns = Effect.fn("ServedSites.retryTeardowns")(function* () {
    const pending = (yield* SubscriptionRef.get(sites)).flatMap((site) =>
      isServedSiteTearingDown(site) && site.removedReason !== null
        ? [{ site, reason: site.removedReason }]
        : [],
    );
    yield* Effect.forEach(pending, ({ site, reason }) => teardown(site, reason), {
      discard: true,
    });
  });

  const removedReasonFor = (site: ServedSite): ServedSiteRemovedReason =>
    site.status === "stopping" ? (stopKinds.get(site.id) ?? "stopped") : "pids-exited";

  /** The watcher path: removes every live or stopping site whose pinned processes all exited. */
  const removeExited = Effect.fn("ServedSites.removeExited")(function* () {
    const watched = (yield* SubscriptionRef.get(sites)).filter(
      (site) =>
        (site.status === "live" || site.status === "stopping") &&
        !isServedSiteTearingDown(site) &&
        !sandboxed.has(site.id),
    );
    if (watched.length === 0) return;
    // An unreadable table never reads as every process having exited.
    const table = yield* processes.table.pipe(Effect.option);
    if (Option.isNone(table)) return;
    const isAlive = tableLiveness(table.value);
    const exited = watched.filter(
      (site) => !site.pids.some((pinned) => isAlive(pinned.pid, pinned.startTimeMs)),
    );
    yield* Effect.forEach(exited, (site) => teardown(site, removedReasonFor(site)), {
      discard: true,
    });
  });

  const expireRemoved = Effect.fn("ServedSites.expireRemoved")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const expired = (yield* SubscriptionRef.get(sites)).filter(
      (site) =>
        !isActive(site) &&
        site.removedAt !== null &&
        now - Date.parse(site.removedAt) > REMOVED_TTL_MS,
    );
    yield* Effect.forEach(expired, (site) => removeRecord(site.id), { discard: true });
  });

  // Publish and stop outlive the request that started them, so a dropped client or a cancelled
  // tool call never leaves a site half-published or stuck stopping.
  const detached = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.forkIn(effect, scope).pipe(Effect.flatMap(Fiber.join));

  /** The processes that must live for the site to stay up. */
  const pinProcesses = Effect.fn("ServedSites.pinProcesses")(function* (input: PublishInput) {
    if (!(yield* processes.isListening(input.port))) {
      return yield* invalid(
        `Nothing is listening on 127.0.0.1:${input.port}. Start the server first, bound to localhost or all interfaces.`,
      );
    }
    const owner =
      input.pids === undefined || input.pids.length === 0
        ? yield* processes.portOwner(input.port)
        : null;
    const pids = owner === null ? (input.pids ?? []) : [owner.pid];
    if (pids.length === 0) {
      return yield* invalid(
        `Could not tell which process listens on port ${input.port}. Pass its \`pids\`.`,
      );
    }
    const table = yield* processes.table;
    const startTimes = new Map(table.map((entry) => [entry.pid, entry.startTimeMs]));
    const pinned: Array<ServedSiteProcess> = [];
    for (const pid of new Set(pids)) {
      const startTimeMs = startTimes.get(pid);
      if (startTimeMs === undefined) return yield* invalid(`Process ${pid} is not running.`);
      pinned.push({ pid, startTimeMs });
    }
    // Stop signals these pids, so a pid the agent passed must belong to the port's server.
    if (owner === null) {
      const listeners = yield* processes.listenerPids(input.port);
      if (listeners === null) {
        return yield* invalid(
          `Could not tell which process listens on port ${input.port}, so its pids cannot be checked.`,
        );
      }
      const stray = pinned.find((each) => !servesPort(table, each.pid, listeners));
      if (stray !== undefined) {
        // An npm-style wrapper is refused too (Stop must not reach its shell), so name the listener.
        return yield* invalid(
          listeners.length === 0
            ? `pid ${stray.pid} is not serving port ${input.port}.`
            : `pid ${stray.pid} is not serving port ${input.port}; ${listeners.length === 1 ? "the listener is pid" : "the listeners are pids"} ${listeners.join(", ")}.`,
        );
      }
    }
    return { pinned, processName: owner?.processName };
  });

  const publishNow = Effect.fn("ServedSites.publish")(function* (input: PublishInput) {
    const prefix = yield* hookPrefix;
    const { server } = input;
    const { pinned, processName } = server
      ? { pinned: [], processName: undefined }
      : yield* pinProcesses(input);
    const id = ServedSiteId.make(`site_${yield* random.uuidV4()}`);
    const createdAt = yield* nowIso;
    const siteName = (active: ReadonlyArray<ServedSite>) =>
      dedupeSiteName(
        slugSiteName(input.name ?? processName ?? `site-${input.port}`),
        new Set(active.map((each) => each.name)),
      );
    const draft = {
      id,
      threadId: input.threadId,
      projectCwd: input.projectCwd,
      localPort: input.port,
      pids: pinned,
      visibility: input.visibility,
      publicUrl: null,
      stopCommand: input.stopCommand ?? null,
      createdAt,
    };

    // Recorded so the thread shows the request and why public URLs are off.
    if (input.visibility === "public" && prefix.length === 0) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          return yield* saveUnlocked({
            ...draft,
            name: siteName((yield* SubscriptionRef.get(sites)).filter(isActive)),
            tailnetUrl: null,
            servePort: null,
            status: "failed",
            removedReason: "publish-failed",
            lastError: PUBLIC_NOT_CONFIGURED,
            removedAt: createdAt,
          });
        }),
      );
      return yield* invalid(PUBLIC_NOT_CONFIGURED);
    }

    const magicDnsName = yield* tailscale.magicDnsName;
    const routePorts = (yield* tailscale.routes).ports;

    const site = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const active = (yield* SubscriptionRef.get(sites)).filter(isActive);
        const servePort = chooseServePort(
          input.port,
          new Set([...routePorts, ...active.flatMap((each) => each.servePort ?? [])]),
        );
        if (servePort === null) return yield* invalid("No free Tailscale Serve port is left.");
        let localPort = input.port;
        if (server) {
          const held = yield* Scope.fork(scope);
          localPort = yield* server.listen.pipe(
            Scope.provide(held),
            Effect.onError(() => Scope.close(held, Exit.void)),
          );
          sandboxed.set(id, { server, scope: held });
        }
        return yield* saveUnlocked({
          ...draft,
          localPort,
          name: siteName(active),
          tailnetUrl: buildTailscaleHttpsBaseUrl({ magicDnsName, servePort }).replace(/\/$/, ""),
          servePort,
          status: "publishing",
          removedReason: null,
          lastError: null,
          removedAt: null,
        });
      }),
    );

    const servePort = site.servePort!;
    const served = yield* tailscale
      .serve({ servePort, localPort: site.localPort })
      .pipe(Effect.result);
    if (served._tag === "Failure") {
      yield* teardown(site, "publish-failed", {
        lastError: served.failure.detail,
        exposed: false,
      });
      return yield* served.failure;
    }

    const stopped = Effect.fnUntraced(function* () {
      yield* stopWithServer(site);
      return yield* new ServedSiteError({ reason: "failed", detail: STOPPED_WHILE_PUBLISHING });
    });

    let publicUrl: string | null = null;
    if (site.visibility === "public") {
      const exposeRun = yield* FiberMap.run(
        exposing,
        site.id,
        hook.run({
          argv: [...prefix, "expose", site.name, `http://127.0.0.1:${site.localPort}`],
          env: hookEnv(site),
          cwd: config.baseDir,
          timeout: EXPOSE_TIMEOUT,
        }),
      );
      // Stop interrupts the run in `exposing`; one that came before the run was there shows here.
      if ((yield* find(site.id))?.status === "stopping") yield* Fiber.interrupt(exposeRun);
      const exposed = yield* Fiber.await(exposeRun);
      if (Exit.isFailure(exposed)) return yield* stopped();
      const outcome = interpretExpose(exposed.value);
      if (outcome._tag !== "exposed") {
        yield* teardown(site, "publish-failed", { lastError: outcome.error, exposed: true });
        return yield* new ServedSiteError({ reason: "failed", detail: outcome.error });
      }
      publicUrl = outcome.url;
    }

    const live = yield* update(site.id, (current) =>
      current.status === "publishing" ? { ...current, status: "live", publicUrl } : current,
    );
    if (live?.status === "stopping") return yield* stopped();
    const held = sandboxed.get(site.id);
    if (held) yield* Effect.forkIn(removeEnded(site, held.server), held.scope);
    return live ?? site;
  });

  const backToLive = (siteId: ServedSiteId, lastError: string) =>
    Effect.sync(() => stopKinds.delete(siteId)).pipe(
      Effect.andThen(
        update(siteId, (current) =>
          current.status === "stopping"
            ? { ...withoutAwaitingExit(current), status: "live", lastError }
            : current,
        ),
      ),
    );

  const alivePids = (site: ServedSite) =>
    processes.table.pipe(
      Effect.map((table) => {
        const isAlive = tableLiveness(table);
        return site.pids.filter((pinned) => isAlive(pinned.pid, pinned.startTimeMs));
      }),
    );

  /** Takes the site down whatever its server answers; a refused signal stays on the record. */
  const stopWithServer = Effect.fn("ServedSites.stopWithServer")(function* (site: ServedSite) {
    const stop =
      sandboxed.get(site.id)?.server.stop ??
      alivePids(site).pipe(Effect.flatMap((alive) => processes.stopProcessTrees(alive)));
    const signalError = yield* stop.pipe(
      Effect.match({ onFailure: (error) => error.detail, onSuccess: () => undefined }),
    );
    yield* teardown(site, "stopped", signalError === undefined ? {} : { lastError: signalError });
  });

  const removeEnded = Effect.fn("ServedSites.removeEnded")(function* (
    site: ServedSite,
    server: SandboxServer,
  ) {
    yield* server.ended;
    const current = yield* find(site.id);
    if (current && isActive(current)) yield* teardown(current, removedReasonFor(current));
  });

  const signalStop = Effect.fn("ServedSites.signalStop")(function* (site: ServedSite) {
    if (sandboxed.has(site.id)) return yield* stopWithServer(site);
    const alive = yield* alivePids(site);
    yield* processes.stopProcessTrees(alive);
    yield* removeExited();
    if ((yield* alivePids(site)).length > 0) {
      yield* backToLive(site.id, "The server is still running after the stop signal.");
    }
  });

  const commandStop = Effect.fn("ServedSites.commandStop")(function* (
    site: ServedSite,
    command: string,
  ) {
    const result = yield* processes.runStopCommand({
      command,
      cwd: site.projectCwd,
      timeout: STOP_COMMAND_TIMEOUT,
    });
    yield* update(site.id, (current) =>
      current.status === "stopping" ? { ...current, awaitingExit: true } : current,
    );
    const deadline = (yield* Clock.currentTimeMillis) + STOP_EXIT_WAIT_MS;
    while ((yield* alivePids(site)).length > 0) {
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        return yield* backToLive(
          site.id,
          result.timedOut
            ? "Stop command timed out, and the server is still running."
            : STOP_COMMAND_LEFT_PIDS,
        );
      }
      yield* Effect.sleep(STOP_EXIT_POLL);
    }
    yield* removeExited();
  });

  /** Marks the site stopping and returns; the subscription carries how the stop ends. */
  const stopNow = Effect.fn("ServedSites.stop")(function* (input: ServedSiteStopInput) {
    const { site, wasPublishing } = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* find(input.siteId);
        if (current === undefined) return yield* notFound(input.siteId);
        if (isServedSiteTearingDown(current)) {
          return yield* invalid(`Site ${current.name} is already being taken down.`);
        }
        const stoppable =
          current.status === "live" ||
          current.status === "publishing" ||
          (current.status === "stopping" && input.force === true);
        if (!stoppable) return yield* invalid(`Site ${current.name} is ${current.status}.`);
        const kind =
          input.force === true || current.stopCommand === null || current.status === "publishing"
            ? "stopped"
            : "stop-command";
        stopKinds.set(current.id, kind);
        return {
          site: yield* saveUnlocked({ ...current, status: "stopping", lastError: null }),
          wasPublishing: current.status === "publishing",
        };
      }),
    );
    // The publish run tears the site down once its hook is interrupted (SIGTERM, then SIGKILL).
    if (wasPublishing) {
      yield* Effect.forkIn(FiberMap.remove(exposing, site.id), scope);
      return site;
    }
    const command = input.force === true ? null : site.stopCommand;
    yield* FiberMap.run(
      stopRuns,
      site.id,
      (command === null ? signalStop(site) : commandStop(site, command)).pipe(
        Effect.catch((error) => backToLive(site.id, error.detail)),
      ),
    );
    return site;
  });

  const dismiss: ServedSites["Service"]["dismiss"] = Effect.fn("ServedSites.dismiss")(
    function* (input) {
      yield* Deferred.await(reconciled);
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const site = yield* find(input.siteId);
          if (site === undefined) return yield* notFound(input.siteId);
          // A teardown that keeps failing can be given up on; its routes may stay up.
          if (isActive(site) && !isServedSiteTearingDown(site)) {
            return yield* invalid("Stop the site before dismissing it.");
          }
          pendingErrors.delete(site.id);
          yield* letGo(site.id);
          yield* removeRecord(site.id);
        }),
      );
    },
  );

  /** On start: drop records whose processes exited while the server was down, re-serve the rest. */
  const reconcile = Effect.fn("ServedSites.reconcile")(function* () {
    const stored = yield* repository.list.pipe(
      Effect.catch((error) =>
        Effect.logWarning("served sites could not be read", error).pipe(Effect.as([])),
      ),
    );
    yield* SubscriptionRef.set(sites, stored);
    const table = yield* processes.table.pipe(Effect.option);
    const isAlive = Option.map(table, tableLiveness);
    const routes = yield* tailscale.routes.pipe(Effect.option);
    const routeTaken = (site: ServedSite) =>
      site.servePort !== null &&
      Option.isSome(routes) &&
      routes.value.ports.has(site.servePort) &&
      !routes.value.proxies(site.servePort, site.localPort);
    yield* Effect.forEach(
      stored.filter(isActive),
      Effect.fnUntraced(function* (site) {
        if (site.removedReason !== null) {
          // The error it was to end with was in memory; a failed site still says why.
          return yield* teardown(
            site,
            site.removedReason,
            site.removedReason === "publish-failed" ? { lastError: RESTARTED_DURING_TEARDOWN } : {},
          );
        }
        if (site.status === "publishing") {
          return yield* teardown(site, "publish-failed", {
            lastError: "The T3 server restarted while publishing.",
          });
        }
        // One without processes was in a sandbox, whose servers ended with the last T3 server.
        const exited =
          site.pids.length === 0 ||
          Option.match(isAlive, {
            onNone: () => false,
            onSome: (alive) => !site.pids.some((pinned) => alive(pinned.pid, pinned.startTimeMs)),
          });
        if (exited) return yield* teardown(site, removedReasonFor(site));
        // Re-serving would take over a route someone added while this server was down.
        if (routeTaken(site)) {
          return yield* teardown(site, "publish-failed", {
            lastError: ROUTE_TAKEN(site.servePort!),
          });
        }
        // A stop the restart interrupted ends with the site still up.
        if (site.status === "stopping") {
          yield* update(site.id, (current) => ({
            ...current,
            status: "live",
            lastError: STOP_INTERRUPTED,
          }));
        }
        if (site.servePort === null) return;
        yield* tailscale
          .serve({ servePort: site.servePort, localPort: site.localPort })
          .pipe(
            Effect.catch((error) =>
              update(site.id, (current) => ({ ...current, lastError: error.detail })),
            ),
          );
      }),
      { discard: true },
    );
  });

  yield* reconcile().pipe(
    Effect.ensuring(Deferred.succeed(reconciled, undefined)),
    Effect.andThen(
      Effect.all([retryTeardowns(), removeExited(), expireRemoved()]).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("served sites check failed", Cause.pretty(cause)),
        ),
        Effect.repeat(Schedule.spaced(WATCH_INTERVAL)),
      ),
    ),
    Effect.forkScoped,
  );

  // Their routes lead to ports of this process, which another program can get once it has ended.
  yield* Effect.addFinalizer(() =>
    SubscriptionRef.get(sites).pipe(
      Effect.flatMap((list) =>
        Effect.forEach(
          list.filter((site) => sandboxed.has(site.id)),
          (site) => teardown(site, removedReasonFor(site)),
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.interruptible,
      Effect.timeoutOption(SHUTDOWN_TIMEOUT),
    ),
  );

  return ServedSites.of({
    publish: Effect.fn("ServedSites.publishDetached")((input) =>
      Deferred.await(reconciled).pipe(Effect.andThen(detached(publishNow(input)))),
    ),
    list: SubscriptionRef.get(sites),
    changes: SubscriptionRef.changes(sites).pipe(Stream.map((list) => ({ sites: list }))),
    stop: Effect.fn("ServedSites.stopDetached")((input) =>
      Deferred.await(reconciled).pipe(Effect.andThen(detached(stopNow(input)))),
    ),
    dismiss,
  });
});

export const layerWith = Layer.effect(ServedSites, make);

export const layer = layerWith.pipe(
  Layer.provide(ServedSitesRepository.layer),
  Layer.provide(Layer.mergeAll(Host.layerTailscale, Host.layerHookRunner, Host.layerProcesses)),
);
