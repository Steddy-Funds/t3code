import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  type ProviderOutage,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  dismissOutages,
  type OutageDismissals,
  outageNotices,
  outagePlace,
  settleOutageDismissals,
} from "../providerOutages.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "./presentation.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { createServerEnvironmentAtoms, EnvironmentServers } from "./server.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

const FIRST = EnvironmentId.make("first");
const SECOND = EnvironmentId.make("second");
function entry(
  environmentId: EnvironmentId,
  label = environmentId as string,
): ConnectionCatalogEntry {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
}
function config(cwd = "/workspace"): ServerConfig {
  return {
    cwd,
    environment: { capabilities: {}, platform: { machine: "desktop" } },
  } as ServerConfig;
}
function harness() {
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [FIRST, entry(FIRST)],
      [SECOND, entry(SECOND)],
    ]),
  });
  const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(config()));
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const full = createEnvironmentPresentationAtoms({
    catalogValueAtom: catalog,
    stateAtom: () => state,
    serverConfigValueAtom: configs,
    connectedProvidersAtom: () => Atom.make(null),
  });
  const summaries = createEnvironmentSummaryAtoms({
    catalogValueAtom: catalog,
    presentationAtom: full.presentationAtom,
  });
  return { catalog, configs, state, full, ...summaries, registry: AtomRegistry.make() };
}

describe("environment summary subscriptions", () => {
  it("tracks loaded configs across environments, config loss and removal", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      h.registry.set(h.configs(FIRST), null);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.configs(FIRST), config());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), config());
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([{ environmentId: FIRST, label: "first" }]);
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [SECOND, entry(SECOND)],
          [FIRST, entry(FIRST)],
        ]),
      });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([]);
      expect(h.registry.get(h.environmentsAtom)).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("presentations with providers", () => {
  it("leaves out disabled connections until they are re-enabled", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const withSecond = (enabled: boolean): EnvironmentCatalogState => ({
      isReady: true,
      entries: new Map([
        [FIRST, entry(FIRST)],
        [SECOND, { ...entry(SECOND), enabled }],
      ]),
    });
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.configs(SECOND), config("/second"));
      h.registry.set(h.catalog, withSecond(false));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
      expect(h.registry.get(h.full.presentationsAtom).has(SECOND)).toBe(true);
      h.registry.set(h.catalog, withSecond(true));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(atom).get(SECOND)?.serverConfig?.cwd).toBe("/second");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("orders pinned environments first and re-emits when pin state changes", () => {
    const h = harness();
    const stopPresentations = h.registry.subscribe(h.full.presentationsAtom, () => {});
    const stopSummaries = h.registry.subscribe(h.environmentsAtom, () => {});
    try {
      expect([...h.registry.get(h.full.presentationsAtom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST, SECOND]);
      expect(
        h.registry.get(h.environmentsAtom).map((env) => [env.environmentId, env.isPinned]),
      ).toEqual([
        [FIRST, false],
        [SECOND, false],
      ]);

      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [FIRST, entry(FIRST)],
          [SECOND, { ...entry(SECOND), pinned: true }],
        ]),
      });

      expect([...h.registry.get(h.full.presentationsAtom).keys()]).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.identitiesAtom).map((item) => item.environmentId)).toEqual([
        SECOND,
        FIRST,
      ]);
      expect(
        h.registry.get(h.environmentsAtom).map((env) => [env.environmentId, env.isPinned]),
      ).toEqual([
        [SECOND, true],
        [FIRST, false],
      ]);

      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [FIRST, entry(FIRST)],
          [SECOND, entry(SECOND)],
        ]),
      });

      expect([...h.registry.get(h.full.presentationsAtom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST, SECOND]);
    } finally {
      stopPresentations();
      stopSummaries();
      h.registry.dispose();
    }
  });
});

describe("connection subscriptions", () => {
  it("does not notify connection readers when only the server config changes", () => {
    const h = harness();
    const atom = h.full.connectionAtom(FIRST);
    let notifications = 0;
    const stop = h.registry.subscribe(atom, () => {
      notifications += 1;
    });
    try {
      const connection = h.registry.get(atom);
      h.registry.set(h.configs(FIRST), config("/elsewhere"));
      expect(h.registry.get(h.full.presentationAtom(FIRST))?.serverConfig?.cwd).toBe("/elsewhere");
      expect(h.registry.get(atom)).toBe(connection);
      expect(notifications).toBe(0);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

const SIGNED_OUT: ProviderOutage = {
  kind: "sign_in",
  since: "2026-12-24T14:20:00.000Z",
  message: "401 Unauthorized",
};

const configWith = (...outages: ProviderOutage[]) =>
  ({
    environment: { label: "studio", serverVersion: "1.0.0", capabilities: {} },
    settings: {},
    keybindings: [],
    issues: [],
    providers: [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        auth: { status: "authenticated" },
        models: [],
        slashCommands: [],
        skills: [],
        outages,
      },
    ],
  }) as unknown as ServerConfig;

const outageClient = Effect.fn("TestOutages.client")(function* (options: {
  readonly cached: ServerConfig;
  readonly dismissals?: OutageDismissals;
}) {
  const transport = yield* SubscriptionRef.make(Option.none<RpcSession>());
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: entry(FIRST).target,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: transport,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    EnvironmentServers.layer({}).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            followStream,
            entries: yield* SubscriptionRef.make(new Map([[FIRST, entry(FIRST)]])),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(Persistence.EnvironmentCacheStore, {
            loadServerConfig: () => Effect.succeedSome(options.cached),
            saveServerConfig: () => Effect.void,
          } as unknown as Persistence.EnvironmentCacheStore["Service"]),
        ),
      ),
    ),
  );
  const servers = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: createEnvironmentSessionAtoms(runtime).initialConfigValueAtom,
  });
  const { outageCausesAtom, outageMachinesAtom } = createEnvironmentPresentationAtoms({
    catalogValueAtom: Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([[FIRST, entry(FIRST)]]),
    }),
    stateAtom: () =>
      Atom.make(
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" as const }),
      ),
    serverConfigValueAtom: servers.configValueAtom,
    connectedProvidersAtom: servers.connectedProvidersAtom,
  });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (atoms) =>
    Effect.sync(() => atoms.dispose()),
  );
  const seen = yield* Queue.unbounded<string>();
  let dismissals = options.dismissals ?? [];
  let shown = "";
  const show = () => {
    const causes = registry.get(outageCausesAtom);
    const machines = registry.get(outageMachinesAtom);
    dismissals = settleOutageDismissals(dismissals, causes, machines);
    const notices = outageNotices(causes, dismissals).map((cause) => mSource(outagePlace(cause)));
    const connected = machines.some((machine) => machine.connected);
    const next = `${connected ? "connected" : "waiting"}: ${notices.join()}`;
    if (next !== shown) Queue.offerUnsafe(seen, next);
    shown = next;
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => registry.subscribe(outageMachinesAtom, show, { immediate: true })),
    (stop) => Effect.sync(stop),
  );
  yield* AtomRegistry.getResult(
    registry,
    servers.configProjection({ environmentId: FIRST, input: {} }),
  );

  return {
    connect: Effect.fn("TestOutages.connect")(function* () {
      const snapshots = yield* Queue.unbounded<ServerConfig>();
      const opened = yield* Queue.unbounded<void>();
      const events = Stream.fromQueue(snapshots).pipe(
        Stream.map((config): ServerConfigStreamEvent => ({ version: 1, type: "snapshot", config })),
      );
      const session = {
        initialConfig: Effect.never,
        closed: Effect.never,
        subscribeServerConfig: () =>
          Stream.unwrap(Queue.offer(opened, undefined).pipe(Effect.as(events))),
      } as unknown as RpcSession;
      yield* SubscriptionRef.set(transport, Option.none());
      yield* SubscriptionRef.set(transport, Option.some(session));
      yield* Queue.take(opened);
      return (config: ServerConfig) => Queue.offer(snapshots, config);
    }),
    dismiss: () => {
      dismissals = dismissOutages(dismissals, registry.get(outageCausesAtom));
      show();
    },
    dismissals: () => dismissals,
    next: Queue.take(seen),
  };
});

describe("outages over a connection", () => {
  it.effect("keeps a dismissal when the server or the client starts again", () =>
    Effect.gen(function* () {
      const before = yield* outageClient({ cached: configWith() });
      expect(yield* before.next).toBe("waiting: ");
      const firstSnapshot = yield* before.connect();
      yield* firstSnapshot(configWith(SIGNED_OUT));
      expect(yield* before.next).toBe("connected: All models on studio");
      before.dismiss();
      expect(yield* before.next).toBe("connected: ");

      const afterServerRestart = yield* before.connect();
      expect(yield* before.next).toBe("waiting: ");
      yield* afterServerRestart(configWith(SIGNED_OUT));
      expect(yield* before.next).toBe("connected: ");

      const after = yield* outageClient({
        cached: configWith(),
        dismissals: before.dismissals(),
      });
      expect(yield* after.next).toBe("waiting: ");
      const afterClientRestart = yield* after.connect();
      yield* afterClientRestart(configWith(SIGNED_OUT));
      expect(yield* after.next).toBe("connected: ");
    }),
  );

  it.effect("shows nothing of an outage that ended while the client was away", () =>
    Effect.gen(function* () {
      const client = yield* outageClient({ cached: configWith(SIGNED_OUT) });
      expect(yield* client.next).toBe("waiting: ");
      const snapshot = yield* client.connect();
      yield* snapshot(configWith());
      expect(yield* client.next).toBe("connected: ");

      yield* snapshot(configWith(SIGNED_OUT));
      expect(yield* client.next).toBe("connected: All models on studio");
      const nextSnapshot = yield* client.connect();
      expect(yield* client.next).toBe("waiting: ");
      yield* nextSnapshot(configWith());
      expect(yield* client.next).toBe("connected: ");
    }),
  );
});
