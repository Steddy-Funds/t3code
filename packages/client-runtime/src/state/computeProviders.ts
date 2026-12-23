import {
  COMPUTE_MACHINE,
  type ComputeAdapterId,
  type ComputeBudget,
  type ComputeExtraStartLimits,
  type ComputeLentProviders,
  type ComputeProvider,
  type ComputeProviderCheck,
  type ComputeProviderEntry,
  type ComputeProviders,
  type ComputeSaveProviderInput,
  type ComputeSize,
  type ComputeStrategy,
  type EnvironmentId,
} from "@t3tools/contracts";
import { type M, msg, part, plural } from "gt-i18n";

import {
  computeFailureCopy,
  computeFailureOf,
  computeGiB,
  computeLinkedOf,
  computeNoStartsLabel,
  computeProviderName,
  formatHourly,
  formatMicros,
} from "./compute.ts";

export const COMPUTE_MICROS = 1_000_000;

type Setup = NonNullable<ComputeProviderEntry["setup"]>;
type Kind = NonNullable<ComputeProviders["setup"]>["kinds"][number];
export type ComputeProviderSave = Omit<ComputeSaveProviderInput, "clientRequestId">;

/** A new sign-in on its way to the server, which never gives a key back. */
export type ComputeSignIn = NonNullable<ComputeProviderSave["account"]>;

/** What everything may use together when the first provider is added. */
export const computeFirstLimits = (nowMs: number): NonNullable<ComputeProviderSave["limits"]> => ({
  capMicros: 10 * COMPUTE_MICROS,
  endsAtMs: nowMs + 30 * 86_400_000,
  // One in use gets more time an hour at a time, and a quiet one stops.
  maxTtlSeconds: 7 * 24 * 3600,
  quota: { cpuMillicores: 8000, memoryBytes: 16 * 1024 ** 3, diskBytes: 80 * 1024 ** 3 },
});

/** What starts past a provider's plan may cost when they are turned on. */
export const COMPUTE_FIRST_EXTRA_STARTS: ComputeExtraStartLimits = {
  maxMicros: 50_000,
  capMicros: 10 * COMPUTE_MICROS,
};

/** The limits for everything, which end for good or start again every month. */
type Limits = Pick<ComputeBudget, "policy" | "monthlyFromMs">;

/** Limits that start again every month never end. */
export const computeLimitsEnded = ({ policy, monthlyFromMs }: Limits, nowMs: number) =>
  monthlyFromMs === undefined && policy.endsAtMs <= nowMs;

/** From when spending set to start again every month does so: now, or since the last period ended. */
export function computeMonthStart(limits: Limits, nowMs: number): number {
  // On the hour, so a retry sends the same request.
  const hour = Math.floor(nowMs / 3_600_000) * 3_600_000;
  return computeLimitsEnded(limits, nowMs) ? Math.max(hour, limits.policy.endsAtMs) : hour;
}

/** The day on which spending starts again. `formatLastDay` names the last day before an end. */
export const computeRenewalDay = (
  renewsAtMs: number,
  formatLastDay: (endsAtMs: number) => string,
): string => formatLastDay(renewsAtMs + 1);

/** The limit for everything that a provider's own limit needs, while the one there is too low or over. */
export function computeNewTotal(
  limits: Limits | undefined,
  capMicros: number | null,
  nowMs: number,
): ComputeProviderSave["total"] {
  if (!limits || capMicros === null) return undefined;
  const { policy } = limits;
  const ended = computeLimitsEnded(limits, nowMs);
  if (!ended && capMicros <= policy.capMicros) return undefined;
  return {
    expectedRevision: policy.revision,
    capMicros: Math.max(policy.capMicros, capMicros),
    endsAtMs: ended ? computeFirstLimits(nowMs).endsAtMs : policy.endsAtMs,
  };
}

/** Beside a provider's own limit: what everything may spend, or will once this is saved. */
export function computeCapNote(
  { policy, monthlyFromMs }: Limits,
  total: ComputeProviderSave["total"],
  formatLastDay: (endsAtMs: number) => string,
  resolve: M,
  /** When the provider's limit starts again, if it has a month of its own. */
  ownRenewsAtMs?: number,
): string {
  const monthly = monthlyFromMs !== undefined;
  const cap = formatMicros((total ?? policy).capMicros);
  const last = formatLastDay((total ?? policy).endsAtMs);
  if (total)
    return monthly
      ? resolve(msg`Sets the limit for everything to ${{ cap }} a month`)
      : resolve(msg`Sets the limit for everything to ${{ cap }}, until ${{ day: last }}`);
  const renewsAtMs = ownRenewsAtMs ?? (monthly ? policy.endsAtMs : undefined);
  if (renewsAtMs === undefined)
    return resolve(msg`Until ${{ day: last }}, inside the ${{ cap }} for everything`);
  const day = computeRenewalDay(renewsAtMs, formatLastDay);
  return monthly
    ? resolve(msg`Starts again ${{ day }}, inside the ${{ cap }} a month for everything`)
    : resolve(
        msg`Starts again ${{ day }}, inside the ${{ cap }} for everything until ${{ end: last }}`,
      );
}

/** A size on offer, whether new sandboxes may have it, and the price typed for it. */
export interface ComputeSizeChoice extends ComputeSize {
  readonly on: boolean;
  /** Only where the provider doesn't tell its price. */
  readonly typedMicros: number | null;
}

export const computeSizeChoices = (
  offered: readonly ComputeSize[],
  on: Setup["sizes"],
): readonly ComputeSizeChoice[] =>
  offered.map((size) => {
    const chosen = on.find(({ product }) => product === size.product);
    return {
      ...size,
      on: chosen !== undefined,
      typedMicros: size.hourlyMicros === null ? (chosen?.hourlyMicros ?? null) : null,
    };
  });

/** The largest T3 makes for several threads. */
const SHARED = { cpuMillicores: 8000, memoryBytes: 16 * 1024 ** 3 };

/** A new provider starts with its smallest size, and with each up to the one several threads share. */
export const computeFirstSizes = (
  offered: readonly ComputeSize[],
): readonly ComputeSizeChoice[] => {
  const [first, ...others] = offered.flatMap(({ product, size, hourlyMicros, unavailable }) =>
    hourlyMicros === null || unavailable ? [] : [{ product, size, hourlyMicros }],
  );
  const shared = others.filter(
    ({ size }) =>
      size && size.cpuMillicores <= SHARED.cpuMillicores && size.memoryBytes <= SHARED.memoryBytes,
  );
  return computeSizeChoices(
    offered,
    (first ? [first, ...shared] : []).map(({ product, hourlyMicros }) => ({
      product,
      hourlyMicros,
    })),
  );
};

export const computeChosenSizes = (
  choices: readonly ComputeSizeChoice[],
): ComputeProviderSave["sizes"] =>
  choices.flatMap(({ product, on, typedMicros }) =>
    on ? [{ product, ...(typedMicros !== null && { hourlyMicros: typedMicros }) }] : [],
  );

/** Said wherever Docker Sandboxes is turned on, since `computeNewProvider` asks for it. */
export const computeClosesBrowser = (machine: string, resolve: M) =>
  resolve(
    msg`Sandboxes on ${{ machine }} can then no longer open pages in its browser, including those you make yourself.`,
  );

/** A new provider, as the server takes it. The first one brings the limits for everything. */
export function computeNewProvider(
  kind: Pick<Kind, "provider" | "accounts">,
  input: Pick<ComputeProviderSave, "name" | "createWithoutAsking"> & {
    readonly sizes: readonly ComputeSizeChoice[];
    readonly signIn: ComputeSignIn;
    readonly capMicros: number | null;
    readonly total?: ComputeProviderSave["total"] | undefined;
  },
  hasLimits: boolean,
  nowMs: number,
): ComputeProviderSave {
  const { name, createWithoutAsking, sizes, signIn, capMicros, total } = input;
  const first = computeFirstLimits(nowMs);
  return {
    expectedRevision: 0,
    provider: kind.provider,
    name: name.trim(),
    enabled: true,
    ...(kind.accounts && { account: signIn }),
    sizes: computeChosenSizes(sizes),
    createWithoutAsking,
    ...(kind.provider === "sbx" && { closeBrowser: true as const }),
    ...(capMicros !== null && { capMicros }),
    ...(total && { total }),
    ...(!hasLimits && { limits: { ...first, capMicros: capMicros ?? first.capMicros } }),
  };
}

/** The limits of this machine's own providers, or null while only a linked machine's count. */
export const computeOwnLimits = ({ setup }: Pick<ComputeProviders, "setup">) => {
  const budget = setup?.budget;
  return budget && (budget.policy.rates.length > 0 || budget.policy.capMicros > 0) ? budget : null;
};

/**
 * What a linked machine can take over: the own providers that cost money, those of that machine
 * that an earlier version linked one by one, and removed ones whose spending still counts here.
 */
export const computeReplaceable = (
  { providers, setup: page }: Pick<ComputeProviders, "providers" | "setup">,
  own: EnvironmentId,
  machine: { readonly environmentId: EnvironmentId; readonly name: string },
  resolve: M,
): readonly { readonly adapterId: ComputeAdapterId; readonly title: string }[] => [
  ...providers.flatMap((entry) => {
    const { adapterId, environmentId, provider, enabled, setup } = entry;
    const isOwn = environmentId === own;
    if (!isOwn && (environmentId !== machine.environmentId || provider === COMPUTE_MACHINE))
      return [];
    if (setup === undefined || setup.movedAway) return [];
    if (
      setup.usedMicros === 0 &&
      !(enabled && setup.sizes.some(({ hourlyMicros }) => hourlyMicros > 0))
    )
      return [];
    const title = computeProviderTitle(entry, resolve);
    return [
      {
        adapterId,
        title: isOwn ? title : resolve(msg`${{ provider: title }} on ${{ machine: machine.name }}`),
      },
    ];
  }),
  ...(page?.removed ?? []).flatMap((one) => {
    if (one.environmentId !== undefined && one.environmentId !== machine.environmentId) return [];
    const kind = computeProviderTitle(one, resolve);
    const provider =
      one.environmentId === undefined
        ? kind
        : resolve(msg`${{ provider: kind }} on ${{ machine: machine.name }}`);
    return [{ adapterId: one.adapterId, title: resolve(msg`${{ provider }} (removed)`) }];
  }),
];

/** A linked machine as a provider. Its sizes, prices and limits are its own. */
export const computeNewMachine = (
  environmentId: EnvironmentId,
  input: Pick<ComputeProviderSave, "name" | "createWithoutAsking"> & {
    readonly replaces: readonly ComputeAdapterId[];
  },
): ComputeProviderSave => ({
  expectedRevision: 0,
  provider: COMPUTE_MACHINE,
  environmentId,
  name: input.name.trim(),
  enabled: true,
  sizes: [],
  createWithoutAsking: input.createWithoutAsking,
  ...(input.replaces.length > 0 && { replaces: input.replaces }),
});

/** What a provider offers: as it last said, or as its kind does while it doesn't answer. */
export const computeOfferedSizes = (
  { provider, setup }: ComputeProviderEntry,
  kinds: readonly Kind[],
): readonly ComputeSize[] =>
  setup?.check?.sizes ?? kinds.find((kind) => kind.provider === provider)?.sizes ?? [];

/** A saved provider with something changed, as the server takes it. A cap of null takes it away. */
export function computeProviderChange(
  entry: ComputeProviderEntry,
  setup: Setup,
  offered: readonly ComputeSize[],
  change: Partial<
    Pick<
      ComputeProviderSave,
      | "name"
      | "enabled"
      | "account"
      | "sizes"
      | "createWithoutAsking"
      | "monthlyFromMs"
      | "replaces"
      | "newLink"
      | "extraStarts"
    >
  > & {
    readonly capMicros?: number | null;
    readonly total?: ComputeProviderSave["total"] | undefined;
  },
): ComputeProviderSave {
  const { capMicros = setup.capMicros ?? null, total, ...rest } = change;
  return {
    adapterId: entry.adapterId,
    expectedRevision: setup.revision,
    provider: entry.provider,
    ...(entry.provider === COMPUTE_MACHINE && { environmentId: entry.environmentId }),
    name: entry.name,
    enabled: entry.enabled,
    sizes: computeChosenSizes(computeSizeChoices(offered, setup.sizes)),
    createWithoutAsking: setup.createWithoutAsking,
    ...(capMicros !== null && { capMicros }),
    ...(total && { total }),
    ...rest,
  };
}

/** "Boat · Work". A name that already says the provider stands alone. */
export function computeProviderTitle(
  { provider, name }: Pick<ComputeProviderEntry, "provider" | "name">,
  resolve: M,
): string {
  const kind = computeProviderName(provider, resolve, name);
  return name.toLowerCase().startsWith(kind.toLowerCase()) ? name : `${kind} · ${name}`;
}

/** The first free name for another provider of a kind: "Boat", then "Boat 2". */
export function computeProviderNewName(
  provider: ComputeProvider,
  providers: readonly Pick<ComputeProviderEntry, "name">[],
  resolve: M,
): string {
  const kind = computeProviderName(provider, resolve);
  const taken = new Set(providers.map(({ name }) => name.toLowerCase()));
  let name = kind;
  for (let count = 2; taken.has(name.toLowerCase()); count++) name = `${kind} ${count}`;
  return name;
}

const SIZE_NAMES = [msg("Small"), msg("Medium"), msg("Large"), msg("Extra large")];

/** Providers name their sizes differently, so a size goes by its place among them, smallest first. */
export const computeSizeName = (index: number, product: string, resolve: M): string => {
  const name = SIZE_NAMES[index];
  return name === undefined ? product : resolve(name);
};

export const computeSizeLabel = ({ size }: Pick<ComputeSize, "size">, resolve: M): string =>
  size === undefined
    ? resolve(msg({ context: "sizes a sandbox can have" })`Any size inside the limits`)
    : resolve(
        msg`${{ cpu: size.cpuMillicores / 1000 }} CPU · ${{ memory: computeGiB(size.memoryBytes) }} GB`,
      );

export const computeSizePrice = (hourlyMicros: number, resolve: M): string =>
  hourlyMicros === 0
    ? resolve(msg({ context: "price of a sandbox" })`Free`)
    : resolve(msg`${{ price: formatHourly(hourlyMicros) }} an hour`);

/** What a linked machine lends now, and its lowest price. */
export function computeLentLabel({ providers }: ComputeLentProviders, resolve: M): string {
  const usable = providers.filter(({ enabled, state }) => enabled && state === "ready");
  if (usable.length === 0) return resolve(msg("Lends nothing right now"));
  const names = usable.map((one) => computeProviderTitle(one, resolve)).join(", ");
  const price = Math.min(...usable.map(({ hourlyMicros }) => hourlyMicros));
  return `${names} · ${computeSizePrice(price, resolve)}`;
}

/** What a provider costs: its lowest price, and how much of its own limit is gone. */
export function computeProviderCost(
  { sizes, capMicros, usedMicros }: Pick<Setup, "sizes" | "capMicros" | "usedMicros">,
  resolve: M,
): string {
  if (sizes.length === 0) return resolve(msg("No size turned on"));
  const price = computeSizePrice(
    Math.min(...sizes.map(({ hourlyMicros }) => hourlyMicros)),
    resolve,
  );
  if (sizes.every(({ hourlyMicros }) => hourlyMicros === 0)) return price;
  const spent = formatMicros(usedMicros);
  return capMicros === undefined
    ? resolve(msg`${{ price }} · ${{ spent }} spent`)
    : resolve(msg`${{ price }} · ${{ spent }} of ${{ cap: formatMicros(capMicros) }}`);
}

/** Whether a provider may give new threads a sandbox unasked, which starting them in one needs. */
export const computeCreatesUnasked = ({ providers }: Pick<ComputeProviders, "providers">) =>
  providers.some(({ enabled, setup }) => enabled && setup?.createWithoutAsking);

export const computeStartsInSandbox = (compute: ComputeProviders) =>
  computeCreatesUnasked(compute) && compute.setup?.budget?.policy.startInSandbox !== false;

/** That sandboxes there weren't seen to stop when their time was up, or null. */
export const computeOverdueLabel = (
  { overdue }: Pick<ComputeProviderEntry, "overdue">,
  resolve: M,
): string | null =>
  overdue === undefined
    ? null
    : resolve(
        msg`${plural(
          { overdue },
          {
            one: part`${{ overdue }} sandbox is past its time`,
            other: part`${{ overdue }} sandboxes are past their time`,
          },
        )}`,
      );

/** What is left of an account's plan, or null where it has none. */
export function computePlanLeft(
  {
    startsLeft,
    extraStartMicros,
    hoursLeft,
    hoursRunOutAtMs,
    hoursRenewAtMs,
  }: ComputeProviderCheck,
  formatDay: (atMs: number) => string,
  resolve: M,
): string | null {
  const hours = hoursLeft === null ? null : Math.floor(hoursLeft);
  const parts = [
    startsLeft === undefined
      ? null
      : resolve(
          msg`${plural({ startsLeft }, { one: part`${{ startsLeft }} start left today`, other: part`${{ startsLeft }} starts left today` })}`,
        ),
    extraStartMicros === undefined
      ? null
      : resolve(msg`the next start costs ${{ price: formatMicros(extraStartMicros) }}`),
    hours === null
      ? null
      : resolve(
          msg`${plural({ hours }, { one: part`${{ hours }} hour left`, other: part`${{ hours }} hours left` })}`,
        ),
    hoursRunOutAtMs !== undefined
      ? resolve(msg`used up around ${{ day: formatDay(hoursRunOutAtMs) }} at the last day’s pace`)
      : hoursRenewAtMs !== undefined
        ? resolve(msg`enough until new ones come on ${{ day: formatDay(hoursRenewAtMs) }}`)
        : null,
  ].filter((line) => line !== null);
  return parts.length ? parts.join(" · ") : null;
}

/** What is wrong with a provider, or null. */
export function computeProviderTrouble(
  {
    provider,
    state,
    setup,
    startsAgainAtMs,
  }: Pick<ComputeProviderEntry, "provider" | "state" | "setup" | "startsAgainAtMs">,
  resolve: M,
): string | null {
  switch (state) {
    case "ready":
      return null;
    case "signed_out":
      return setup?.account?.by === "key"
        ? resolve(msg("Key expired or revoked"))
        : resolve(msg("Signed out"));
    case "no_starts":
      return computeNoStartsLabel(computeProviderName(provider, resolve), startsAgainAtMs, resolve);
    case "no_answer":
      return resolve(msg("No answer"));
    case "not_running":
      return resolve(msg({ context: "a program on the machine" })`Not running`);
    case "not_installed":
      return resolve(msg({ context: "a program on the machine" })`Not installed`);
    case "needs_setting":
      return resolve(msg("Needs one setting"));
    case "not_allowed":
      return resolve(msg("Not allowed there yet"));
    case "not_linked":
      return resolve(msg("Not linked any more"));
    case "new_link":
      return resolve(msg("Linked again, not confirmed yet"));
  }
}

/** Why a linked machine wasn't added, or didn't take over what was spent here. */
function lentFailureCopy(
  { code, reason }: NonNullable<ReturnType<typeof computeFailureOf>>,
  resolve: M,
): string | null {
  if (code === "denied" && reason === "grant")
    return resolve(
      msg(
        "Nothing changed: that machine hasn’t allowed this one yet. Allow it there in Settings → Compute, under Used by, then try again.",
      ),
    );
  if (code === "budget_exceeded")
    return reason === "cap"
      ? resolve(
          msg(
            "Nothing changed: what was spent here doesn’t fit under that machine’s limit. Lower the limit here to what is spent, raise the limit there by the difference, then try again.",
          ),
        )
      : resolve(msg("Nothing changed: the spending limits on that machine have ended."));
  if (code === "unsupported_surface") return resolve(msg("Update T3 Code on that machine first."));
  if (code === "unavailable")
    return resolve(msg("Nothing changed: that machine didn’t answer. Try again."));
  return null;
}

/** Why a provider wasn't saved or tested, or null for an error about something else. */
export function computeProviderFailureCopy(
  error: unknown,
  provider: ComputeProvider,
  signInBy: ComputeSignIn["by"],
  { providers }: Pick<ComputeProviders, "providers">,
  resolve: M,
): string | null {
  const failure = computeFailureOf(error);
  if (failure === null) return null;
  const linked = computeLinkedOf(error);
  if (linked) {
    const sandboxes = linked
      .map(({ machine, name }) =>
        name === undefined
          ? resolve(msg`one still being made (${{ machine }})`)
          : `${name} (${machine})`,
      )
      .join(", ");
    return resolve(msg`Stop these first, here or on the machine that made them: ${{ sandboxes }}`);
  }
  if (provider === COMPUTE_MACHINE) {
    const text = lentFailureCopy(failure, resolve);
    if (text !== null) return text;
  }
  const name = computeProviderName(provider, resolve);
  switch (failure.reason) {
    case "signed_out":
      return signInBy === "key"
        ? resolve(msg`${{ provider: name }} didn’t accept this key.`)
        : resolve(msg`${{ provider: name }} didn’t accept this sign-in.`);
    case "account": {
      const used = "adapterId" in failure ? failure.adapterId : undefined;
      const other = providers.find(({ adapterId }) => adapterId === used);
      return other
        ? resolve(
            msg`${{ provider: computeProviderTitle(other, resolve) }} already uses this account.`,
          )
        : resolve(msg("Another provider already uses this account."));
    }
    case "running":
      return resolve(msg("Sandboxes still run there."));
    default:
      return computeFailureCopy(failure, resolve);
  }
}

export const COMPUTE_STRATEGY_LABELS = {
  order: msg("In this order"),
  cheapest: msg("Cheapest first"),
  room: msg("Most room first"),
  idle: msg("Idle machines first"),
} satisfies Record<ComputeStrategy, string>;

/** Those a person can choose. */
export const COMPUTE_STRATEGIES: readonly ComputeStrategy[] = ["order", "cheapest", "room", "idle"];
