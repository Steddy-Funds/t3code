import type { ComputeProviderSave } from "@t3tools/client-runtime/state/compute-providers";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  ComputeAdapterId,
  type ComputeAccount,
  type ComputeBudget,
  type ComputeBudgetPolicy,
  ComputeFailure,
  type ComputeOrderProvidersInput,
  type ComputeProviderCheck,
  type ComputeProviderEntry,
  type ComputeProviders,
  type ComputeRemoveProviderInput,
  type ComputeSize,
  type ComputeTestProviderInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";

import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";

// Keeps the page's data in this window until the server answers these calls. The key "bad" is
// refused, and "work" belongs to an account that is already added.

const GIB = 1024 ** 3;
const DOLLAR = 1_000_000;
const DAY_MS = 86_400_000;

type Setup = NonNullable<ComputeProviderEntry["setup"]>;

const size = (product: string, cpu: number, gb: number, hourly: number): ComputeSize => ({
  product,
  size: { cpuMillicores: cpu * 1000, memoryBytes: gb * GIB },
  hourlyMicros: Math.round(hourly * DOLLAR),
});
const boatSizes: readonly ComputeSize[] = [
  size("small", 2, 4, 0.018),
  size("default", 4, 8, 0.036),
  size("large", 8, 16, 0.072),
  size("xlarge", 16, 32, 0.2),
];
const dockerSizes: readonly ComputeSize[] = [{ product: "shell", hourlyMicros: 0 }];
const boatCheck = (account: string): ComputeProviderCheck => ({
  account,
  canStart: 3,
  hoursLeft: 12,
  sizes: boatSizes,
});
const docker = ComputeAdapterId.make("sbx");
const work = ComputeAdapterId.make("boat");
const personal = ComputeAdapterId.make("boat-personal");

const initial = (): ComputeProviders => ({
  observedAtMs: Date.now(),
  strategy: "order",
  providers: [
    {
      adapterId: docker,
      provider: "sbx",
      name: "Docker Sandboxes",
      enabled: true,
      state: "ready",
      running: 2,
      setup: {
        revision: 1,
        check: { canStart: null, hoursLeft: null, sizes: dockerSizes },
        sizes: [{ product: "shell", hourlyMicros: 0 }],
        createWithoutAsking: true,
        usedMicros: 0,
      },
    },
    {
      adapterId: work,
      provider: "boat",
      name: "Work",
      enabled: true,
      state: "ready",
      running: 2,
      setup: {
        revision: 1,
        account: { by: "key", name: "dev@example.com" },
        check: boatCheck("dev@example.com"),
        sizes: [
          { product: "small", hourlyMicros: 18_000 },
          { product: "default", hourlyMicros: 36_000 },
        ],
        createWithoutAsking: true,
        capMicros: 30 * DOLLAR,
        usedMicros: 18.4 * DOLLAR,
      },
    },
    {
      adapterId: personal,
      provider: "boat",
      name: "Personal",
      enabled: true,
      state: "signed_out",
      running: 0,
      setup: {
        revision: 1,
        account: { by: "key", name: "me@example.com" },
        check: null,
        sizes: [{ product: "small", hourlyMicros: 18_000 }],
        createWithoutAsking: false,
        usedMicros: 0,
      },
    },
  ],
  setup: {
    budget: {
      policy: {
        revision: 1,
        capMicros: 50 * DOLLAR,
        startsAtMs: Date.now() - DAY_MS,
        endsAtMs: Date.now() + 5 * DAY_MS,
        maxTtlSeconds: 4 * 3600,
        quota: { cpuMillicores: 8000, memoryBytes: 16 * GIB, diskBytes: 80 * GIB },
        rates: [],
      },
      reservedMicros: 2 * DOLLAR,
      committedMicros: 16.4 * DOLLAR,
    },
    inUse: { cpuMillicores: 4000, memoryBytes: 8 * GIB, diskBytes: 40 * GIB },
    kinds: [
      { provider: "sbx", problem: "added", accounts: false, sizes: dockerSizes },
      {
        provider: "boat",
        accounts: true,
        machineAccount: "ops@example.com",
        sizes: boatSizes,
      },
    ],
  },
});

const providersAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(initial()).pipe(
    Atom.keepAlive,
    Atom.withLabel(`compute:providers-stand-in:${environmentId}`),
  ),
);

async function answer<A>(run: () => A): Promise<AtomCommandResult<A, unknown>> {
  await new Promise((resolve) => setTimeout(resolve, 600));
  try {
    return AsyncResult.success(run());
  } catch (error) {
    return AsyncResult.failure(Cause.fail(error));
  }
}

function requests(environmentId: EnvironmentId) {
  const atom = providersAtom(environmentId);
  const read = () => appAtomRegistry.get(atom);
  const write = (next: Partial<ComputeProviders>) => {
    // The one Docker there is can be added again once it is removed.
    const providers = next.providers ?? read().providers;
    const setup = next.setup ?? read().setup;
    const written: ComputeProviders = {
      ...read(),
      ...next,
      ...(setup && {
        setup: {
          ...setup,
          kinds: setup.kinds.map(({ problem: _, ...kind }) => ({
            ...kind,
            ...(kind.provider === "sbx" &&
              providers.some(({ provider }) => provider === "sbx") && {
                problem: "added" as const,
              }),
          })),
        },
      }),
    };
    appAtomRegistry.set(atom, written);
    return written;
  };
  const check = (
    account: NonNullable<ComputeProviderSave["account"]>,
    adapterId?: ComputeAdapterId,
  ): ComputeProviderCheck => {
    const key = account.by === "key" ? account.key : null;
    if (key === "bad") throw new ComputeFailure({ code: "unavailable", reason: "signed_out" });
    const name =
      key === null ? "ops@example.com" : key === "work" ? "dev@example.com" : "new@example.com";
    const other = read().providers.find(
      (entry) => entry.adapterId !== adapterId && entry.setup?.account?.name === name,
    );
    if (other)
      throw new ComputeFailure({
        code: "request_conflict",
        reason: "account",
        adapterId: other.adapterId,
      });
    return boatCheck(name);
  };
  return {
    testProvider: (input: ComputeTestProviderInput) =>
      answer((): ComputeProviderCheck => {
        if (!("adapterId" in input)) return check(input.account);
        const entry = read().providers.find(({ adapterId }) => adapterId === input.adapterId);
        if (!entry?.setup?.check)
          throw new ComputeFailure({ code: "unavailable", reason: "signed_out" });
        return entry.setup.check;
      }),
    saveProvider: ({
      adapterId,
      limits,
      expectedRevision,
      account,
      ...input
    }: ComputeProviderSave) =>
      answer(() => {
        const { providers, setup } = read();
        const before = providers.find((entry) => entry.adapterId === adapterId);
        const signedIn = account && check(account, adapterId);
        const saved: ComputeAccount | undefined = account
          ? { by: account.by, ...(signedIn?.account && { name: signedIn.account }) }
          : before?.setup?.account;
        const offered = input.provider === "boat" ? boatSizes : dockerSizes;
        const next: Setup = {
          revision: expectedRevision + 1,
          ...(saved && { account: saved }),
          check:
            signedIn ??
            before?.setup?.check ??
            (input.provider === "sbx"
              ? { canStart: null, hoursLeft: null, sizes: dockerSizes }
              : null),
          sizes: input.sizes.map(({ product, hourlyMicros }) => ({
            product,
            hourlyMicros:
              offered.find((candidate) => candidate.product === product)?.hourlyMicros ??
              hourlyMicros ??
              0,
          })),
          createWithoutAsking: input.createWithoutAsking,
          ...(input.capMicros !== undefined && { capMicros: input.capMicros }),
          usedMicros: before?.setup?.usedMicros ?? 0,
        };
        const entry: ComputeProviderEntry = {
          adapterId: adapterId ?? ComputeAdapterId.make(randomUUID()),
          provider: input.provider,
          name: input.name,
          enabled: input.enabled,
          state: next.check === null ? "signed_out" : "ready",
          running: before?.running ?? 0,
          setup: next,
        };
        const budget: ComputeBudget | null =
          setup?.budget ??
          (limits
            ? {
                policy: { ...limits, revision: 1, startsAtMs: Date.now(), rates: [] },
                reservedMicros: 0,
                committedMicros: 0,
              }
            : null);
        return write({
          providers: before
            ? providers.map((other) => (other === before ? entry : other))
            : [...providers, entry],
          ...(setup && { setup: { ...setup, budget } }),
        });
      }),
    removeProvider: ({ adapterId }: Omit<ComputeRemoveProviderInput, "clientRequestId">) =>
      answer(() =>
        write({ providers: read().providers.filter((entry) => entry.adapterId !== adapterId) }),
      ),
    orderProviders: ({
      adapterIds,
      strategy,
    }: Omit<ComputeOrderProvidersInput, "clientRequestId">) => {
      const { providers } = read();
      write({
        strategy,
        providers: providers.toSorted(
          (a, b) => adapterIds.indexOf(a.adapterId) - adapterIds.indexOf(b.adapterId),
        ),
      });
      return answer(read);
    },
    setBudget: ({
      policy,
    }: {
      readonly expectedRevision: number;
      readonly policy: ComputeBudgetPolicy;
    }) =>
      answer(() => {
        const { setup } = read();
        if (setup?.budget) write({ setup: { ...setup, budget: { ...setup.budget, policy } } });
      }),
  };
}

const requestsOf = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(requests(environmentId)).pipe(Atom.keepAlive),
);

export const useComputeProviders = (environmentId: EnvironmentId) => ({
  data: useAtomValue(providersAtom(environmentId)),
  error: null as string | null,
  refresh: () => undefined,
});

export const useComputeProviderRequests = (environmentId: EnvironmentId) =>
  useAtomValue(requestsOf(environmentId));
