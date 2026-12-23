import {
  COMPUTE_MACHINE,
  type ComputeAdapterId,
  type ComputeBudget,
  type ComputeBudgetPolicy,
  type ComputeExtraStartLimits,
  type ComputeLentProviders,
  type ComputeProvider,
  type ComputeProviderCheck,
  type ComputeProviderEntry,
  type ComputeProviders,
  type ComputeRemoveProviderInput,
  type ComputeSaveProviderInput,
  type ComputeSize,
  type ComputeStrategy,
  type EnvironmentId,
} from "@t3tools/contracts";
import { type M, msg, part, plural } from "gt-i18n";

import {
  computeCostMicros,
  computeFailureCopy,
  computeFailureOf,
  computeGiB,
  computeLinkedOf,
  computeNoStartsLabel,
  computePaidBy,
  type computeOverdueOf,
  computeProviderName,
  type computeUnsavedOf,
  formatHourly,
  formatMicros,
} from "./compute.ts";

export const COMPUTE_MICROS = 1_000_000;

type Setup = NonNullable<ComputeProviderEntry["setup"]>;
type Kind = NonNullable<ComputeProviders["setup"]>["kinds"][number];
export type ComputeProviderSave = Omit<ComputeSaveProviderInput, "clientRequestId">;

/** A new sign-in on its way to the server, which never gives a key back. */
export type ComputeSignIn = NonNullable<ComputeProviderSave["account"]>;
export const COMPUTE_EMPTY_KEY: ComputeSignIn = { by: "key", key: "" };
export const computeSignInReady = (signIn: ComputeSignIn) =>
  signIn.by === "machine" || signIn.key.trim() !== "";

/** Where a person gets a key, and how they install a provider's command. */
export const COMPUTE_KEY_PAGES: Partial<Record<ComputeProvider, string>> = {
  boat: "https://boat.dev/dashboard",
};
export const COMPUTE_INSTALL_PAGES: Partial<Record<ComputeProvider, string>> = {
  sbx: "https://docs.docker.com/ai/sandboxes/get-started/",
  boat: "https://docs.boat.dev/quickstart",
};

const HOUR_SECONDS = 3600;

/** When the day a person picked as the last one is over, in their time zone. */
export const computeEndOfDay = (day: Date): number =>
  // oxlint-disable-next-line effecttsgo/global-date -- the device's local calendar, outside any Effect.
  new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();

/** The last day before an end, such as "Dec 27", with its year unless that is this one. */
export function computeLastDay(
  endsAtMs: number,
  nowMs: number,
  locale: string | undefined,
): string {
  // oxlint-disable-next-line effecttsgo/global-date -- the device's local calendar, outside any Effect.
  const [end, now] = [new Date(endsAtMs - 1), new Date(nowMs)];
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(end.getFullYear() !== now.getFullYear() && { year: "numeric" }),
  }).format(end);
}

const decimalMark = (locale: string | undefined) =>
  new Intl.NumberFormat(locale).format(1.5).includes(",") ? "," : ".";

/** A number as `computeAmount` reads it back: without grouping, and with the person's own decimal mark. */
export const computeAmountText = (value: number, locale: string | undefined): string =>
  String(value).replace(".", decimalMark(locale));

const GROUPED = /^\d{1,3}(?:([.,])\d{3})(?:\1\d{3})*$/;
/** "1,000" and "1.000" are a thousand to some and one to others. "0.125" is never grouped. */
const EITHER_WAY = /^[1-9]\d{0,2}[.,]\d{3}$/;

/** A number as typed: grouped or not, with either decimal mark. The person's own decides "1,000". */
function readNumber(typed: string, mark: "," | "."): number | null {
  const text = typed.trim().replace(/(\d)[\s'’](?=\d{3}(?!\d))/g, "$1");
  const last = Math.max(text.lastIndexOf(","), text.lastIndexOf("."));
  const grouped = EITHER_WAY.test(text)
    ? text[last] !== mark
    : text.indexOf(text[last] ?? "") !== last;
  const whole = grouped || last === -1 ? text : text.slice(0, last);
  const fraction = grouped || last === -1 ? "" : text.slice(last + 1);
  if (/[.,]/.test(whole) && !GROUPED.test(whole)) return null;
  const digits = whole.replace(/[.,]/g, "");
  return /^\d*$/.test(digits + fraction) && digits + fraction !== ""
    ? Number(`${digits || "0"}.${fraction || "0"}`)
    : null;
}

/** An amount of `unit`s as typed, in the whole base units the server takes. Zero only if `min` is 0. */
export function computeAmount(
  text: string,
  locale: string | undefined,
  unit: number,
  min: 0 | 1 = 1,
): number | null {
  const value = readNumber(text, decimalMark(locale));
  if (value === null) return null;
  const amount = Math.round(value * unit);
  return Number.isSafeInteger(amount) && amount >= min ? amount : null;
}

/** Said before an amount is saved that people of another language read otherwise. Null for any other. */
export function computeAmountReading(
  text: string,
  locale: string | undefined,
  resolve: M,
): string | null {
  if (!EITHER_WAY.test(text.trim())) return null;
  const mark = decimalMark(locale);
  const [read, other] = [mark, mark === "," ? "." : ","] as const;
  const shown = (by: "," | ".") => computeAmountText(readNumber(text, by) ?? 0, locale);
  return resolve(msg`Read as ${{ amount: shown(read) }}, not ${{ other: shown(other) }}`);
}

/** When the money counts from: a new period starts when the old one ended, and none in the future. */
export function computePeriodStart(
  current: Pick<ComputeBudgetPolicy, "startsAtMs" | "endsAtMs"> | undefined,
  nowMs: number,
): number {
  // On the hour, so a retry sends the same request.
  const hourMs = HOUR_SECONDS * 1000;
  const hour = Math.floor(nowMs / hourMs) * hourMs;
  return current && nowMs < current.endsAtMs
    ? Math.min(current.startsAtMs, hour)
    : Math.max(current?.endsAtMs ?? 0, hour);
}

/** The limits with something changed, as the server takes them. */
export const computeLimitChange = (
  policy: ComputeBudgetPolicy,
  change: Partial<ComputeBudgetPolicy>,
) => ({
  expectedRevision: policy.revision,
  policy: { ...policy, ...change, revision: policy.revision + 1 },
});

/** What everything may use together when the first provider is added. */
const computeFirstLimits = (nowMs: number): NonNullable<ComputeProviderSave["limits"]> => ({
  capMicros: 10 * COMPUTE_MICROS,
  endsAtMs: nowMs + 30 * 86_400_000,
  // One in use gets more time an hour at a time, and a quiet one stops.
  maxTtlSeconds: 7 * 24 * HOUR_SECONDS,
  quota: { cpuMillicores: 8000, memoryBytes: 16 * 1024 ** 3, diskBytes: 80 * 1024 ** 3 },
});

/** What starts past a provider's plan may cost when they are turned on. */
export const COMPUTE_FIRST_EXTRA_STARTS: ComputeExtraStartLimits = {
  maxMicros: 50_000,
  capMicros: 10 * COMPUTE_MICROS,
};

/** The limits for everything, which end for good or start again every month. */
export type ComputeLimits = Pick<ComputeBudget, "policy" | "monthlyFromMs">;

/** Limits that start again every month never end. */
export const computeLimitsEnded = ({ policy, monthlyFromMs }: ComputeLimits, nowMs: number) =>
  monthlyFromMs === undefined && policy.endsAtMs <= nowMs;

/** From when spending set to start again every month does so: now, or since the last period ended. */
export function computeMonthStart(limits: ComputeLimits, nowMs: number): number {
  // On the hour, so a retry sends the same request.
  const hour = Math.floor(nowMs / 3_600_000) * 3_600_000;
  return computeLimitsEnded(limits, nowMs) ? Math.max(hour, limits.policy.endsAtMs) : hour;
}

/** The day on which spending starts again. `formatLastDay` names the last day before an end. */
const computeRenewalDay = (
  renewsAtMs: number,
  formatLastDay: (endsAtMs: number) => string,
): string => formatLastDay(renewsAtMs + 1);

/** The limit for everything that a provider's own limit needs, while the one there is too low or over. */
export function computeNewTotal(
  limits: ComputeLimits | undefined,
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

/** Beside a provider's own limit: what everything may spend, or will once a change to `total` is saved. */
export function computeCapNote(
  limits: ComputeLimits,
  total: ComputeProviderSave["total"],
  nowMs: number,
  formatLastDay: (endsAtMs: number) => string,
  resolve: M,
  /** When the provider's limit starts again, if it has a month of its own. */
  ownRenewsAtMs?: number,
): string {
  const { policy } = limits;
  const monthly = limits.monthlyFromMs !== undefined;
  const cap = formatMicros((total ?? policy).capMicros);
  const last = formatLastDay((total ?? policy).endsAtMs);
  if (total)
    return monthly
      ? resolve(msg`Sets the limit for everything to ${{ cap }} a month`)
      : resolve(msg`Sets the limit for everything to ${{ cap }}, until ${{ day: last }}`);
  const renewsAtMs = ownRenewsAtMs ?? (monthly ? policy.endsAtMs : undefined);
  if (computeLimitsEnded(limits, nowMs))
    return resolve(msg`Ended ${{ day: last }}. No new sandboxes.`);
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
const computeFirstSizes = (offered: readonly ComputeSize[]): readonly ComputeSizeChoice[] => {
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

/** Said wherever Docker Sandboxes is turned on, since `computeDraftSave` asks for it. */
export const computeClosesBrowser = (machine: string, resolve: M) =>
  resolve(
    msg`Sandboxes on ${{ machine }} can then no longer open pages in its browser, including those you make yourself.`,
  );

/** A provider about to be added, as the form holds it. */
export interface ComputeProviderDraft {
  readonly name: string;
  readonly signIn: ComputeSignIn;
  readonly sizes: readonly ComputeSizeChoice[];
  readonly createWithoutAsking: boolean;
  /** Dollars, as typed. Empty for no limit of its own. */
  readonly cap: string;
}

export function computeProviderDraft(
  { provider, sizes }: Pick<Kind, "provider" | "sizes">,
  compute: Pick<ComputeProviders, "providers" | "setup">,
  nowMs: number,
  locale: string | undefined,
  resolve: M,
): ComputeProviderDraft {
  const budget = computeOwnLimits(compute);
  // A total of $0 leaves nothing to suggest, and the provider could never start anything.
  const left = budget?.policy.capMicros
    ? Math.max(0, budget.policy.capMicros - budget.committedMicros - budget.reservedMicros)
    : computeFirstLimits(nowMs).capMicros;
  return {
    name: computeProviderNewName(provider, compute.providers, resolve),
    signIn: COMPUTE_EMPTY_KEY,
    sizes: computeFirstSizes(sizes),
    createWithoutAsking: true,
    cap: computeAmountText(Math.floor(left / 10_000) / 100, locale),
  };
}

export const computeIsPaid = (sizes: readonly Pick<ComputeSize, "hourlyMicros">[]) =>
  sizes.some(({ hourlyMicros }) => hourlyMicros !== 0);

/** What the form would save, or null while something is missing. The first provider brings the limits. */
export function computeDraftSave(
  { provider, accounts, sizes }: Pick<Kind, "provider" | "accounts" | "sizes">,
  draft: ComputeProviderDraft,
  limits: ComputeLimits | undefined,
  nowMs: number,
  locale: string | undefined,
) {
  const paid = computeIsPaid(sizes);
  const none = draft.cap.trim() === "";
  const capMicros = paid && !none ? computeAmount(draft.cap, locale, COMPUTE_MICROS, 0) : null;
  const capInvalid = paid && (none ? limits === undefined : capMicros === null);
  const total = computeNewTotal(limits, capMicros, nowMs);
  const chosen = computeChosenSizes(draft.sizes);
  const name = draft.name.trim();
  const ready =
    name !== "" &&
    !capInvalid &&
    chosen.length > 0 &&
    (!accounts || computeSignInReady(draft.signIn));
  const first = computeFirstLimits(nowMs);
  const save: ComputeProviderSave | null = ready
    ? {
        expectedRevision: 0,
        provider,
        name,
        enabled: true,
        ...(accounts && { account: draft.signIn }),
        sizes: chosen,
        createWithoutAsking: draft.createWithoutAsking,
        ...(provider === "sbx" && { closeBrowser: true as const }),
        ...(capMicros !== null && { capMicros }),
        ...(total && { total }),
        ...(!limits && { limits: { ...first, capMicros: capMicros ?? first.capMicros } }),
      }
    : null;
  return { capInvalid, total, save };
}

/** Turns a kind on as it is on this machine, with nothing to fill in. */
export const computeTurnOn = (
  kind: Kind,
  compute: Pick<ComputeProviders, "providers" | "setup">,
  nowMs: number,
  resolve: M,
) =>
  computeDraftSave(
    kind,
    {
      ...computeProviderDraft(kind, compute, nowMs, undefined, resolve),
      signIn: { by: "machine" },
    },
    computeOwnLimits(compute) ?? undefined,
    nowMs,
    undefined,
  ).save;

/**
 * Docker Sandboxes on a machine without providers, as phones offer it: `kind` once a press turns it
 * on, and what to know first. Only the web and desktop install it and go on with a set-up.
 */
export function computeDockerOffer(
  setup: ComputeProviders["setup"],
  machine: string,
  resolve: M,
): { readonly kind: Kind | null; readonly notes: readonly string[] } {
  const kind = setup?.kinds.find(({ provider }) => provider === "sbx");
  if (setup?.docker?.state)
    return {
      kind: null,
      notes: [
        resolve(
          msg("Docker Sandboxes isn’t set up there yet. Go on with it on the web or desktop."),
        ),
      ],
    };
  if (kind && kind.problem === undefined)
    return {
      kind,
      notes: [
        resolve(msg("Docker Sandboxes is installed.")),
        computeClosesBrowser(machine, resolve),
        ...(setup?.budget?.policy.startInSandbox === false
          ? []
          : [resolve(msg("Once it is on, new threads start in a sandbox."))]),
      ],
    };
  return {
    kind: null,
    notes:
      kind?.problem === "not_installed" && setup?.docker?.installer
        ? [resolve(msg("T3 Code can install Docker Sandboxes there from the web or desktop."))]
        : [],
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
function computeProviderNewName(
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

/** From which to which price `machine` lends. It pays, so its name stands beside. */
export function computeLentPrice(
  prices: readonly number[],
  machine: string,
  resolve: M,
): string {
  const [low, high] = [Math.min(...prices), Math.max(...prices)];
  if (high === 0) return computeSizePrice(0, resolve);
  const price =
    low === high
      ? computeSizePrice(low, resolve)
      : low === 0
        ? resolve(msg`Free to ${{ price: formatHourly(high) }} an hour`)
        : resolve(msg`${{ low: formatHourly(low) }} to ${{ high: formatHourly(high) }} an hour`);
  return computePaidBy(price, machine, resolve);
}

/** What `machine` lends now, and from which to which price. */
export function computeLentLabel(
  { providers }: ComputeLentProviders,
  machine: string,
  resolve: M,
): string {
  const usable = providers.filter(({ enabled, state }) => enabled && state === "ready");
  if (usable.length === 0) return resolve(msg("Lends nothing right now"));
  const names = usable.map((one) => computeProviderTitle(one, resolve)).join(", ");
  const prices = usable.map(({ hourlyMicros }) => hourlyMicros);
  return `${names} · ${computeLentPrice(prices, machine, resolve)}`;
}

/** Whether T3 Code is setting this kind up on its machine right now, so nothing else may add it. */
export const computeKindBusy = (
  { provider }: Pick<Kind, "provider">,
  docker: NonNullable<ComputeProviders["setup"]>["docker"],
): boolean => provider === "sbx" && docker?.state?.kind === "running";

/** A set-up saves the provider as it was at the press, so nothing else may change it meanwhile. */
export const computeSetUpHolds = (
  { provider, environmentId }: Pick<ComputeProviderEntry, "provider" | "environmentId">,
  asked: EnvironmentId,
  { setup }: Pick<ComputeProviders, "setup">,
): boolean => provider === "sbx" && environmentId === asked && Boolean(setup?.docker?.state);

/** Beside a kind on offer: what it costs, or why it can't be added. */
export const computeKindNote = (
  { provider, problem, sizes }: Pick<Kind, "provider" | "problem" | "sizes">,
  docker: NonNullable<ComputeProviders["setup"]>["docker"],
  machine: string,
  resolve: M,
): string =>
  computeKindBusy({ provider }, docker)
    ? resolve(msg("Being set up"))
    : problem === "not_installed"
      ? resolve(msg`Not installed on ${{ machine }}`)
      : problem === "added"
        ? resolve(msg("Already added"))
        : computeIsPaid(sizes)
          ? resolve(msg("Paid by the hour"))
          : resolve(msg`Free, runs on ${{ machine }}`);

/** What an account answered to a test. */
export function computeCheckLabel(
  check: ComputeProviderCheck,
  formatDay: (atMs: number) => string,
  resolve: M,
): string {
  const { account, canStart } = check;
  return [
    account === undefined ? resolve(msg("It works")) : resolve(msg`Signed in as ${{ account }}`),
    canStart === null
      ? null
      : resolve(
          msg`${plural({ canStart }, { one: part`${{ canStart }} more sandbox can start`, other: part`${{ canStart }} more sandboxes can start` })}`,
        ),
    computePlanLeft(check, formatDay, resolve),
  ]
    .filter((line) => line !== null)
    .join(" · ");
}

/** Who a provider is signed in as, and by which of the two ways. */
export const computeAccountLabel = ({ account }: Pick<Setup, "account">, resolve: M): string =>
  [
    account?.name,
    account?.by === "key" ? resolve(msg("API key saved")) : resolve(msg("This machine's sign-in")),
  ]
    .filter(Boolean)
    .join(" · ");

/** What removing a provider means, said before it is done. */
export const computeRemoveNote = (
  { running, setup }: Pick<ComputeProviderEntry, "running" | "setup">,
  machine: string,
  resolve: M,
): string =>
  running > 0
    ? resolve(
        msg`${plural({ count: running }, { one: part`${{ count: running }} sandbox still runs there.`, other: part`${{ count: running }} sandboxes still run there.` })}`,
      )
    : setup?.account?.by === "key"
      ? resolve(msg`Its API key is deleted from ${{ machine }}.`)
      : resolve(msg("You can add it again at any time."));

type Overdue = NonNullable<ReturnType<typeof computeOverdueOf>>;

/** Said before a provider goes whose sandboxes, past their time, weren't seen to stop. */
export function computeOverdueNote(overdue: Overdue, provider: string, resolve: M): string {
  const sandboxes = overdue.map(({ name }) => name).join(", ");
  return overdue.some(({ listed }) => listed)
    ? resolve(
        msg`${{ provider }} still lists ${{ sandboxes }} as running, although its time is up. Stop it there first. After this, T3 Code can’t stop it.`,
      )
    : resolve(
        msg`T3 Code couldn’t see that these sandboxes have stopped: ${{ sandboxes }}. Check at ${{ provider }} that none of them runs. After this, T3 Code can’t stop them.`,
      );
}

export const computeOverdueConfirm = (overdue: Overdue, resolve: M): string =>
  overdue.some(({ listed }) => listed)
    ? resolve(msg("Remove anyway"))
    : resolve(msg("None runs, remove"));

export type ComputeRemoveAnswers = Pick<
  ComputeRemoveProviderInput,
  "withoutSaving" | "overdueGone"
>;

/** What a removal goes on with after a yes to what the server asked. The earlier answers stay. */
export const computeRemoveAnswers = (
  agreed: ComputeRemoveAnswers,
  unsaved: ReturnType<typeof computeUnsavedOf>,
  overdue: Overdue | null,
): ComputeRemoveAnswers => ({
  ...agreed,
  ...(unsaved && { withoutSaving: unsaved.threads.map(({ threadId }) => threadId) }),
  ...(overdue && {
    overdueGone: [...(agreed.overdueGone ?? []), ...overdue.map(({ targetId }) => targetId)],
  }),
});

/** What is gone of the limit for everything, and when a monthly one starts again. */
export function computeSpentLabel(
  { policy, committedMicros, reservedMicros, monthlyFromMs }: ComputeBudget,
  formatLastDay: (endsAtMs: number) => string,
  resolve: M,
): string {
  const spent = formatMicros(committedMicros + reservedMicros);
  return monthlyFromMs === undefined
    ? resolve(msg`${{ spent }} spent or reserved`)
    : resolve(
        msg`${{ spent }} spent or reserved · starts again ${{ day: computeRenewalDay(policy.endsAtMs, formatLastDay) }}`,
      );
}

/** What a provider costs: its lowest price, and how much of its own limit is gone. */
export function computeProviderCost(
  { sizes, capMicros, usedMicros }: Pick<Setup, "sizes" | "capMicros" | "usedMicros">,
  resolve: M,
  /** Its own limit has no room for another sandbox. */
  usedUp = false,
): string {
  if (sizes.length === 0) return resolve(msg("No size turned on"));
  const price = computeSizePrice(
    Math.min(...sizes.map(({ hourlyMicros }) => hourlyMicros)),
    resolve,
  );
  if (sizes.every(({ hourlyMicros }) => hourlyMicros === 0)) return price;
  const spent = formatMicros(usedMicros);
  if (capMicros !== undefined && usedUp)
    return resolve(msg`Limit reached · ${{ spent }} of ${{ cap: formatMicros(capMicros) }}`);
  return capMicros === undefined
    ? resolve(msg`${{ price }} · ${{ spent }} spent`)
    : resolve(msg`${{ price }} · ${{ spent }} of ${{ cap: formatMicros(capMicros) }}`);
}

/** Whether what is left of a limit is less than any sandbox with a price costs, reserved whole. */
export function computeCapUsedUp(
  leftMicros: number,
  prices: readonly { readonly hourlyMicros: number }[],
  maxTtlSeconds: number,
): boolean {
  const paid = prices.map(({ hourlyMicros }) => hourlyMicros).filter((micros) => micros > 0);
  // The longest T3 makes one for by itself.
  const ttlSeconds = Math.min(maxTtlSeconds, 4 * 60 * 60);
  return paid.length > 0 && leftMicros < computeCostMicros(Math.min(...paid), ttlSeconds);
}

/** Whether the limit for everything has no room for even the smallest sandbox T3 makes. */
export const computeQuotaUsedUp = (
  quota: ComputeBudget["policy"]["quota"],
  inUse: NonNullable<ComputeProviders["setup"]>["inUse"],
): boolean =>
  quota.cpuMillicores - inUse.cpuMillicores < 1000 ||
  quota.memoryBytes - inUse.memoryBytes < 2 * 1024 ** 3 ||
  quota.diskBytes - inUse.diskBytes < 1024 ** 3;

/** One line under a provider's name. Without `setup` it says only what state the provider is in. */
export function computeProviderLine(entry: ComputeProviderEntry, resolve: M): string {
  const { enabled, running, setup } = entry;
  const trouble = computeProviderTrouble(entry, resolve) ?? computeOverdueLabel(entry, resolve);
  if (trouble !== null) return trouble;
  const facts = [
    entry.lent
      ? computeLentLabel(entry.lent, entry.name, resolve)
      : setup
        ? computeProviderCost(setup, resolve)
        : enabled
          ? null
          : resolve(msg({ context: "a provider of sandboxes that is not used" })`Off`),
    running > 0 ? resolve(msg`${{ count: running }} running`) : null,
  ].filter((fact) => fact !== null);
  return facts.length > 0
    ? facts.join(" · ")
    : resolve(msg({ context: "a provider of sandboxes that works" })`Ready`);
}

/** The providers' ids with one moved to where another is. */
export function computeMoveProvider(
  providers: ComputeProviders["providers"],
  adapterId: string,
  toAdapterId: string,
) {
  const ids = providers.map((entry) => entry.adapterId);
  const from = ids.findIndex((id) => id === adapterId);
  const to = ids.findIndex((id) => id === toAdapterId);
  if (from !== -1 && to !== -1) ids.splice(to, 0, ...ids.splice(from, 1));
  return ids;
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

/** What is left to do on a linked machine before it lends anything. */
export const computeNotAllowedNote = (machine: string, resolve: M): string =>
  resolve(
    msg`An administrator of ${{ machine }} has to allow this machine: there, in Settings → Compute, under Used by. That appears once a provider is added there.`,
  );

/** What confirming a machine that was linked again does. */
export const computeNewLinkNote = (machine: string, resolve: M): string =>
  resolve(
    msg`${{ machine }} was linked again after its earlier link had ended. Once you confirm, new sandboxes are made there again, with a copy of the project.`,
  );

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
const COMPUTE_STRATEGIES: readonly ComputeStrategy[] = ["order", "cheapest", "room", "idle"];

/** A server from before linked machines could be providers doesn't know the idle ones. */
export const computeStrategies = (setup: ComputeProviders["setup"]) =>
  COMPUTE_STRATEGIES.filter((value) => value !== "idle" || setup?.links !== undefined);
