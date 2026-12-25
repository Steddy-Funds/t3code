// oxlint-disable effecttsgo/global-date -- outage times are read against the device's local calendar, outside any Effect.
import {
  type EnvironmentId,
  EnvironmentId as EnvironmentIdSchema,
  type GatewayLogins,
  ProviderDriverKind,
  type ProviderOutage,
  type ProviderOutageKind,
  type ProjectId,
  type ServerProvider,
} from "@t3tools/contracts";
import { type ProviderInstances, userModelSelection } from "@t3tools/shared/namedProviderInstance";
import * as Schema from "effect/Schema";
import { type M, msg, part, plural } from "gt-i18n";

import { formatConjunctionList, formatDisjunctionList } from "./listFormat.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

export type OutageTone = "act" | "wait";

const TONES: Record<ProviderOutageKind, OutageTone> = {
  sign_in: "act",
  billing: "act",
  not_starting: "act",
  no_usable_login: "act",
  usage_limit: "wait",
  key_budget: "wait",
  switched_off: "wait",
};

const KINDS_WITH_NOTICE = [
  "sign_in",
  "billing",
  "not_starting",
  "no_usable_login",
  "usage_limit",
] as const;
type NoticeKind = (typeof KINDS_WITH_NOTICE)[number];

const KINDS_SHARED_AT_ENDPOINT: ReadonlyArray<ProviderOutageKind> = [
  "sign_in",
  "billing",
  "usage_limit",
  "no_usable_login",
];

export interface OutageMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly gatewayLogins?: GatewayLogins;
}

export interface StandingOutage {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly provider: ServerProvider;
  readonly outage: ProviderOutage;
}

type ProviderAndOutage = Pick<StandingOutage, "provider" | "outage">;

export interface OutageCause<Kind extends ProviderOutageKind = ProviderOutageKind> {
  readonly key: string;
  readonly kind: Kind;
  readonly tone: OutageTone;
  readonly host: string | null;
  readonly names: ReadonlyArray<string>;
  readonly driver: ProviderDriverKind | null;
  readonly standing: readonly [StandingOutage, ...StandingOutage[]];
}

export type OutageNotice = OutageCause<NoticeKind>;

export interface OutageLanguage {
  readonly language: string;
  readonly resolve: M;
}

export interface OutageFormat extends OutageLanguage {
  readonly now: number;
  readonly locale: string | undefined;
  readonly formatTime: (iso: string) => string;
}

const VENDORS: Record<string, { readonly name: string; readonly driver?: ProviderDriverKind }> = {
  codex: { name: "Codex", driver: ProviderDriverKind.make("codex") },
  openai: { name: "OpenAI", driver: ProviderDriverKind.make("codex") },
  claude: { name: "Claude", driver: ProviderDriverKind.make("claudeAgent") },
  anthropic: { name: "Anthropic", driver: ProviderDriverKind.make("claudeAgent") },
  antigravity: { name: "Antigravity", driver: ProviderDriverKind.make("antigravity") },
  kiro: { name: "Kiro", driver: ProviderDriverKind.make("kiro") },
  gemini: { name: "Gemini" },
  "gemini-cli": { name: "Gemini" },
  xai: { name: "xAI" },
  qwen: { name: "Qwen" },
};

export const vendorNamed = (vendor: string) =>
  VENDORS[vendor.toLowerCase()] ?? {
    name: vendor.charAt(0).toUpperCase() + vendor.slice(1),
  };

function endpointHost(provider: ServerProvider): string | null {
  const endpoint = provider.auth.endpoint;
  if (endpoint === undefined) return null;
  return URL.canParse(endpoint) ? new URL(endpoint).host : endpoint;
}

function causeOf({ outage, provider }: ProviderAndOutage): Omit<OutageCause, "standing"> {
  const { kind } = outage;
  const instance = resolveProviderInstanceDisplayName(provider);
  const host = endpointHost(provider);
  if (host === null || !KINDS_SHARED_AT_ENDPOINT.includes(kind)) {
    return {
      key: JSON.stringify([kind, provider.driver, instance]),
      kind,
      tone: TONES[kind],
      host,
      names: [instance],
      driver: provider.driver,
    };
  }
  const vendors = (outage.vendors ?? []).map(vendorNamed);
  const names = [...new Set(vendors.map(({ name }) => name))];
  return {
    key: JSON.stringify([kind, host, names]),
    kind,
    tone: TONES[kind],
    host,
    names,
    driver: names.length === 1 ? (vendors[0]?.driver ?? null) : null,
  };
}

const startedAt = (standing: ProviderAndOutage) => Date.parse(standing.outage.since);
export const firstStart = (cause: OutageCause) => Math.min(...cause.standing.map(startedAt));

function groupByCause(outages: ReadonlyArray<StandingOutage>): ReadonlyArray<OutageCause> {
  const causes = new Map<string, OutageCause>();
  for (const standing of outages) {
    const cause = causeOf(standing);
    const known = causes.get(cause.key);
    causes.set(
      cause.key,
      known
        ? { ...known, standing: [...known.standing, standing] }
        : { ...cause, standing: [standing] },
    );
  }
  return [...causes.values()].sort(
    (left, right) =>
      Number(right.tone === "act") - Number(left.tone === "act") ||
      firstStart(right) - firstStart(left),
  );
}

function standingOn(
  machine: Pick<OutageMachine, "environmentId" | "label">,
  provider: ServerProvider,
): ReadonlyArray<StandingOutage> {
  return (provider.outages ?? []).map((outage) => ({
    environmentId: machine.environmentId,
    machine: machine.label,
    provider,
    outage,
  }));
}

export function outageCauses(machines: ReadonlyArray<OutageMachine>): ReadonlyArray<OutageCause> {
  return groupByCause(
    machines.flatMap((machine) =>
      machine.connected
        ? machine.providers.flatMap((provider) => standingOn(machine, provider))
        : [],
    ),
  );
}

const hasNotice = (kind: ProviderOutageKind): kind is NoticeKind =>
  (KINDS_WITH_NOTICE as ReadonlyArray<ProviderOutageKind>).includes(kind);

export const DismissedOutage = Schema.Struct({
  cause: Schema.String,
  machines: Schema.Array(
    Schema.Struct({ environmentId: EnvironmentIdSchema, since: Schema.Number }),
  ),
});
export const OutageDismissals = Schema.Array(DismissedOutage);
export type OutageDismissals = typeof OutageDismissals.Type;

export interface Dismissible {
  readonly key: string;
  readonly reports: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly since: number;
  }>;
}

const dismissibleOutage = (cause: OutageCause): Dismissible => ({
  key: cause.key,
  reports: cause.standing.map((standing) => ({
    environmentId: standing.environmentId,
    since: startedAt(standing),
  })),
});

const covers = (dismissed: typeof DismissedOutage.Type, { reports }: Dismissible) =>
  reports.some((report) =>
    dismissed.machines.some(
      (machine) => machine.environmentId === report.environmentId && report.since <= machine.since,
    ),
  );

export const isDismissed = (dismissals: OutageDismissals, item: Dismissible) =>
  dismissals.some((entry) => entry.cause === item.key && covers(entry, item));

function dismissedMachines({ reports }: Dismissible) {
  const latest = new Map<EnvironmentId, number>();
  for (const { environmentId, since } of reports) {
    latest.set(environmentId, Math.max(since, latest.get(environmentId) ?? since));
  }
  return [...latest].map(([environmentId, since]) => ({ environmentId, since }));
}

const standingWithNotice = ({ standing }: OutageCause) =>
  standing.filter(({ outage, provider }) => provider.enabled && outage.startsWait !== true);

export const deservesNotice = (cause: OutageCause) =>
  hasNotice(cause.kind) && standingWithNotice(cause).length > 0;

export function outageNotices(
  causes: ReadonlyArray<OutageCause>,
  dismissals: OutageDismissals,
): ReadonlyArray<OutageNotice> {
  return causes.flatMap(({ kind, ...cause }): ReadonlyArray<OutageNotice> => {
    if (!hasNotice(kind)) return [];
    if (isDismissed(dismissals, dismissibleOutage({ ...cause, kind }))) return [];
    const [first, ...rest] = standingWithNotice({ ...cause, kind });
    return first ? [{ ...cause, kind, standing: [first, ...rest] }] : [];
  });
}

export function dismiss(
  dismissals: OutageDismissals,
  items: ReadonlyArray<Dismissible>,
): OutageDismissals {
  return [
    ...dismissals.filter((entry) => !items.some((item) => item.key === entry.cause)),
    ...items.map((item) => ({ cause: item.key, machines: dismissedMachines(item) })),
  ];
}

export const dismissOutages = (
  dismissals: OutageDismissals,
  causes: ReadonlyArray<OutageCause>,
): OutageDismissals => dismiss(dismissals, causes.map(dismissibleOutage));

export const settleOutageDismissals = (
  dismissals: OutageDismissals,
  causes: ReadonlyArray<OutageCause>,
  machines: ReadonlyArray<OutageMachine>,
): OutageDismissals =>
  settleDismissals(
    dismissals,
    causes.map(dismissibleOutage),
    machines.filter(({ connected }) => connected),
  );

export function settleDismissals(
  dismissals: OutageDismissals,
  items: ReadonlyArray<Dismissible>,
  reporting: ReadonlyArray<OutageMachine>,
): OutageDismissals {
  const heardFrom = new Set(reporting.map(({ environmentId }) => environmentId));
  const settled = dismissals.flatMap((entry) => {
    const item = items.find(({ key }) => key === entry.cause);
    const unseen = entry.machines.filter(({ environmentId }) => !heardFrom.has(environmentId));
    const next = [
      ...unseen,
      ...(item !== undefined && covers(entry, item) ? dismissedMachines(item) : []),
    ];
    if (next.length === 0) return [];
    const unchanged =
      next.length === entry.machines.length &&
      next.every((machine) =>
        entry.machines.some(
          (known) => known.environmentId === machine.environmentId && known.since === machine.since,
        ),
      );
    return [unchanged ? entry : { cause: entry.cause, machines: next }];
  });
  return settled.length === dismissals.length &&
    settled.every((entry, index) => entry === dismissals[index])
    ? dismissals
    : settled;
}

export type OutageAction =
  | { readonly type: "sign_in"; readonly standing: StandingOutage }
  | { readonly type: "check" }
  | { readonly type: "billing"; readonly url: string }
  | { readonly type: "details"; readonly standing: StandingOutage };

export const canSignInHere = (provider: ServerProvider): boolean =>
  provider.setup?.canAuthenticate === true ||
  (provider.driver === "acpRegistry" && provider.installed);

export const isSignedOutHere = (provider: ServerProvider) =>
  endpointHost(provider) === null &&
  (provider.outages ?? []).some(({ kind, model }) => kind === "sign_in" && model === undefined);

export const withRefusedSignIn = (provider: ServerProvider): ServerProvider =>
  provider.auth.status !== "unauthenticated" && isSignedOutHere(provider)
    ? { ...provider, auth: { ...provider.auth, status: "unauthenticated" } }
    : provider;

export function outageAction(cause: OutageCause): OutageAction | null {
  const [standing] = cause.standing;
  const details = { type: "details", standing } as const;
  switch (cause.kind) {
    case "sign_in":
      if (cause.host !== null) return { type: "check" };
      return canSignInHere(standing.provider) ? { type: "sign_in", standing } : details;
    case "billing": {
      const url = cause.standing.find(({ outage }) => outage.fixUrl !== undefined)?.outage.fixUrl;
      return url === undefined ? details : { type: "billing", url };
    }
    case "not_starting":
      return details;
    case "no_usable_login":
      return { type: "check" };
    case "usage_limit":
    case "key_budget":
    case "switched_off":
      return null;
  }
}

export function outageChecks(standing: ReadonlyArray<Omit<StandingOutage, "machine">>) {
  const checks = new Map<
    string,
    {
      readonly environmentId: EnvironmentId;
      readonly input: {
        readonly instanceId: ServerProvider["instanceId"];
        readonly model?: string;
      };
    }
  >();
  for (const { environmentId, provider, outage } of standing) {
    checks.set(JSON.stringify([environmentId, provider.instanceId, outage.model ?? null]), {
      environmentId,
      input: {
        instanceId: provider.instanceId,
        ...(outage.model === undefined ? {} : { model: outage.model }),
      },
    });
  }
  return [...checks.values()];
}

export const providerOutageChecks = (
  environmentId: EnvironmentId,
  providers: ReadonlyArray<ServerProvider>,
) =>
  outageChecks(
    providers.flatMap((provider) =>
      (provider.outages ?? []).map((outage) => ({ environmentId, provider, outage })),
    ),
  );

const matchesModel = (outage: ProviderOutage, model: ServerProvider["models"][number]) =>
  outage.model === model.slug || (model.aliases?.includes(outage.model ?? "") ?? false);

function modelName({ outage, provider }: ProviderAndOutage): string | null {
  if (outage.model === undefined) return null;
  return provider.models.find((model) => matchesModel(outage, model))?.name ?? outage.model;
}

function outModels(standing: ReadonlyArray<ProviderAndOutage>) {
  const names = standing.map(modelName);
  const models = [...new Set(names.filter((name) => name !== null))].sort((left, right) =>
    left.localeCompare(right),
  );
  return { models, all: names.every((name) => name === null), some: !names.includes(null) };
}

const machineNames = (cause: OutageCause) => [
  ...new Map(
    cause.standing.map(({ environmentId, machine }) => [environmentId, machine] as const),
  ).values(),
];

export function outageMoment(iso: string, format: OutageFormat): string {
  const date = new Date(iso);
  const now = new Date(format.now);
  const time = format.formatTime(iso);
  if (date.toDateString() === now.toDateString()) return time;
  const nearby = Math.abs(date.getTime() - format.now) < 6 * 24 * 60 * 60 * 1000;
  const day = date.toLocaleDateString(
    format.locale,
    nearby
      ? { weekday: "short" }
      : {
          month: "short",
          day: "numeric",
          ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
        },
  );
  return `${day} ${time}`;
}

type OutageTime =
  | { readonly type: "since"; readonly time: string }
  | { readonly type: "until" | "around"; readonly time: string };

const minuteOf = (iso: string) => Math.floor(Date.parse(iso) / 60_000);

function timeOf(
  host: string | null,
  standing: ReadonlyArray<ProviderAndOutage>,
  format: OutageFormat,
): OutageTime {
  const ends = standing.map(({ outage }) =>
    (outage.kind === "usage_limit" || outage.kind === "key_budget") &&
    outage.resetsAt !== undefined &&
    Date.parse(outage.resetsAt) > format.now
      ? outage.resetsAt
      : null,
  );
  const [end] = ends;
  if (end && ends.every((other) => other !== null && minuteOf(other) === minuteOf(end)))
    return { type: host === null ? "until" : "around", time: outageMoment(end, format) };
  const earliest = standing.reduce((first, next) =>
    startedAt(next) < startedAt(first) ? next : first,
  );
  return { type: "since", time: outageMoment(earliest.outage.since, format) };
}

function timeText({ type, time }: OutageTime) {
  switch (type) {
    case "since":
      return msg`Since ${{ time }}`;
    case "until":
      return msg`Until ${{ time }}`;
    case "around":
      return msg`Until around ${{ time }}`;
  }
}

export const outageTimeText = (cause: OutageCause, format: OutageFormat) =>
  timeText(timeOf(cause.host, cause.standing, format));

export const outageEndKnown = (cause: OutageCause, format: OutageFormat) =>
  timeOf(cause.host, cause.standing, format).type !== "since";

const everyName = (names: ReadonlyArray<string>, { language, resolve }: OutageLanguage) =>
  formatConjunctionList(names, language, resolve);
const anyName = (names: ReadonlyArray<string>, { language, resolve }: OutageLanguage) =>
  formatDisjunctionList(names, language, resolve);

export function outageTitle({ kind, host, names }: OutageNotice, language: OutageLanguage) {
  const provider = everyName(names, language);
  const count = names.length;
  switch (kind) {
    case "sign_in":
      if (host === null) return msg`${{ provider }} is signed out`;
      return count === 0
        ? msg`Sign in at ${{ host }}`
        : msg`${plural(
            { count },
            {
              one: part`${{ provider }} needs a sign-in at ${{ host }}`,
              other: part`${{ provider }} need a sign-in at ${{ host }}`,
            },
          )}`;
    case "billing":
      if (host === null) return msg`${{ provider }} needs a payment`;
      return count === 0
        ? msg`Payment needed at ${{ host }}`
        : msg`${plural(
            { count },
            {
              one: part`${{ provider }} needs a payment at ${{ host }}`,
              other: part`${{ provider }} need a payment at ${{ host }}`,
            },
          )}`;
    case "usage_limit":
      if (host === null) return msg`${{ provider }} is out of usage`;
      return count === 0
        ? msg`Out of usage at ${{ host }}`
        : msg`${plural(
            { count },
            {
              one: part`${{ provider }} is out of usage at ${{ host }}`,
              other: part`${{ provider }} are out of usage at ${{ host }}`,
            },
          )}`;
    case "not_starting":
      return msg`${{ provider }} doesn't start`;
    case "no_usable_login": {
      const either = anyName(names, language);
      if (host === null) return msg`No ${{ provider: either }} login works`;
      return count === 0
        ? msg`No login works at ${{ host }}`
        : msg`No ${{ provider: either }} login works at ${{ host }}`;
    }
  }
}

export const outageExplanation = (kind: ProviderOutageKind) =>
  kind === "no_usable_login"
    ? msg(
        "The endpoint doesn't say why. It can be out of usage, signed out, or pausing after errors.",
      )
    : null;

export const outageCountTitle = (count: number) => msg`${{ count }} can't run`;

export function outageTitleWithMachines(notice: OutageNotice, language: OutageLanguage) {
  const machines = machineNames(notice);
  const { kind } = notice;
  const provider = everyName(notice.names, language);
  if (kind === "no_usable_login" || (notice.host !== null && kind !== "not_starting"))
    return outageTitle(notice, language);
  const [machine] = machines;
  const count = machines.length;
  if (count === 1) {
    switch (kind) {
      case "sign_in":
        return msg`${{ provider }} is signed out on ${{ machine }}`;
      case "billing":
        return msg`${{ provider }} needs a payment on ${{ machine }}`;
      case "usage_limit":
        return msg`${{ provider }} is out of usage on ${{ machine }}`;
      case "not_starting":
        return msg`${{ provider }} doesn't start on ${{ machine }}`;
    }
  }
  switch (kind) {
    case "sign_in":
      return msg`${{ provider }} is signed out on ${{ count }} machines`;
    case "billing":
      return msg`${{ provider }} needs a payment on ${{ count }} machines`;
    case "usage_limit":
      return msg`${{ provider }} is out of usage on ${{ count }} machines`;
    case "not_starting":
      return msg`${{ provider }} doesn't start on ${{ count }} machines`;
  }
}

export function outagePlace(cause: OutageCause, options?: { readonly brief?: boolean }) {
  const machines = machineNames(cause).join(", ");
  const { models, all, some } = outModels(cause.standing);
  if (all) return options?.brief ? machines : msg`All models on ${{ machines }}`;
  if (!some) return machines;
  const count = models.length;
  return msg`${plural(
    { count },
    {
      one: part`${{ model: models[0] }} on ${{ machines }}`,
      other: part`${{ count }} models on ${{ machines }}`,
    },
  )}`;
}

export function outageDetails(cause: OutageCause, format: OutageFormat) {
  const byMachine = new Map<EnvironmentId, StandingOutage[]>();
  for (const standing of cause.standing) {
    const known = byMachine.get(standing.environmentId);
    if (known) known.push(standing);
    else byMachine.set(standing.environmentId, [standing]);
  }
  return [...byMachine].map(([environmentId, standing]) => {
    const { models, some } = outModels(standing);
    return {
      environmentId,
      machine: standing[0]!.machine,
      models: some ? models.join(", ") : null,
      time: timeText(timeOf(cause.host, standing, format)),
    };
  });
}

export const outagesOfProvider = (
  machine: Pick<OutageMachine, "environmentId" | "label">,
  provider: ServerProvider,
): ReadonlyArray<OutageCause> => groupByCause(standingOn(machine, provider));

export function modelOutage(
  provider: ServerProvider | null | undefined,
  slug: string,
): ProviderOutage | null {
  if (!provider?.outages?.length) return null;
  const model = provider.models.find((candidate) => candidate.slug === slug);
  const outages = provider.outages.filter(
    (outage) =>
      outage.model === undefined ||
      outage.model === slug ||
      (model !== undefined && matchesModel(outage, model)),
  );
  return outages.find(({ kind }) => TONES[kind] === "act") ?? outages[0] ?? null;
}

export function singledOutModelTone(
  provider: ServerProvider | null | undefined,
  slug: string,
): OutageTone | null {
  const model = provider?.models.find((candidate) => candidate.slug === slug);
  const tones = (provider?.outages ?? [])
    .filter(
      (outage) => outage.model === slug || (model !== undefined && matchesModel(outage, model)),
    )
    .map(outageTone);
  return tones.includes("act") ? "act" : (tones[0] ?? null);
}

export const outageTone = (outage: ProviderOutage): OutageTone => TONES[outage.kind];

export function providerOutageTone(provider: ServerProvider): OutageTone | null {
  const [first] = provider.outages ?? [];
  if (first === undefined) return null;
  const whole = (provider.outages ?? []).filter(({ model }) => model === undefined);
  const out = provider.models.map(({ slug }) => modelOutage(provider, slug));
  const outages =
    out.length > 0 && out.every((outage) => outage !== null)
      ? out.filter((outage) => outage !== null)
      : whole;
  if (outages.length === 0) return null;
  return outages.some((outage) => outageTone(outage) === "act") ? "act" : "wait";
}

export interface MessageRoute extends ProviderInstances {
  readonly projectId: ProjectId | null;
}

export const messageRoute = (
  instances: ProviderInstances | null | undefined,
  projectId: ProjectId | null,
  startedByUser: boolean,
): MessageRoute | null =>
  instances && startedByUser
    ? { settings: instances.settings, providers: instances.providers, projectId }
    : null;

export function providerForMessage<Provider extends ServerProvider | null | undefined>(
  provider: Provider,
  model: string,
  route: MessageRoute | null,
): Provider | ServerProvider {
  if (!provider || !route) return provider;
  const { instanceId } = userModelSelection({
    ...route,
    selection: { instanceId: provider.instanceId, model },
  });
  return instanceId === provider.instanceId
    ? provider
    : (route.providers.find((candidate) => candidate.instanceId === instanceId) ?? provider);
}

export function providerOutageForMessage(provider: ServerProvider, route: MessageRoute | null) {
  const models = provider.models.length === 0 ? [""] : provider.models.map(({ slug }) => slug);
  const outages = [
    ...new Set(models.map((model) => providerForMessage(provider, model, route))),
  ].map((runsOn) => ({ tone: providerOutageTone(runsOn), label: providerOutageLabel(runsOn) }));
  if (outages.some(({ tone }) => tone === null)) return null;
  const { tone, label } = outages.find((outage) => outage.tone === "act") ?? outages[0]!;
  return tone && label ? { tone, label } : null;
}

export const machineNeedsAction = (providers: ReadonlyArray<ServerProvider>): boolean =>
  providers.some(
    (provider) =>
      provider.enabled && (provider.outages ?? []).some((outage) => outageTone(outage) === "act"),
  );

function outageLabel(kind: ProviderOutageKind, host: string | null) {
  switch (kind) {
    case "sign_in":
      return host === null ? msg("Signed out") : msg("Needs a sign-in");
    case "billing":
      return msg("Needs a payment");
    case "usage_limit":
      return msg("Out of usage");
    case "not_starting":
      return msg("Doesn't start");
    case "no_usable_login":
      return msg("No working login");
    case "key_budget":
      return msg("Key budget used up");
    case "switched_off":
      return msg({ context: "a login someone turned off" })`Switched off`;
  }
}

export function modelOutageLabel(
  provider: ServerProvider,
  outage: ProviderOutage,
  format: OutageFormat,
) {
  const host = endpointHost(provider);
  const time = timeOf(host, [{ provider, outage }], format);
  return time.type === "since" ? outageLabel(outage.kind, host) : timeText(time);
}

export function providerOutageLabel(provider: ServerProvider) {
  const outages = provider.outages ?? [];
  const whole = outages.filter(({ model }) => model === undefined);
  const outage = whole.find((entry) => outageTone(entry) === "act") ?? whole[0];
  if (outage !== undefined) return outageLabel(outage.kind, endpointHost(provider));
  const count = new Set(outages.map(({ model }) => model)).size;
  if (count === 0) return null;
  return msg`${plural(
    { count },
    { one: part`${{ count }} model out`, other: part`${{ count }} models out` },
  )}`;
}

export function outageStatus(
  {
    kind,
    host,
    names,
    standing,
  }: Pick<OutageCause, "kind" | "host" | "names"> & {
    readonly standing: ReadonlyArray<ProviderAndOutage>;
  },
  format: OutageFormat,
) {
  const { models, some } = outModels(standing);
  const { type, time } = timeOf(host, standing, format);
  const count = models.length;
  const model = models[0];
  switch (kind) {
    case "sign_in":
      if (!some)
        return host === null
          ? msg`Signed out since ${{ time }}`
          : msg`Needs a sign-in at ${{ host }}, since ${{ time }}`;
      return host === null
        ? msg`${plural(
            { count },
            {
              one: part`${{ model }} needs a sign-in, since ${{ time }}`,
              other: part`${{ count }} models need a sign-in, since ${{ time }}`,
            },
          )}`
        : msg`${plural(
            { count },
            {
              one: part`${{ model }} needs a sign-in at ${{ host }}, since ${{ time }}`,
              other: part`${{ count }} models need a sign-in at ${{ host }}, since ${{ time }}`,
            },
          )}`;
    case "billing":
      return some
        ? msg`${plural(
            { count },
            {
              one: part`${{ model }} needs a payment, since ${{ time }}`,
              other: part`${{ count }} models need a payment, since ${{ time }}`,
            },
          )}`
        : msg`Needs a payment since ${{ time }}`;
    case "usage_limit":
      switch (type) {
        case "since":
          return some
            ? msg`${plural(
                { count },
                {
                  one: part`${{ model }} is out of usage, since ${{ time }}`,
                  other: part`${{ count }} models are out of usage, since ${{ time }}`,
                },
              )}`
            : msg`Out of usage since ${{ time }}`;
        case "until":
          return some
            ? msg`${plural(
                { count },
                {
                  one: part`${{ model }} is out of usage until ${{ time }}`,
                  other: part`${{ count }} models are out of usage until ${{ time }}`,
                },
              )}`
            : msg`Out of usage until ${{ time }}`;
        case "around":
          return some
            ? msg`${plural(
                { count },
                {
                  one: part`${{ model }} is out of usage until around ${{ time }}`,
                  other: part`${{ count }} models are out of usage until around ${{ time }}`,
                },
              )}`
            : msg`Out of usage until around ${{ time }}`;
      }
    case "not_starting":
      return msg`Doesn't start since ${{ time }}. The last 2 starts failed.`;
    case "no_usable_login": {
      const provider = anyName(names, format);
      if (host === null) return msg`No ${{ provider }} login works, since ${{ time }}`;
      if (names.length === 0)
        return some
          ? msg`${plural(
              { count },
              {
                one: part`No login works at ${{ host }} for ${{ model }}, since ${{ time }}`,
                other: part`No login works at ${{ host }} for ${{ count }} models, since ${{ time }}`,
              },
            )}`
          : msg`No login works at ${{ host }}, since ${{ time }}`;
      return some
        ? msg`${plural(
            { count },
            {
              one: part`No ${{ provider }} login works at ${{ host }} for ${{ model }}, since ${{ time }}`,
              other: part`No ${{ provider }} login works at ${{ host }} for ${{ count }} models, since ${{ time }}`,
            },
          )}`
        : msg`No ${{ provider }} login works at ${{ host }}, since ${{ time }}`;
    }
    case "key_budget":
      switch (type) {
        case "since":
          return some
            ? msg`${plural(
                { count },
                {
                  one: part`This key's budget for ${{ model }} is used up since ${{ time }}`,
                  other: part`This key's budget for ${{ count }} models is used up since ${{ time }}`,
                },
              )}`
            : msg`This key's budget is used up since ${{ time }}`;
        case "until":
          return some
            ? msg`${plural(
                { count },
                {
                  one: part`This key's budget for ${{ model }} is used up. Opens again ${{ time }}`,
                  other: part`This key's budget for ${{ count }} models is used up. Opens again ${{ time }}`,
                },
              )}`
            : msg`This key's budget is used up. Opens again ${{ time }}`;
        case "around":
          return some
            ? msg`${plural(
                { count },
                {
                  one: part`This key's budget for ${{ model }} is used up. Opens again around ${{ time }}`,
                  other: part`This key's budget for ${{ count }} models is used up. Opens again around ${{ time }}`,
                },
              )}`
            : msg`This key's budget is used up. Opens again around ${{ time }}`;
      }
    case "switched_off":
      return host === null ? msg("Login switched off") : msg`Login switched off at ${{ host }}`;
  }
}

export function threadOutageText(
  target: {
    readonly provider: ServerProvider;
    readonly machine: string;
    readonly outage: ProviderOutage;
  },
  format: OutageFormat,
) {
  const { provider, machine, outage } = target;
  if (outage.kind === "sign_in" && outage.model === undefined && endpointHost(provider) === null) {
    return msg`${{ provider: resolveProviderInstanceDisplayName(provider) }} is signed out on ${{ machine }} since ${{ time: outageMoment(outage.since, format) }}`;
  }
  return outageStatus(
    { ...causeOf({ provider, outage }), standing: [{ provider, outage }] },
    format,
  );
}

export function sameOutageMachines(
  left: ReadonlyArray<OutageMachine>,
  right: ReadonlyArray<OutageMachine>,
): boolean {
  return (
    left.length === right.length &&
    left.every((machine, index) => {
      const other = right[index]!;
      return (
        machine.environmentId === other.environmentId &&
        machine.label === other.label &&
        machine.connected === other.connected &&
        machine.gatewayLogins === other.gatewayLogins &&
        machine.providers.length === other.providers.length &&
        machine.providers.every((provider, at) => provider === other.providers[at])
      );
    })
  );
}
