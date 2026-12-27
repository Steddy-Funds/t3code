import {
  DEFAULT_SERVER_SETTINGS,
  GatewayKeyName,
  type ModelSelection,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  ProviderOutage,
  type RunAttemptId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderUsageWindow,
  type ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  type UsageReport,
  usageProbeTime,
  usageReports,
  workspaceUsage,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Quiescence from "@t3tools/shared/Quiescence";
import {
  antigravityModelsShareQuota,
  antigravityWindowLimitsModel,
  exhaustedUsageWindow,
  planUsageWindows,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import {
  budgetResumeOrder,
  compareBudgetResumes,
  inBudgetOrder,
  type BudgetResumeOrder,
} from "../budget/budgetPolicy.ts";
import { GatewayKeyBudget } from "../gatewayBudget/GatewayKeyBudget.ts";
import { accessOnKey, type GatewayKeyChoice, GatewayKeys } from "../gatewayBudget/GatewayKeys.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { outagesOnKey } from "../provider/outagesOnKey.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import type { EffectOutboxError } from "./EffectOutbox.ts";
import {
  type Ask,
  EVERY_MODEL,
  failureOut,
  failureResetsAt,
  isLimit,
  isOut,
  type LookAnswer,
  lookAnswer,
  type Out,
  toProviderOutage,
  withoutNews,
} from "./ModelOutages.ts";

// A provider accepts a turn before it sends the first retry. Count recent launches
// beyond that receipt, but never hold a permit for the lifetime of a waiting parent.
const OBSERVATION_MS = 30_000;
const MAX_RECOVERY_WINDOW = 24;
const BACKOFF_MS = 2_000;
// How long a custom endpoint's limit is believed before T3 asks it again, doubled per refusal.
const ASK_MS = 60_000;
const MAX_ASK_MS = 15 * 60_000;
// Each one runs the provider's CLI, so few at a time over all logins.
const MAX_ASKS = 2;
const LOOK_TIMEOUT_MS = 60_000;
const START_WAITS_FOR_LOOK_MS = 20_000;
const KEYS_ASKED_AGAIN_MS = 60_000;
const FRESH_LOOK_MS = 60_000;

type Pressure =
  | { readonly phase: "healthy" }
  | {
      readonly phase: "probing" | "recovering";
      readonly limit: number;
      readonly nextAt: number;
      readonly blockedUntil: number;
      readonly reducedAt: number;
    };

type FailureItem = Pick<
  Extract<OrchestrationV2TurnItem, { type: "error" }>,
  "id" | "providerThreadId" | "startedAt" | "status" | "retry" | "failure" | "updatedAt"
>;

const pressureCodes = new Set([
  "serverOverloaded",
  "429",
  "api_error_529",
  "overloaded",
  "rate_limit",
]);

export type StartBlock = readonly [
  instanceId: ProviderInstanceId,
  model: string | null,
  gatewayKey: GatewayKeyName | null,
];

type LimitSignal =
  | FailureItem
  | {
      readonly resetAt: string | null;
      readonly updatedAt: DateTime.Utc;
      readonly model: string;
      readonly gatewayKey?: GatewayKeyName | undefined;
    };

function retryAt(item: LimitSignal, rateLimited: boolean, timedRetries?: Map<string, number>) {
  if ("resetAt" in item) {
    const at = DateTime.toEpochMillis(item.updatedAt);
    return { at, reset: item.resetAt ? Date.parse(item.resetAt) : 0, until: at };
  }
  // A Codex continuation's failed retry row and terminal can have different
  // native turn IDs. The provider thread and retry start survive both.
  const key =
    item.providerThreadId && item.startedAt
      ? `${item.providerThreadId}\0${DateTime.toEpochMillis(item.startedAt)}`
      : item.id;
  if (item.status !== "failed") timedRetries?.delete(key);
  if (item.status !== "failed" && !(item.status === "running" && item.retry)) return;
  const { failure } = item;
  if (
    !rateLimited &&
    failure.class !== "usage_limit" &&
    !pressureCodes.has(failure.code ?? "") &&
    !/\b(?:HTTP(?: status)?[: ]+429|429 Too Many Requests|rate limit exceeded)\b/i.test(
      failure.message,
    )
  )
    return;
  const at = DateTime.toEpochMillis(item.updatedAt);
  const reset = failure.resetAt == null ? 0 : Date.parse(failure.resetAt);
  // A terminal can retain a retry for an unrelated error. Only suppress the
  // fallback if this run already applied the same retry's pressure deadline.
  if (item.retry?.retryDelayMs != null) {
    if (item.status === "running") {
      timedRetries?.set(key, item.retry.attempt);
      return { at, reset, until: at + item.retry.retryDelayMs };
    }
    if (timedRetries?.get(key) === item.retry.attempt) return { at, reset, until: at };
  }
  return { at, reset, until: reset > at ? at : at + BACKOFF_MS };
}

const askDelay = (tries: number) => Math.min(MAX_ASK_MS, ASK_MS * 2 ** tries);

function transition(
  state: Pressure,
  now: number,
  event:
    | { type: "probe" }
    | { type: "limited"; until: number; recent: number }
    | { type: "quota-opened" }
    | { type: "launch" }
    | { type: "success"; launchedAt: number },
): Pressure {
  if (event.type === "probe")
    return state.phase === "healthy"
      ? { phase: "probing", limit: 1, reducedAt: now, blockedUntil: now, nextAt: now }
      : state;
  if (event.type === "limited") {
    const limit = state.phase === "healthy" ? MAX_RECOVERY_WINDOW : state.limit;
    const blockedUntil = state.phase === "healthy" ? 0 : state.blockedUntil;
    const until = Math.max(blockedUntil, event.until);
    const reduce = state.phase === "healthy" || now - state.reducedAt >= OBSERVATION_MS;
    return {
      phase: "recovering",
      // Discount the refused start and reserve a foreground request. Concurrent
      // reports in the same observation window only extend the deadline.
      limit: reduce ? Math.max(1, Math.min(limit - 1, event.recent - 2)) : limit,
      reducedAt: reduce ? now : state.reducedAt,
      blockedUntil: until,
      nextAt: Math.max(until, state.phase === "healthy" ? 0 : state.nextAt),
    };
  }
  if (state.phase === "healthy") return state;
  if (event.type === "quota-opened")
    return state.phase === "probing"
      ? { phase: "healthy" }
      : { ...state, blockedUntil: Math.max(now, state.blockedUntil) };
  if (event.type === "launch")
    return { ...state, nextAt: now + Math.ceil(BACKOFF_MS / state.limit) };
  if (event.launchedAt < state.blockedUntil) return state;
  return state.limit >= MAX_RECOVERY_WINDOW - 1
    ? { phase: "healthy" }
    : { ...state, limit: state.limit + 1 };
}

export class DelegateStartRefused extends Schema.TaggedError<DelegateStartRefused>()(
  "DelegateStartRefused",
  { outage: ProviderOutage },
) {}

export interface LaunchSlot {
  readonly release: Effect.Effect<unknown>;
  readonly capacity: number;
  readonly setResendWaiting?: (waiting: boolean) => Effect.Effect<void, EffectOutboxError>;
  /** Hears until when a provider's limit holds the start, and null once it no longer does. */
  readonly setLimitedUntil?: (until: number | null) => Effect.Effect<void>;
  readonly waitsForBudgetOnly?: boolean;
  readonly resumesBudget?: boolean;
  readonly readBudgetOrder?: Effect.Effect<BudgetResumeOrder>;
  readonly readGatewayKey?: Effect.Effect<GatewayKeyName>;
}

interface Job {
  readonly checkout: string | undefined;
  readonly instanceId: ProviderInstanceId;
  gatewayKey: GatewayKeyName;
  readonly model: string | undefined;
  readonly options: ModelSelection["options"];
  account: Account;
  readonly attemptId: RunAttemptId;
  readonly slot: LaunchSlot;
  readonly parent: ThreadId;
  readonly arrival: number;
  parentTurn: number;
  grantOrder?: number;
  budgetOrder?: BudgetResumeOrder | null;
  ready: Deferred.Deferred<void, DelegateStartRefused>;
  /** Until when a limit holds it, as last sent to `limits`. */
  limitedUntil: number | null;
  readonly limits: Queue.Queue<number | null>;
}
interface QuotaHold {
  readonly model?: string | Pick<ServerProviderUsageWindow, "id" | "modelIds">;
  readonly probeUntil?: number;
  readonly candidateUntil?: number;
  readonly auth: ServerProvider["auth"] | undefined;
  readonly at: number;
  readonly reset: number;
  /** The provider's own usage report names the window, so only its next report lifts the hold. */
  readonly reported?: true;
}

function quotaDeadline(hold: QuotaHold | undefined) {
  return Math.max(hold?.probeUntil ?? 0, hold?.reset ?? 0);
}

function loginChanged(previous: ServerProvider["auth"], auth: ServerProvider["auth"]) {
  return (
    auth.status === "authenticated" &&
    ((auth.type && previous.type && auth.type !== previous.type) ||
      auth.endpoint !== previous.endpoint ||
      (auth.email && previous.email && auth.email !== previous.email) ||
      (auth.profileId && previous.profileId && auth.profileId !== previous.profileId) ||
      (auth.workspaceId && previous.workspaceId && auth.workspaceId !== previous.workspaceId))
  );
}

function checkedAt(provider: UsageReport) {
  const probe = provider.partial ? 0 : Date.parse(usageProbeTime(provider, "workspace") ?? "") || 0;
  if (provider.driver === "codex" && provider.auth.workspaceId && provider.usageLimits)
    return probe;
  return Math.max(Date.parse(provider.checkedAt), probe);
}

const CLAUDE_RETRY_WITHOUT_REASON = "api_error_503";
const isEndpoint = (auth: ServerProvider["auth"] | undefined) =>
  auth?.endpoint !== undefined || auth?.type === "customEndpoint";

function holdByModel(account: Account) {
  if (account.models) return;
  account.models = new Map();
  const out = account.outs.get(EVERY_MODEL);
  if (!out) return;
  account.outs.delete(EVERY_MODEL);
  account.outs.set(out.ask.model, out);
}

const lookEpoch = ({ lookEpochs }: Account, model: string) =>
  (lookEpochs.get(EVERY_MODEL) ?? 0) + (lookEpochs.get(model) ?? 0);

function outdateLooks({ lookEpochs }: Account, scope: string) {
  lookEpochs.set(scope, (lookEpochs.get(scope) ?? 0) + 1);
}

function forgetLogin(account: Account) {
  // Only unaccepted starts still occupy a worker. Accepted attempts are
  // observation samples for the previous login.
  for (const [id, launch] of account.launches) {
    if (launch.acceptedAt !== undefined) account.launches.delete(id);
    else launch.phase = "stale";
  }
  // Startup candidates need a check of the current login, even if the cached login changed.
  if (account.quota?.candidateUntil === undefined) delete account.quota;
  account.modelResets.clear();
  account.outs.clear();
  account.answers.clear();
  account.looks.clear();
  outdateLooks(account, EVERY_MODEL);
  delete account.models;
  if (account.pressure.phase !== "probing") account.pressure = { phase: "healthy" };
}

function updateLogin(account: Account, report: UsageReport) {
  const { auth } = report;
  const at = checkedAt(report);
  const previous = account.login;
  if (previous && at <= previous.at) return;
  if (isEndpoint(auth)) holdByModel(account);
  if (auth.status !== "authenticated") return;
  const switched = previous
    ? loginChanged(previous.auth, auth)
    : account.models !== undefined && !isEndpoint(auth);
  if (switched) forgetLogin(account);
  // A failed allowance probe can still confirm the email but omit the workspace.
  account.login = { auth: switched ? auth : { ...previous?.auth, ...auth }, at };
  if (isEndpoint(account.login.auth)) holdByModel(account);
}

const isGooglePlan = ({ driver, auth }: Pick<ServerProvider, "driver" | "auth">) =>
  driver === "antigravity" && auth.type?.startsWith("oauth-") === true;

function quotaShared({ models }: ServerProvider, model: string) {
  const slugs = models.map(({ slug }) => slug);
  return { id: model, modelIds: slugs.filter((slug) => antigravityModelsShareQuota(slug, model)) };
}

function lastUsedUp(windows: readonly ServerProviderUsageWindow[], now: number) {
  const endOf = ({ resetsAt }: ServerProviderUsageWindow) => Date.parse(resetsAt ?? "");
  return windows
    .filter((window) => window.usedPercent >= 100 && !(endOf(window) <= now))
    .toSorted((a, b) => (endOf(b) || 0) - (endOf(a) || 0))[0];
}

function limitingWindow(provider: UsageReport, model: QuotaHold["model"], now: number) {
  if (model === undefined) return exhaustedUsageWindow(provider, now, null);
  const windows = provider.usageLimits?.windows ?? [];
  if (isGooglePlan(provider)) {
    const refused = typeof model === "string" ? model : model.id;
    const metering = windows.filter((window) => antigravityWindowLimitsModel(window, refused));
    return lastUsedUp(metering, now) ?? metering[0];
  }
  return windows.find((candidate) =>
    typeof model === "string"
      ? !windowLimitsModel(candidate, null) && windowLimitsModel(candidate, model)
      : candidate.id === model.id,
  );
}

/** Claude sends the full window first and the refusal just after, so that report is the older one. */
function isReported(
  { model, reset }: Pick<QuotaHold, "model" | "reset">,
  reports: readonly UsageReport[],
  now: number,
) {
  return reports.some((report) => {
    const windows =
      model === undefined
        ? planUsageWindows(report.driver, report.usageLimits?.windows ?? []).filter(
            (window) => !window.modelIds && !window.providerIds && windowLimitsModel(window, null),
          )
        : [limitingWindow(report, model, now)];
    return windows.some(
      (window) =>
        (window?.usedPercent ?? 0) >= 100 &&
        Math.abs(Date.parse(window?.resetsAt ?? "") - reset) < 60_000,
    );
  });
}

function reconcileQuota(
  hold: QuotaHold,
  reports: readonly UsageReport[],
  now: number,
): QuotaHold | undefined {
  const { model } = hold;
  let next: QuotaHold | undefined = hold;
  let confirmedAt = hold.at;
  for (const provider of reports) {
    const { auth, usageLimits } = provider;
    if (hold.auth && checkedAt(provider) > hold.at && loginChanged(hold.auth, auth)) return;
    if (!usageLimits || Date.parse(usageLimits.checkedAt) <= hold.at) continue;
    // A subscription check cannot confirm a stored limit for an API key.
    if (
      hold.candidateUntil !== undefined &&
      auth.type === "apiKey" &&
      auth.status === "authenticated" &&
      usageLimits.unavailable?.reason === "unsupported"
    )
      return;
    const workspace =
      typeof model !== "string" &&
      provider.driver === "opencode" &&
      usageLimits.credentialFingerprint?.startsWith("workspace:");
    if (!workspace && !usageLimits.windows.length) continue;
    const confirmed =
      !provider.partial &&
      (!usageLimits.unavailable || (workspace && usageLimits.unavailable.reason === "unsupported"));
    const window = limitingWindow(provider, model, now);
    // A workspace lists its Go plan and all budgets. A gateway needs an explicit refill.
    if (model !== undefined && !window && !workspace) continue;
    if (confirmed) confirmedAt = Date.parse(usageLimits.checkedAt);
    const reset = Date.parse(window?.resetsAt ?? "");
    if (!window || window.usedPercent < 100 || reset <= now) {
      if (confirmed) next = undefined;
      continue;
    }
    if (!Number.isFinite(reset) || (!confirmed && reset <= (next?.reset ?? 0))) continue;
    next = {
      at: confirmedAt,
      auth,
      reset,
      reported: true,
      ...(model !== undefined && {
        model: typeof model === "object" && model.id === window.id ? window : model,
      }),
    };
  }
  return next;
}

interface EndpointModel {
  refusedAt: number;
  /** It answered since, so the hold on the login no longer holds it. */
  serves: boolean;
  /** When to ask next whether it serves. */
  askAt: number;
  tries: number;
  /** A sub-agent was refused although the model had answered. No answer counts before this. */
  trustedAt: number;
}

interface Account {
  login?: { auth: ServerProvider["auth"]; at: number };
  quota?: QuotaHold;
  /**
   * When the last limit was seen. Only what started later shows that it is over. On a custom
   * endpoint, when the hold began.
   */
  limitedAt: number;
  /**
   * Set for a custom endpoint, which can serve one model while it refuses another. The usage it
   * reports can be that of one account behind it, so it holds nothing there.
   */
  models?: Map<string, EndpointModel>;
  pressure: Pressure;
  readonly modelResets: Map<string, QuotaHold>;
  readonly outs: Map<string, Out>;
  readonly answers: Map<string, number>;
  readonly looks: Map<string, number>;
  readonly looking: Map<string, Deferred.Deferred<void>>;
  limitMessage?: string | undefined;
  readonly lookEpochs: Map<string, number>;
  readonly pending: Set<Job>;
  readonly launches: Map<
    RunAttemptId,
    {
      launchedAt: number;
      acceptedAt?: number;
      phase: "granted" | "starting" | "stale";
      checkout: string | undefined;
    }
  >;
}

// OpenCode routes provider/model names to separate upstream credentials.
// Its Console usage snapshot cannot lift another provider's deadline.
const isOpenCode = (key: string) => key.startsWith("opencode:");

function launchKey(binding: string, model: string | undefined) {
  if (!isOpenCode(binding) || !model?.includes("/")) return binding;
  const upstream = model.slice(0, model.indexOf("/"));
  return upstream === "opencode" ? binding : `${binding}\0${upstream}`;
}

type OtherKeyChoice = Exclude<GatewayKeyChoice, { readonly name: "own" }>;
const isSameKey = (a: OtherKeyChoice, b: OtherKeyChoice) =>
  a.url === b.url && Redacted.value(a.key) === Redacted.value(b.key);

const OTHER_KEYS = ["user", "spare"] as const satisfies ReadonlyArray<GatewayKeyName>;
const KEY_NAMES = ["own", ...OTHER_KEYS] as const satisfies ReadonlyArray<GatewayKeyName>;

const onKey = (binding: string, gatewayKey: GatewayKeyName) =>
  gatewayKey === "own" || isOpenCode(binding) ? binding : `${binding}\0${gatewayKey}`;

const bindingOf = (key: string, gatewayKey: GatewayKeyName) =>
  gatewayKey === "own" ? key : key.slice(0, -`\0${gatewayKey}`.length);

const onEachKey = (binding: string) =>
  isOpenCode(binding) ? [binding] : KEY_NAMES.map((gatewayKey) => onKey(binding, gatewayKey));

const isPerModel = (account: Account, key: string) =>
  account.models !== undefined || isOpenCode(key);

const scopeOf = (account: Account, key: string, model: string) =>
  isPerModel(account, key) ? model : EVERY_MODEL;

function openCodePools(instanceId: ProviderInstanceId, window: ServerProviderUsageWindow) {
  const models = window.modelIds ?? window.providerIds?.map((id) => `${id}/`) ?? ["opencode-go/"];
  return new Set(models.map((model) => launchKey(`opencode:\0${instanceId}`, model)));
}

function recentLaunches(account: Account) {
  return account.launches
    .values()
    .reduce((n, launch) => (launch.phase === "starting" ? n + 1 : n), 0);
}

function limit(account: Account, now: number, until = now) {
  account.pressure = transition(account.pressure, now, {
    type: "limited",
    until,
    recent: recentLaunches(account),
  });
}

function holdsModel(id: string, { model: window }: QuotaHold, model: string) {
  return (
    id === model ||
    (typeof window === "object" &&
      (window.modelIds?.includes(model) ?? windowLimitsModel(window, model)))
  );
}

function modelBlocked({ modelResets }: Account, model: string | undefined) {
  return model && modelResets.entries().some(([id, hold]) => holdsModel(id, hold, model));
}

function outFor({ outs }: Account, model: string | undefined) {
  const found = [model ? outs.get(model) : undefined, outs.get(EVERY_MODEL)];
  return found.find(isOut) ?? found.find((out) => out !== undefined);
}

const isOverLimit = ({ kind, resetsAt }: Pick<Out, "kind" | "resetsAt">, now: number) =>
  isLimit(kind) && resetsAt !== undefined && resetsAt <= now;

function outBlocking(account: Account, model: string | undefined, now: number) {
  const out = outFor(account, model);
  if (!isOut(out)) return undefined;
  if (out.standing === "byRuns" && !(isLimit(out.kind) && out.resetsAt)) return undefined;
  return isOverLimit(out, now) ? undefined : out;
}

function isHeld(account: Account, model: string | undefined, now: number) {
  const { quota, models } = account;
  const serves = model !== undefined && models?.get(model)?.serves;
  const out = outBlocking(account, model, now);
  return (
    (quotaDeadline(quota) > now && !serves) ||
    modelBlocked(account, model) ||
    (out !== undefined && isLimit(out.kind))
  );
}

function outEnding(account: Account, model: string | undefined, now: number) {
  const out = outBlocking(account, model, now);
  return out && !isLimit(out.kind) ? out : undefined;
}

const isFresh = (at: number | undefined, now: number) =>
  at !== undefined && now - at < FRESH_LOOK_MS;

const heardLately = ({ answers, looks }: Account, model: string, now: number) =>
  isFresh(answers.get(model), now) || isFresh(looks.get(model), now);

const heardUntil = ({ answers, looks }: Account) =>
  Math.max(0, ...answers.values(), ...looks.values()) + FRESH_LOOK_MS;

const isBlocked = (account: Account, model: string | undefined, now: number) =>
  isHeld(account, model, now) || outEnding(account, model, now) !== undefined;

const budgetHolds = (account: Account, model: string | undefined, now: number) =>
  outBlocking(account, model, now)?.kind === "key_budget";

const isJobBlocked = (
  account: Account,
  { model, slot }: Pick<Job, "model" | "slot">,
  now: number,
) => (slot.waitsForBudgetOnly ? budgetHolds(account, model, now) : isBlocked(account, model, now));

const isPastTheGate = (
  account: Account,
  { model, slot }: Pick<Job, "model" | "slot">,
  now: number,
) =>
  slot.waitsForBudgetOnly === true &&
  !budgetHolds(account, model, now) &&
  isBlocked(account, model, now);

function endpointModel({ models, limitedAt }: Account, model: string, now: number) {
  const known = models?.get(model);
  if (known) return known;
  const askAt = Math.max(now, limitedAt + ASK_MS);
  const fresh = { serves: false, tries: 0, trustedAt: 0 };
  const state: EndpointModel = { ...fresh, refusedAt: limitedAt, askAt };
  models?.set(model, state);
  return state;
}

/** Notes a refusal by a custom endpoint, before the hold it brings to the login or the model. */
function refuse(
  account: Account,
  { model, isDelegated }: { readonly model?: string; readonly isDelegated?: boolean },
  now: number,
  holdsLogin: boolean,
) {
  if (model === undefined || (holdsLogin && !account.quota?.reset)) {
    // What was known before this hold says nothing about it.
    account.limitedAt = now;
    account.models = new Map();
  }
  if (model === undefined) return;
  const known = account.models?.get(model);
  const state = endpointModel(account, model, now);
  state.refusedAt = now;
  if (known?.serves) {
    if (isDelegated) state.tries++;
    state.askAt = now + askDelay(state.tries);
    if (isDelegated) state.trustedAt = state.askAt;
  }
  // Refusals of other turns don't put off a question that is due.
  else if (!known) state.askAt = now + ASK_MS;
  state.serves = false;
}

/**
 * The model answered a request that started after the last limit, so what a refusal said is over:
 * for the login, or on a custom endpoint for this model alone. On a login, a window in the
 * provider's own report stays: paid extra usage can answer meanwhile.
 */
function lift(account: Account, model: string, startedAt: number, now: number) {
  const { quota, modelResets, models } = account;
  const state = models && endpointModel(account, model, now);
  if (startedAt <= (state?.refusedAt ?? account.limitedAt) || now < (state?.trustedAt ?? 0)) return;
  const wasHeld = isHeld(account, model, now);
  if (state) state.serves = true;
  else if (quota?.reset && !quota.reported) delete account.quota;
  for (const [id, hold] of modelResets)
    if ((models || !hold.reported) && holdsModel(id, hold, model)) modelResets.delete(id);
  if (wasHeld) limit(account, now);
}

const stopsEveryKey = ({ kind }: Pick<Out, "kind">) => kind !== "key_budget";

function endOutages(account: Account, model: string, startedAt: number, now: number) {
  if (now < (account.models?.get(model)?.trustedAt ?? 0)) return false;
  account.answers.set(model, now);
  let endedForEveryKey = false;
  for (const key of [model, EVERY_MODEL]) {
    const out = account.outs.get(key);
    if (!out || startedAt <= out.refusedAt) continue;
    account.outs.delete(key);
    endedForEveryKey ||= isOut(out) && stopsEveryKey(out);
  }
  return endedForEveryKey;
}

function lookAfresh(account: Account, scope: string, now: number) {
  outdateLooks(account, scope);
  const isMeant = (model: string) => scope === EVERY_MODEL || scope === model;
  for (const [model, out] of account.outs) {
    if (!isMeant(model)) continue;
    out.nextAt = Math.min(out.nextAt, now);
    out.lookedAt = -Infinity;
  }
  for (const [model, state] of account.models ?? []) {
    if (!isMeant(model)) continue;
    state.askAt = Math.min(state.askAt, now);
    state.trustedAt = 0;
  }
}

function endUsageLimits({ models, outs }: Account, covers: (model: string) => boolean) {
  if (models) return;
  for (const [model, { kind }] of outs)
    if (kind === "usage_limit" && covers(model)) outs.delete(model);
}

function scheduleLook(account: Account, model: string, now: number) {
  const state = account.models?.get(model);
  const out = outFor(account, model);
  const next = now + askDelay(Math.max(state?.tries ?? 0, out?.tries ?? 0));
  if (state) state.askAt = next;
  if (isOut(out)) out.nextAt = out.resetsAt! > now ? Math.min(next, out.resetsAt!) : next;
}

/** Until when a limit holds this start, or when its endpoint is asked. */
function limitedUntil(account: Account, model: string | undefined, now: number) {
  if (!isHeld(account, model, now)) return null;
  const { quota, modelResets, models } = account;
  const resets = [...modelResets].flatMap(([id, hold]) =>
    model && holdsModel(id, hold, model) ? [hold.reset] : [],
  );
  const out = outBlocking(account, model, now);
  if (out?.kind === "key_budget" && out.resetsAt !== undefined && out.resetsAt > now)
    return out.resetsAt;
  const end = Math.max(quotaDeadline(quota), out?.resetsAt ?? 0, ...resets);
  const until = end > now ? end : (out?.nextAt ?? Infinity);
  return models && model ? Math.min(until, endpointModel(account, model, now).askAt) : until;
}

function firstBudgetOrder(account: Account, waiting: ReadonlySet<string>, now: number) {
  let first: BudgetResumeOrder | undefined;
  for (const job of account.pending) {
    if (
      !job.budgetOrder ||
      (job.checkout && waiting.has(job.checkout)) ||
      isJobBlocked(account, job, now)
    )
      continue;
    if (!first || compareBudgetResumes(job.budgetOrder, first) < 0) first = job.budgetOrder;
  }
  return first;
}

function nextJob(account: Account, waiting: ReadonlySet<string>, now: number) {
  // Siblings can inherit different rotation positions when two login queues merge.
  const firstOrder = firstBudgetOrder(account, waiting, now);
  const heads = new Map<ThreadId, Job>();
  let retry: Job | undefined;
  for (const job of account.pending) {
    if (job.checkout && waiting.has(job.checkout)) continue;
    if (isJobBlocked(account, job, now)) continue;
    if (firstOrder && job.budgetOrder && compareBudgetResumes(job.budgetOrder, firstOrder) > 0)
      continue;
    if (job.grantOrder !== undefined) {
      if (job.grantOrder < (retry?.grantOrder ?? Infinity)) retry = job;
      continue;
    }
    const first = heads.get(job.parent);
    if (!first || job.arrival < first.arrival) heads.set(job.parent, job);
  }
  if (retry) return retry;
  let selected: Job | undefined;
  for (const job of heads.values()) {
    if (!selected || job.parentTurn < selected.parentTurn) selected = job;
  }
  return selected;
}

export class DelegateLaunches extends Context.Service<
  DelegateLaunches,
  {
    readonly quotaBlocks: Effect.Effect<ReadonlyArray<StartBlock>>;
    readonly budgetBlocks: Effect.Effect<ReadonlyArray<StartBlock>>;
    readonly isBudgetClosed: (
      instanceId: ProviderInstanceId,
      model: string,
      gatewayKey?: GatewayKeyName,
    ) => Effect.Effect<boolean>;
    readonly acquire: (
      instanceId: ProviderInstanceId,
      parent: ThreadId,
      attemptId: RunAttemptId,
      slot: LaunchSlot,
      model?: string,
      checkout?: string,
      options?: ModelSelection["options"],
    ) => Effect.Effect<
      {
        valid: (sessionsKey: GatewayKeyName) => Effect.Effect<boolean>;
        retry: Effect.Effect<void, EffectOutboxError | DelegateStartRefused>;
      },
      EffectOutboxError | DelegateStartRefused,
      Scope.Scope
    >;
    readonly accepted: (
      attemptId: RunAttemptId,
      instanceId?: ProviderInstanceId,
    ) => Effect.Effect<void>;
    readonly startFailed: (failed: {
      readonly instanceId: ProviderInstanceId;
      readonly threadId: ThreadId;
      readonly model: string;
      readonly options?: ModelSelection["options"];
      readonly failure: OrchestrationV2ProviderFailure;
      readonly gatewayKey?: GatewayKeyName | undefined;
    }) => Effect.Effect<void>;
    readonly check: (
      instanceId: ProviderInstanceId,
      model: string,
      options?: ModelSelection["options"],
      gatewayKey?: GatewayKeyName,
    ) => Effect.Effect<ProviderOutage | undefined>;
    readonly observe: (
      instanceId: ProviderInstanceId,
      item: LimitSignal,
      context?: {
        readonly timedRetries: Map<string, number>;
        readonly isUsageLoginCurrent?:
          | ((retryLogin?: ServerProvider["auth"]) => boolean)
          | undefined;
        readonly model?: string;
        readonly options?: ModelSelection["options"];
        readonly gatewayKey?: GatewayKeyName | undefined;
        /** The turn is a sub-agent's. */
        readonly isDelegated?: boolean;
        readonly isProviderSubagent?: boolean;
        readonly rateLimited?: boolean;
        readonly modelCooldown?:
          | {
              model: string;
              resetAt: string | null;
              windowId?: string | undefined;
              accountResetAt?: string | null | undefined;
            }
          | undefined;
      },
    ) => Effect.Effect<void>;
    readonly lookNow: (
      instanceId: ProviderInstanceId,
      model?: string,
    ) => Effect.Effect<ReadonlyArray<ProviderOutage>>;
    /** `answered` describes the turn when the provider's model answered it. */
    readonly finish: (
      attemptId: RunAttemptId,
      succeeded: boolean,
      answered?: {
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
        readonly startedAt: number;
        readonly gatewayKey?: GatewayKeyName | undefined;
        /** It is a sub-agent's. */
        readonly isDelegated?: boolean;
      },
    ) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegateLaunches") {}

const make = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const settings = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  const usageLimitResets = yield* UsageLimitResetFallback;
  const keyBudgets = yield* GatewayKeyBudget;
  const gatewayKeys = yield* GatewayKeys;
  const layerScope = yield* Effect.scope;
  const lookPermits = yield* Semaphore.make(MAX_ASKS);
  const accounts = new Map<string, Account>();
  const startFailures = new Map<ProviderInstanceId, Out & { readonly threads: Set<ThreadId> }>();
  const authStatuses = new Map<ProviderInstanceId, ServerProvider["auth"]["status"]>();
  let published: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ProviderOutage>> = new Map();
  const knownAccounts = new WeakMap<ProviderInstance, string>();
  const endpointKeys = new Set<string>();
  const wake = yield* Queue.sliding<void>(1);
  const quiescence = yield* Quiescence.Quiescence;
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
  const instanceKey = (id: ProviderInstanceId) => `instance:\0${id}`;
  const noteEndpoint = (binding: string, auth: ServerProvider["auth"] | undefined) => {
    for (const key of onEachKey(binding)) {
      if (isEndpoint(auth)) {
        endpointKeys.add(key);
        const account = accounts.get(key);
        if (account) holdByModel(account);
      } else if (auth?.status === "authenticated") endpointKeys.delete(key);
    }
  };
  const otherKeys = new Map<string, OtherKeyChoice | "not read yet">();
  const keyReads = new Map<string, Deferred.Deferred<void>>();
  const keyNews = yield* Queue.sliding<void>(1);
  const otherKeyId = (instanceId: ProviderInstanceId, name: GatewayKeyName) =>
    `${instanceId}\0${name}`;
  const knownChoice = (
    instanceId: ProviderInstanceId,
    name: GatewayKeyName,
  ): GatewayKeyChoice | undefined => {
    if (name === "own") return { name };
    const known = otherKeys.get(otherKeyId(instanceId, name));
    return known === "not read yet" ? undefined : known;
  };
  const canAskFor = ({ instanceId, gatewayKey }: Pick<Ask, "instanceId" | "gatewayKey">) =>
    knownChoice(instanceId, gatewayKey) !== undefined;
  const noticeKey = (instanceId: ProviderInstanceId, name: GatewayKeyName) =>
    Effect.when(
      Queue.offer(keyNews, undefined),
      Effect.sync(() => name !== "own" && !otherKeys.has(otherKeyId(instanceId, name))),
    );
  const namesByKey = (instanceId: ProviderInstanceId) =>
    Map.groupBy(KEY_NAMES, (name) => (otherKeys.has(otherKeyId(instanceId, name)) ? name : "own"));
  const accountKey = Effect.fn("DelegateLaunches.accountKey")(function* (
    id: ProviderInstanceId,
    cached?: ServerProvider,
  ) {
    const instance = yield* instances.getInstance(id);
    const binding = instance?.auth?.credentialBinding;
    const individual = instanceKey(id);
    if (instance?.driverKind === "opencode") return { key: `opencode:\0${id}`, provider: cached };
    if (!instance || !binding) {
      noteEndpoint(individual, cached?.auth);
      return { key: individual, provider: cached };
    }
    const shared = `binding:\0${instance.driverKind}\0${binding.owner}\0${instance.usageLimitKey ?? binding.key}`;
    if (binding.owner === "t3")
      return { key: shared, provider: cached ?? (yield* instance.snapshot.getSnapshot) };
    // The driver can confirm a new login before registry enrichment finishes.
    const provider = yield* instance.snapshot.getSnapshot;
    const known = knownAccounts.get(instance);
    let { auth } = provider;
    // A failed probe omits the auth type. Keep the last known override for
    // this instance so a missing API key classification cannot bypass a retry.
    if (auth.status === "unknown" && !auth.type && !auth.endpoint) {
      if (known) return { key: known, provider };
      // Cached auth can route a startup check, but cannot confirm who sent a live retry.
      auth =
        cached?.auth ??
        (providers && (yield* providers.getProviders).find((p) => p.instanceId === id)?.auth) ??
        auth;
    }
    const key =
      !auth.endpoint &&
      auth.type !== "apiKey" &&
      auth.type !== "customEndpoint" &&
      auth.type !== "bedrock" &&
      auth.type !== "vertex" &&
      (auth.status === "unknown" || auth.email || auth.workspaceId || auth.profileId)
        ? shared
        : individual;
    noteEndpoint(key, auth);
    for (const gatewayKey of known && known !== key ? KEY_NAMES : []) {
      const previous = accounts.get(onKey(known!, gatewayKey));
      if (!previous || previous.login) continue;
      // First discovery can move this instance between API key and subscription queues.
      const account = accountFor(onKey(key, gatewayKey));
      if (previous.quota && (!account.quota || previous.quota.reset > account.quota.reset))
        account.quota = previous.quota;
      account.limitedAt = Math.max(account.limitedAt, previous.limitedAt);
      if (
        account.pressure.phase === "healthy" ||
        (previous.pressure.phase === "recovering" &&
          previous.pressure.blockedUntil > account.pressure.blockedUntil)
      )
        account.pressure = previous.pressure;
      for (const [model, out] of previous.outs) {
        const scope = scopeOf(account, key, model || out.ask.model);
        if (!account.outs.has(scope)) account.outs.set(scope, out);
      }
      previous.outs.clear();
    }
    knownAccounts.set(instance, key);
    return { key, provider };
  });
  const accountFor = (key: string) => {
    const existing = accounts.get(key);
    if (existing) return existing;
    const account: Account = {
      limitedAt: 0,
      pressure: { phase: "healthy" },
      modelResets: new Map(),
      outs: new Map(),
      answers: new Map(),
      looks: new Map(),
      looking: new Map(),
      lookEpochs: new Map(),
      pending: new Set(),
      launches: new Map(),
      ...(endpointKeys.has(key) && { models: new Map() }),
    };
    accounts.set(key, account);
    return account;
  };

  const placeOf = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    model: string | undefined,
    gatewayKey: GatewayKeyName,
  ) {
    const { key: binding, provider } = yield* accountKey(instanceId);
    return { binding, provider, key: launchKey(onKey(binding, gatewayKey), model) };
  });
  const accountAt = (
    instanceId: ProviderInstanceId,
    model: string | undefined,
    gatewayKey: GatewayKeyName = "own",
  ) => Effect.andThen(noticeKey(instanceId, gatewayKey), placeOf(instanceId, model, gatewayKey));

  // The driver can see a new login before the registry publishes it. Move older
  // waiters before granting a new arrival the checkout under the new login.
  const moveJob = (job: Job, key: string) => {
    const account = accountFor(key);
    if (account === job.account) return;
    job.account.pending.delete(job);
    job.account = account;
    account.pending.add(job);
  };
  const movePending = (bindingFor: (id: ProviderInstanceId) => string | undefined) => {
    for (const [key, account] of accounts) {
      for (const job of account.pending) {
        const binding = bindingFor(job.instanceId);
        if (!binding) continue;
        const next = launchKey(onKey(binding, job.gatewayKey), job.model);
        if (next !== key) moveJob(job, next);
      }
    }
  };
  const accountSnapshots = Effect.fn("DelegateLaunches.accountSnapshots")(function* (
    snapshots: readonly ServerProvider[],
  ) {
    const sources = new Map<ProviderInstanceId, { key: string; provider: ServerProvider }>();
    for (const snapshot of snapshots) {
      const { key, provider } = yield* accountKey(snapshot.instanceId, snapshot);
      sources.set(snapshot.instanceId, { key, provider: provider ?? snapshot });
    }
    const latest = new Map<string, UsageReport[]>();
    for (const report of sources.values().flatMap(({ provider }) => usageReports(provider))) {
      const { key } = sources.get(report.instanceId)!;
      const { usageLimits } = report;
      if (report.driver === "opencode" && usageLimits) {
        // A Console budget can cover several upstreams, or selected models on each.
        const pools = new Map<string, ServerProviderUsageWindow[]>();
        const go = launchKey(key, "opencode-go/");
        pools.set(go, []);
        const held = new Map<string, QuotaHold>();
        // A workspace switch can remove coverage for an entire upstream.
        for (const [pool, account] of accounts) {
          if (!account.modelResets.size || (pool !== key && !pool.startsWith(`${key}\0`))) continue;
          for (const [id, hold] of account.modelResets) held.set(id, hold);
          // A failed provider listing leaves all-spend budgets without aliases.
          pools.set(
            pool,
            usageLimits.windows.filter(
              (w) => w.providerIds?.length === 0 && account.modelResets.has(w.id),
            ),
          );
        }
        for (const window of usageLimits.windows) {
          const previous = held.get(window.id);
          for (const pool of openCodePools(report.instanceId, window)) {
            // A budget can move to an entirely new set of aliases in one refresh.
            if (
              previous &&
              window.usedPercent >= 100 &&
              !accounts.get(pool)?.modelResets.has(window.id)
            )
              accountFor(pool).modelResets.set(window.id, previous);
            const windows = pools.get(pool) ?? [];
            windows.push(window);
            pools.set(pool, windows);
          }
        }
        for (const [pool, windows] of pools) {
          const source =
            pool === go ? usageLimits : (workspaceUsage.get(usageLimits) ?? usageLimits);
          latest.set(pool, [{ ...report, usageLimits: { ...source, windows } }]);
        }
      } else {
        const reports = latest.get(key);
        if (reports) reports.push(report);
        else latest.set(key, [report]);
      }
    }
    for (const [key, reports] of latest) {
      if (reports.length === 1) continue;
      const login = reports
        .filter((p) => p.auth.status === "authenticated")
        .sort((a, b) => checkedAt(b) - checkedAt(a))[0];
      // Start with the last complete probe. Later ticks can extend the wait
      // but cannot prove that another allowance has refilled.
      const current = reports
        .filter((p) => !login || !loginChanged(p.auth, login.auth))
        .sort((a, b) =>
          (a.usageLimits?.checkedAt ?? "").localeCompare(b.usageLimits?.checkedAt ?? ""),
        );
      const full = current.findLastIndex(
        (p) => p.usageLimits?.windows.length && !p.partial && !p.usageLimits.unavailable,
      );
      latest.set(key, full > 0 ? current.slice(full) : current);
    }
    return { sources, latest };
  });

  const reconcileModels = (
    account: Account,
    reports: readonly UsageReport[],
    now: number,
    since: number,
  ) => {
    const { modelResets } = account;
    for (const [key, hold] of modelResets) {
      since = Math.min(since, hold.at);
      const next = reconcileQuota(hold, reports, now);
      if (next) modelResets.set(key, next);
      else {
        modelResets.delete(key);
        endUsageLimits(account, (model) => holdsModel(key, hold, model));
        if (account.pending.size) limit(account, now);
      }
    }
    // Startup has the failed instance and deadline but no reliable model.
    // Recover the actual scope from the current login's named allowances.
    for (const provider of reports) {
      const { usageLimits } = provider;
      if (!usageLimits) continue;
      for (const window of usageLimits.windows) {
        if (window.usedPercent < 100 || modelResets.has(window.id)) continue;
        const budget = provider.driver === "opencode" && (window.modelIds || window.providerIds);
        if (!budget && windowLimitsModel(window, null)) continue;
        // Claude can publish a rejected window before the terminal identifies
        // the model. Match both the family and reset before using older evidence.
        if (Date.parse(usageLimits.checkedAt) <= since) {
          if (budget) continue;
          const hold = modelResets
            .values()
            .find(
              (candidate) =>
                typeof candidate.model === "string" &&
                candidate.reset === Date.parse(window.resetsAt ?? "") &&
                windowLimitsModel(window, candidate.model),
            );
          if (hold) modelResets.set(window.id, { ...hold, model: window, reported: true });
          continue;
        }
        const next = reconcileQuota(
          { model: window, auth: undefined, at: since, reset: 0 },
          reports,
          now,
        );
        if (!next?.reset) continue;
        if (budget) {
          for (const pool of openCodePools(provider.instanceId, window))
            accountFor(pool).modelResets.set(window.id, next);
        } else modelResets.set(window.id, next);
      }
    }
  };

  const applySnapshots = Effect.fn("DelegateLaunches.applySnapshots")(function* (
    snapshots: readonly ServerProvider[],
  ) {
    const signedIn = snapshots.filter(({ instanceId, auth: { status } }) => {
      const before = authStatuses.get(instanceId);
      authStatuses.set(instanceId, status);
      return before === "unauthenticated" && status === "authenticated";
    });
    if (!accounts.size) return;
    const now = yield* Clock.currentTimeMillis;
    const { sources, latest } = yield* accountSnapshots(snapshots);
    movePending((id) => sources.get(id)?.key);
    for (const [account, reports] of [...latest].flatMap(([key, reports]) =>
      onEachKey(key).flatMap((keyed) => {
        const account = accounts.get(keyed);
        return account ? [[account, reports] as const] : [];
      }),
    )) {
      for (const report of reports) updateLogin(account, report);
      const hold = account.quota;
      reconcileModels(account, reports, now, hold?.at ?? Infinity);
      if (!hold) continue;
      const quota = reconcileQuota(hold, reports, now);
      if (quota === hold) continue;
      if (quota) {
        account.quota = quota;
        if (quota.reset && account.pressure.phase !== "recovering") limit(account, now);
      } else {
        delete account.quota;
        endUsageLimits(account, (model) => model === EVERY_MODEL);
        account.pressure = transition(account.pressure, now, { type: "quota-opened" });
      }
    }
    for (const [key, { outs }] of accounts)
      for (const [scope, { ask }] of outs) {
        const source = sources.get(ask.instanceId);
        if (!source || launchKey(onKey(source.key, ask.gatewayKey), ask.model) !== key)
          outs.delete(scope);
      }
    for (const { instanceId } of signedIn)
      for (const { account } of accountsOf(sources.get(instanceId)?.key))
        lookAfresh(account, EVERY_MODEL, now);
    yield* signal;
  });
  const accountsOf = (
    binding: string | undefined,
  ): ReadonlyArray<{ readonly account: Account; readonly gatewayKey: GatewayKeyName }> => {
    if (binding === undefined) return [];
    if (isOpenCode(binding))
      return [...accounts].flatMap(([pool, account]) =>
        pool === binding || pool.startsWith(`${binding}\0`)
          ? [{ account, gatewayKey: "own" as const }]
          : [],
      );
    return KEY_NAMES.flatMap((gatewayKey) => {
      const account = accounts.get(onKey(binding, gatewayKey));
      return account ? [{ account, gatewayKey }] : [];
    });
  };

  // A credit redemption or new sign-in can release a quota hold early. The
  // provider's retry delay remains independent of its quota window.
  if (providers)
    yield* providers.streamChanges.pipe(Stream.runForEach(applySnapshots), Effect.forkScoped);
  if (settings)
    yield* settings.streamChanges.pipe(
      Stream.runForEach(() => signal),
      Effect.forkScoped,
    );

  const takeOverWhatStopsLogins = (binding: string, gatewayKey: GatewayKeyName, now: number) => {
    const own = accounts.get(binding);
    if (!own) return;
    const account = accountFor(onKey(binding, gatewayKey));
    for (const [scope, out] of own.outs) {
      if (!isOut(out) || !stopsEveryKey(out)) continue;
      const known = account.outs.get(scope);
      if (isOut(known) && !stopsEveryKey(known)) continue;
      account.outs.set(scope, {
        ...out,
        standing: "restored",
        lookedAt: -Infinity,
        nextAt: now,
        tries: 0,
        trialAt: 0,
        ask: { ...out.ask, gatewayKey },
      });
    }
  };
  const learnKey = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    name: GatewayKeyName,
  ) {
    const choice = yield* gatewayKeys.choiceOf(instanceId, name);
    const { key: binding } = yield* accountKey(instanceId);
    const now = yield* Clock.currentTimeMillis;
    const id = otherKeyId(instanceId, name);
    const before = otherKeys.get(id);
    if (choice.name === "own") {
      if (!otherKeys.delete(id)) return;
    } else {
      if (before !== undefined && before !== "not read yet" && isSameKey(before, choice)) return;
      otherKeys.set(id, choice);
      const account = accounts.get(onKey(binding, name));
      if (account) lookAfresh(account, EVERY_MODEL, now);
      if (before === undefined) takeOverWhatStopsLogins(binding, name, now);
    }
    yield* Queue.offer(keyNews, undefined);
  });
  const accountForStart = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    model: string | undefined,
    gatewayKey: GatewayKeyName,
  ) {
    if (gatewayKey !== "own") yield* learnKey(instanceId, gatewayKey);
    const place = yield* placeOf(instanceId, model, gatewayKey);
    if (!canAskFor({ instanceId, gatewayKey })) accounts.get(place.key)?.outs.clear();
    return place;
  });
  const followThread = Effect.fnUntraced(function* (
    job: Job,
    readGatewayKey: Effect.Effect<GatewayKeyName>,
  ) {
    const gatewayKey = yield* readGatewayKey;
    const { key } = yield* accountForStart(job.instanceId, job.model, gatewayKey);
    if (!job.account.pending.has(job)) return;
    job.gatewayKey = gatewayKey;
    moveJob(job, key);
  });

  const holdWaitMs = Effect.map(
    settings
      ? settings.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS))
      : Effect.succeed(DEFAULT_SERVER_SETTINGS),
    ({ delegateLimitWaitMinutes }) => delegateLimitWaitMinutes * 60_000,
  );

  const canonicalModel = Effect.fn("DelegateLaunches.canonicalModel")(function* <
    Model extends string | undefined,
  >(instanceId: ProviderInstanceId, model: Model) {
    const instance = yield* instances.getInstance(instanceId);
    if (!instance || model === undefined) return model;
    const { models } = yield* instance.snapshot.getSnapshot;
    if (models.some(({ slug }) => slug === model)) return model;
    return (models.find(({ aliases }) => aliases?.includes(model))?.slug ?? model) as Model;
  });

  const joined = Effect.fnUntraced(function* (
    looking: Map<string, Deferred.Deferred<void>>,
    id: string,
    effect: Effect.Effect<void>,
  ) {
    const running = looking.get(id);
    if (running) return running;
    const done = Deferred.makeUnsafe<void>();
    looking.set(id, done);
    yield* effect.pipe(
      Effect.ignoreCause({ log: true, message: "A look at a provider failed." }),
      Effect.ensuring(
        Effect.gen(function* () {
          looking.delete(id);
          yield* Deferred.succeed(done, undefined);
          yield* signal;
        }),
      ),
      Effect.forkIn(layerScope),
    );
    return done;
  });

  const readKeys = (instanceId: ProviderInstanceId) =>
    Effect.forEach(OTHER_KEYS, (name) =>
      joined(keyReads, otherKeyId(instanceId, name), learnKey(instanceId, name)),
    );
  const followKeys = Effect.gen(function* () {
    for (const { instanceId } of yield* instances.listInstances) yield* readKeys(instanceId);
    for (const job of [...accounts.values()].flatMap(({ pending }) => [...pending])) {
      const { readGatewayKey } = job.slot;
      if (!readGatewayKey || (otherKeys.size === 0 && job.gatewayKey === "own")) continue;
      yield* joined(keyReads, job.attemptId, followThread(job, readGatewayKey));
    }
    const news = Queue.take(keyNews);
    yield* (yield* gatewayKeys.areSet) ? Effect.timeoutOption(news, KEYS_ASKED_AGAIN_MS) : news;
  });
  yield* gatewayKeys.changes.pipe(
    Stream.runForEach(() => Queue.offer(keyNews, undefined)),
    Effect.forkScoped,
  );

  const markRefused = (
    account: Account,
    key: string,
    ask: Ask,
    answer: Extract<LookAnswer, { type: "refused" }>,
    now: number,
  ) => {
    const scope = scopeOf(account, key, ask.model);
    const other = scope === EVERY_MODEL ? ask.model : EVERY_MODEL;
    const previous = account.outs.get(scope);
    const state = account.models?.get(ask.model);
    if (state) state.refusedAt = now;
    if (account.outs.get(other)?.kind !== answer.kind) account.outs.delete(other);
    const isSame = previous?.kind === answer.kind;
    const isNews = !isOut(previous) || !isSame;
    const known = isSame ? previous.resetsAt : undefined;
    const held =
      answer.kind === "usage_limit" && scope === EVERY_MODEL ? quotaDeadline(account.quota) : 0;
    account.outs.set(scope, {
      kind: answer.kind,
      message: answer.message,
      vendors: answer.vendors ?? (isSame ? previous.vendors : undefined),
      since: previous?.since ?? now,
      resetsAt: answer.resetsAt ?? [known, held].find((at) => at !== undefined && at > now),
      standing: "refused",
      failures: previous?.failures ?? 0,
      refusedAt: now,
      lookedAt: now,
      nextAt: now,
      tries: isSame ? previous.tries : 0,
      trialAt: 0,
      ask,
    });
    return isNews;
  };

  const noteSilence = (account: Account, model: string, now: number) => {
    const out = outFor(account, model);
    if (!out) return;
    out.lookedAt = now;
    if (isOut(out) && !isOverLimit(out, now)) return;
    for (const [scope, known] of account.outs) if (known === out) account.outs.delete(scope);
  };

  const noteUnaskable = (account: Account, model: string, now: number) => {
    const out = outFor(account, model);
    if (!out) return;
    out.lookedAt = now;
    if (out.standing === "refused" || out.standing === "byRuns") return;
    if (out.failures >= 2) {
      out.standing = "byRuns";
      out.trialAt = Math.max(now + askDelay(0), out.resetsAt ?? 0);
    } else {
      out.standing = "suspected";
      out.nextAt = Infinity;
    }
  };

  const explained = Effect.fnUntraced(function* (
    answer: LookAnswer,
    instance: ProviderInstance,
    choice: GatewayKeyChoice,
    model: string,
    askedAt: number,
  ) {
    if (answer.type !== "refused") return answer;
    const { driverKind, snapshot } = instance;
    const gateway =
      answer.kind === "usage_limit" ? yield* accessOnKey(instance, choice) : undefined;
    const refusal = gateway && (yield* keyBudgets.refusalOf(gateway, model, askedAt));
    if (refusal?.by === "usedUpLogins")
      return {
        ...answer,
        resetsAt: refusal.opensAt ?? answer.resetsAt,
        ...(refusal.vendor && { vendors: [refusal.vendor] }),
        isNamed: true,
      } satisfies LookAnswer;
    if (refusal)
      return {
        ...answer,
        kind: "key_budget",
        message: undefined,
        resetsAt: refusal.opensAt,
        isNamed: true,
      } satisfies LookAnswer;
    if (answer.resetsAt !== undefined) return answer;
    if (answer.kind !== "no_usable_login" && answer.kind !== "usage_limit") return answer;
    const { endpoint } = (yield* snapshot.getSnapshot).auth;
    const resetAt = endpoint && (yield* usageLimitResets.resetAt(driverKind, endpoint, model));
    if (!resetAt) return answer;
    return {
      ...answer,
      kind: "usage_limit",
      resetsAt: Date.parse(resetAt),
      isNamed: true,
    } satisfies LookAnswer;
  });

  const onOtherKeys = (key: string, ask: Ask, visit: (key: string, ask: Ask) => void) => {
    if (isOpenCode(key)) return;
    const binding = bindingOf(key, ask.gatewayKey);
    for (const gatewayKey of namesByKey(ask.instanceId).keys())
      if (gatewayKey !== ask.gatewayKey) visit(onKey(binding, gatewayKey), { ...ask, gatewayKey });
  };

  const suspectOtherKeys = (
    key: string,
    ask: Ask,
    { kind, message, resetsAt }: Pick<Out, "kind" | "message" | "resetsAt">,
    startedAt: number,
    now: number,
  ) =>
    onOtherKeys(key, ask, (otherKey, other) => {
      const account = accountFor(otherKey);
      const answeredAt = account.answers.get(other.model) ?? -Infinity;
      if (outFor(account, other.model) || answeredAt >= startedAt) return;
      suspect(account, otherKey, other, { kind, message, resetsAt, failures: 1 }, now);
    });

  const lookOnOtherKeys = (key: string, ask: Ask, now: number) =>
    onOtherKeys(key, ask, (otherKey) => {
      const account = accounts.get(otherKey);
      for (const scope of [ask.model, EVERY_MODEL]) {
        const out = account?.outs.get(scope);
        if (account && out && stopsEveryKey(out)) lookAfresh(account, scope, now);
      }
    });

  // Until the endpoint has answered a small request, no start is risked: a refused run would end
  // as failed, and its parent would hear so.
  const askModel = Effect.fn("DelegateLaunches.askModel")(function* (
    { instanceId, model, options }: Ask,
    choice: GatewayKeyChoice,
    startedAt: number,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    const canAnswer =
      instance && (yield* instance.snapshot.getSnapshot).supportsTextGeneration !== false;
    const cwd = yield* HostProcess.HomeDirectory;
    const heard: LookAnswer = canAnswer
      ? yield* instance.textGeneration
          .generateThreadTitle({
            cwd,
            message: "Hello",
            modelSelection: { instanceId, model, ...(options && { options }) },
            isAvailabilityCheck: true,
            ...(choice.name !== "own" && { gatewayKey: choice.key }),
          })
          .pipe(
            Effect.as<LookAnswer>({ type: "answered" }),
            Effect.catch((error) =>
              Effect.map(Clock.currentTimeMillis, (at) => lookAnswer(error, at)),
            ),
            Effect.timeoutOption(LOOK_TIMEOUT_MS),
            Effect.map(Option.getOrElse((): LookAnswer => ({ type: "silent" }))),
          )
      : { type: "unaskable" };
    return instance ? yield* explained(heard, instance, choice, model, startedAt) : heard;
  });

  const noteAnswer = (
    account: Account,
    key: string,
    ask: Ask,
    answer: LookAnswer,
    startedAt: number,
    now: number,
  ) => {
    const { model } = ask;
    account.looks.set(model, now);
    const out = outFor(account, model);
    if (answer.type === "answered") {
      lift(account, model, startedAt, now);
      if (endOutages(account, model, startedAt, now)) lookOnOtherKeys(key, ask, now);
      const rest = outFor(account, model);
      if (rest) {
        const countsFrom = account.models?.get(model)?.trustedAt ?? 0;
        return void (rest.nextAt = Math.max(now + 1, countsFrom));
      }
    } else if (answer.type === "unaskable") noteUnaskable(account, model, now);
    else if (
      answer.type === "silent" ||
      (answer.kind === "usage_limit" &&
        !answer.isNamed &&
        (!isPerModel(account, key) ||
          !(answer.namesItsEnd || isHeld(account, model, now) || (out && isLimit(out.kind)))))
    )
      noteSilence(account, model, now);
    else if (markRefused(account, key, ask, answer, now) && stopsEveryKey(answer))
      suspectOtherKeys(key, ask, answer, startedAt, now);
    scheduleLook(account, model, now);
  };

  const look = Effect.fn("DelegateLaunches.look")(function* (
    account: Account,
    key: string,
    ask: Ask,
  ) {
    let isOutdated = true;
    while (isOutdated) {
      const choice = knownChoice(ask.instanceId, ask.gatewayKey);
      if (!choice) return;
      const epoch = lookEpoch(account, ask.model);
      const startedAt = yield* Clock.currentTimeMillis;
      const answer = yield* askModel(ask, choice, startedAt);
      const now = yield* Clock.currentTimeMillis;
      isOutdated = lookEpoch(account, ask.model) !== epoch;
      if (!isOutdated) noteAnswer(account, key, ask, answer, startedAt, now);
    }
  });
  const startLook = (account: Account, key: string, ask: Ask) =>
    joined(account.looking, ask.model, lookPermits.withPermits(1)(look(account, key, ask)));

  const suspect = (
    account: Account,
    key: string,
    ask: Ask,
    failed: Pick<Out, "kind" | "message" | "resetsAt" | "failures">,
    now: number,
  ) => {
    if (now < (account.models?.get(ask.model)?.trustedAt ?? 0)) return;
    const { failures: added, ...reason } = failed;
    const isRetry = added === 0;
    const scope = scopeOf(account, key, ask.model);
    const previous = account.outs.get(scope);
    if (isRetry && (previous || heardLately(account, ask.model, now))) return;
    const failures = (previous?.failures ?? 0) + added;
    if (isOut(previous)) {
      previous.failures = failures;
      previous.refusedAt = now;
      previous.resetsAt = reason.resetsAt ?? previous.resetsAt;
      if (previous.kind !== reason.kind) previous.nextAt = now + 1;
      return;
    }
    account.outs.set(scope, {
      ...reason,
      vendors: undefined,
      since: previous?.since ?? now,
      standing: "suspected",
      failures,
      refusedAt: now,
      lookedAt: -Infinity,
      nextAt: now + 1,
      tries: 0,
      trialAt: 0,
      ask,
    });
  };

  const limitsOf = (
    provider: ServerProvider | undefined,
    key: string,
    now: number,
  ): Array<
    readonly [model: string | undefined, limit: Pick<Out, "since" | "message" | "resetsAt">]
  > => {
    const plan = accounts.get(key);
    if (plan?.models) return [];
    const isPool = isOpenCode(key);
    if (!isPool && plan?.quota && plan.quota.reset > now) {
      const { at, reset } = plan.quota;
      return [[undefined, { since: at, resetsAt: reset, message: plan.limitMessage }]];
    }
    const models = provider?.models ?? [];
    const limits = models.flatMap(({ slug }) => {
      const account = accounts.get(launchKey(key, slug));
      if (!account) return [];
      const holds = [
        ...(isPool && account.quota ? [account.quota] : []),
        ...[...account.modelResets].flatMap(([id, hold]) =>
          holdsModel(id, hold, slug) ? [hold] : [],
        ),
      ].filter(({ reset }) => reset > now);
      if (!holds.length) return [];
      const last = holds.reduce((a, b) => (b.reset > a.reset ? b : a));
      const limited = {
        since: last.at,
        resetsAt: last.reset,
        message: account.limitMessage,
      };
      return [[slug, limited] as const];
    });
    if (provider && isGooglePlan(provider)) return limits;
    const first = limits[0]?.[1];
    return first && limits.length === models.length ? [[undefined, first]] : limits;
  };

  const snapshotOf = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
    const registered = (yield* providers?.getProviders ?? Effect.succeed([])).find(
      (provider) => provider.instanceId === instanceId,
    );
    if (registered && isGooglePlan(registered)) return registered;
    const instance = yield* instances.getInstance(instanceId);
    return instance && (yield* instance.snapshot.getSnapshot);
  });

  const outagesOf = Effect.fn("DelegateLaunches.outagesOf")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const waitMs = yield* holdWaitMs;
    const { key, provider } = yield* accountKey(instanceId);
    const stuck = startFailures.get(instanceId);
    const byKey = namesByKey(instanceId);
    const namesOn = (gatewayKey: GatewayKeyName) =>
      byKey.size > 1 ? byKey.get(gatewayKey) : undefined;
    const outages = accountsOf(key).flatMap(({ account, gatewayKey }) =>
      byKey.has(gatewayKey)
        ? [...account.outs].flatMap(([model, out]) =>
            isOut(out) && !isOverLimit(out, now)
              ? [toProviderOutage(out, model, now, waitMs, namesOn(gatewayKey))]
              : [],
          )
        : [],
    );
    const limits = limitsOf(provider ?? (yield* snapshotOf(instanceId)), key, now);
    const isListed = (limited: string | undefined) =>
      outagesOnKey(outages, "own").some(
        ({ kind, model }) => isLimit(kind) && (model === undefined || model === limited),
      );
    return [
      ...(isOut(stuck) ? [toProviderOutage(stuck, undefined, now, waitMs)] : []),
      ...outages,
      ...limits.flatMap(([model, limited]) =>
        isListed(model)
          ? []
          : [
              toProviderOutage(
                { kind: "usage_limit", ...limited },
                model,
                now,
                waitMs,
                namesOn("own"),
              ),
            ],
      ),
    ];
  });

  const publish = Effect.gen(function* () {
    if (!providers) return Infinity;
    const isQuiet =
      !published.size &&
      !startFailures.size &&
      !accounts
        .values()
        .some(({ outs, quota, modelResets }) => outs.size || quota || modelResets.size);
    if (isQuiet) return Infinity;
    const next = new Map<ProviderInstanceId, ReadonlyArray<ProviderOutage>>();
    for (const { instanceId } of yield* instances.listInstances) {
      const outages = withoutNews(published.get(instanceId) ?? [], yield* outagesOf(instanceId));
      if (outages.length) next.set(instanceId, outages);
    }
    const isNews =
      next.size !== published.size ||
      next.entries().some(([instanceId, outages]) => published.get(instanceId) !== outages);
    published = next;
    if (isNews) yield* providers.setOutages(next);
    const now = yield* Clock.currentTimeMillis;
    const waitMs = yield* holdWaitMs;
    return next
      .values()
      .flatMap((outages) => outages)
      .flatMap(({ kind, resetsAt, startsWait }) =>
        isLimit(kind) && resetsAt && !startsWait ? [Date.parse(resetsAt) - waitMs] : [],
      )
      .reduce((a, b) => (b > now ? Math.min(a, b) : a), Infinity);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.as(Effect.logWarning("Could not publish which models can't run.", cause), Infinity),
    ),
  );

  let sequence = 0;
  const dispatch = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    let deadline = Infinity;
    // A slow boot stops occupying a shared worker slot after the outbox
    // escape time, but still counts against its own account until acceptance.
    let occupied = 0;
    const starting = new Map<Account, number>();
    // Checkout leases are shared even when a login change moves jobs to another account.
    const waiting = new Set<string>();
    for (const account of accounts.values()) {
      for (const [id, launch] of account.launches) {
        if (launch.checkout) waiting.add(launch.checkout);
        const { launchedAt, acceptedAt } = launch;
        const until = (acceptedAt ?? launchedAt) + OBSERVATION_MS;
        if (until > now) deadline = Math.min(deadline, until);
        if (acceptedAt === undefined) {
          if (until > now) occupied++;
          else if (launch.phase === "granted") continue;
          if (launch.phase === "stale") continue;
          starting.set(account, (starting.get(account) ?? 0) + 1);
        } else if (until <= now) {
          account.launches.delete(id);
          account.pressure = transition(account.pressure, now, { type: "success", launchedAt });
        }
      }
    }
    const due: Array<{ at: number; account: Account; key: string; ask: Ask }> = [];
    const addDue = (at: number, account: Account, key: string, ask: Ask) => {
      if (at > now) deadline = Math.min(deadline, at);
      else if (
        !account.looking.has(ask.model) &&
        !due.some((other) => other.account === account && other.ask.model === ask.model)
      )
        due.push({ at, account, key, ask });
    };
    const reopening = new Map<Account, BudgetResumeOrder>();
    for (const account of accounts.values()) {
      for (const job of account.pending) {
        if (budgetHolds(account, job.model, now)) job.budgetOrder = null;
        else if (job.budgetOrder === null) {
          job.budgetOrder = job.slot.readBudgetOrder
            ? yield* job.slot.readBudgetOrder
            : budgetResumeOrder({});
        }
      }
      const first = firstBudgetOrder(account, waiting, now);
      if (first) reopening.set(account, first);
    }
    const dispatchOrder =
      reopening.size > 1
        ? inBudgetOrder([...accounts], ([, account]) => reopening.get(account))
        : accounts;
    for (const [key, account] of dispatchOrder) {
      const { launches, pending } = account;
      for (const [model, { reset }] of account.modelResets) {
        if (reset > now) deadline = Math.min(deadline, reset);
        else {
          account.modelResets.delete(model);
          limit(account, now);
        }
      }
      for (const { nextAt, ask } of account.outs.values())
        if (canAskFor(ask)) addDue(nextAt, account, key, ask);
      const pastGate = [...pending].filter((job) => isPastTheGate(account, job, now));
      for (const job of inBudgetOrder(pastGate, (job) => job.budgetOrder ?? undefined)) {
        pending.delete(job);
        launches.set(job.attemptId, { launchedAt: now, phase: "granted", checkout: job.checkout });
        yield* Deferred.succeed(job.ready, undefined);
      }
      for (const job of pending) {
        if (job.slot.waitsForBudgetOnly) continue;
        const { instanceId, model, options, gatewayKey } = job;
        const ending = outEnding(account, model, now);
        const ask = model ? { instanceId, model, options, gatewayKey } : ending?.ask;
        if (!ask) continue;
        if (ending && isFresh(ending.lookedAt, now)) {
          pending.delete(job);
          const scope = account.outs.get(EVERY_MODEL) === ending ? undefined : ending.ask.model;
          const outage = toProviderOutage(ending, scope, now, 0);
          yield* Deferred.fail(job.ready, new DelegateStartRefused({ outage }));
        } else if (!canAskFor(ask)) continue;
        else if (ending) {
          const hasAnswered = (account.looks.get(ask.model) ?? -Infinity) > ending.lookedAt;
          addDue(hasAnswered ? ending.nextAt : now, account, key, ask);
        } else if (model && account.models && isHeld(account, model, now))
          addDue(endpointModel(account, model, now).askAt, account, key, ask);
      }
      for (const job of pending) {
        const until = limitedUntil(account, job.model, now);
        const shown = job.limitedUntil;
        // Clients show minutes, and each change is an event for the thread.
        if (until === shown || (until && shown && Math.abs(until - shown) < 60_000)) continue;
        job.limitedUntil = until;
        yield* Queue.offer(job.limits, until);
      }
      const blockedUntil = quotaDeadline(account.quota);
      if (blockedUntil > now) {
        deadline = Math.min(deadline, blockedUntil);
        // A custom endpoint can still serve another model.
        if (!account.models || !pending.size) continue;
      } else if (account.quota?.reset) {
        delete account.quota;
        account.pressure = transition(account.pressure, now, { type: "quota-opened" });
      }
      const pressure = account.pressure;
      if (!pending.size) {
        const isInUse =
          recentLaunches(account) ||
          account.modelResets.size ||
          account.outs.size ||
          account.looking.size;
        if (!isInUse) {
          const idleAt = Math.max(
            pressure.phase === "healthy" ? now : pressure.blockedUntil + 5 * 60_000,
            account.answers.size || account.looks.size ? heardUntil(account) : now,
          );
          if (idleAt > now) deadline = Math.min(deadline, idleAt);
          else {
            account.pressure = { phase: "healthy" };
            if (account.quota?.candidateUntil && account.quota.candidateUntil > now)
              deadline = Math.min(deadline, account.quota.candidateUntil);
            else if (!launches.size) accounts.delete(key);
          }
        }
        continue;
      }
      if (pressure.phase !== "healthy") {
        if (recentLaunches(account) >= pressure.limit) continue;
        // Space checkout grants too. A slow checkout can yield the next opening,
        // but a single opening shouldn't send a whole batch through the lease.
        let nextAt = pressure.nextAt;
        for (const launch of launches.values()) {
          if (launch.phase === "granted")
            nextAt = Math.max(nextAt, launch.launchedAt + Math.ceil(BACKOFF_MS / pressure.limit));
        }
        if (nextAt > now) {
          deadline = Math.min(deadline, nextAt);
          continue;
        }
      }
      const job = nextJob(account, waiting, now);
      if (!job) continue;
      const local = starting.get(account) ?? 0;
      if (occupied >= job.slot.capacity || local >= job.slot.capacity) continue;
      pending.delete(job);
      if (job.grantOrder === undefined) {
        job.grantOrder = ++sequence;
        // Move siblings behind the other parents. Keep that turn when accounts merge.
        for (const sibling of pending) {
          if (sibling.parent === job.parent) sibling.parentTurn = job.grantOrder;
        }
      }
      accounts.delete(key);
      accounts.set(key, account);
      occupied++;
      starting.set(account, local + 1);
      if (job.checkout) waiting.add(job.checkout);
      launches.set(job.attemptId, { launchedAt: now, phase: "granted", checkout: job.checkout });
      deadline = Math.min(deadline, now + OBSERVATION_MS);
      yield* Deferred.succeed(job.ready, undefined);
      if (dispatchOrder !== accounts && pending.size) yield* signal;
    }
    // Those that waited longest go first. The end of one wakes this for the rest.
    due.sort((a, b) => a.at - b.at);
    const running = accounts.values().reduce((n, { looking }) => n + looking.size, 0);
    for (const { account, key, ask } of due.slice(0, Math.max(0, MAX_ASKS - running))) {
      const out = outFor(account, ask.model);
      if (!out || out.lookedAt > -Infinity) {
        const state = account.models?.get(ask.model);
        if (state) state.tries++;
        if (out) out.tries++;
      }
      yield* startLook(account, key, ask);
    }
    deadline = Math.min(deadline, yield* publish);
    if (deadline === Infinity) yield* Queue.take(wake);
    else
      yield* Queue.take(wake).pipe(
        Effect.timeoutOption(Math.min(86_400_000, Math.max(1, deadline - now))),
      );
  });

  const usageReads = new Map<string, Deferred.Deferred<void>>();
  const usageReadAt = new Map<ProviderInstanceId, number>();
  const readUsage = (
    registry: ProviderRegistry.ProviderRegistry["Service"],
    id: ProviderInstanceId,
  ) =>
    joined(
      usageReads,
      id,
      Effect.gen(function* () {
        yield* registry.refreshUsageLimits(id, { fresh: true });
        yield* applySnapshots(yield* registry.getProviders);
      }),
    );
  const awaitLooks = (looks: ReadonlyArray<Deferred.Deferred<void>>, ms: number) =>
    Effect.forEach(looks, (look) => Deferred.await(look), {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.timeoutOption(ms), Effect.asVoid);

  const planLimit = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    model: string | undefined,
    gatewayKey: GatewayKeyName,
  ) {
    const mayBePlansSignIn = gatewayKey === "own";
    if (!mayBePlansSignIn) return undefined;
    const { key, provider } = yield* accountKey(instanceId);
    const now = yield* Clock.currentTimeMillis;
    const known = provider ?? (yield* snapshotOf(instanceId));
    const [scope, limited] =
      limitsOf(known, key, now).find(([limitedModel]) => !limitedModel || limitedModel === model) ??
      [];
    return (
      limited &&
      toProviderOutage({ kind: "usage_limit", ...limited }, scope, now, yield* holdWaitMs)
    );
  });

  const knownOutage = Effect.fnUntraced(function* (
    account: Account | undefined,
    { instanceId, model, gatewayKey }: Ask,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const out = account && outFor(account, model);
    if (!isOut(out) || isOverLimit(out, now))
      return yield* planLimit(instanceId, model, gatewayKey);
    const scope = account?.outs.get(EVERY_MODEL) === out ? undefined : model;
    return toProviderOutage(out, scope, now, yield* holdWaitMs);
  });

  const isTrialDue = (out: Out, now: number) => {
    if (out.standing !== "byRuns" || out.trialAt > now) return false;
    out.trialAt = now + askDelay(++out.tries);
    return true;
  };

  const check = Effect.fn("DelegateLaunches.check")(function* (
    instanceId: ProviderInstanceId,
    requested: string,
    options?: ModelSelection["options"],
    gatewayKey: GatewayKeyName = "own",
  ) {
    const now = yield* Clock.currentTimeMillis;
    const stuck = startFailures.get(instanceId);
    if (isOut(stuck))
      return isTrialDue(stuck, now)
        ? undefined
        : toProviderOutage(stuck, undefined, now, yield* holdWaitMs);
    const model = yield* canonicalModel(instanceId, requested);
    const { key } = yield* accountForStart(instanceId, model, gatewayKey);
    const account = accounts.get(key);
    if (!account) return undefined;
    const ask = { instanceId, model, options, gatewayKey };
    const out = outFor(account, model);
    if (out?.standing === "byRuns")
      return isTrialDue(out, now) ? undefined : yield* knownOutage(account, ask);
    const looks: Array<Deferred.Deferred<void>> = [];
    const isOver = out?.resetsAt !== undefined && out.resetsAt <= now;
    const siblingIsOut = isPerModel(account, key) && account.outs.values().some(isOut);
    if (
      out
        ? !isFresh(out.lookedAt, now) || isOver
        : (siblingIsOut || (account.models !== undefined && isHeld(account, model, now))) &&
          !heardLately(account, model, now)
    )
      looks.push(yield* startLook(account, key, ask));
    const limited = yield* planLimit(instanceId, model, gatewayKey);
    if (limited && providers && !isFresh(usageReadAt.get(instanceId), now)) {
      usageReadAt.set(instanceId, now);
      looks.push(yield* readUsage(providers, instanceId));
      const holds = [account.quota, ...account.modelResets.values()];
      if (!holds.some((hold) => hold?.reported)) looks.push(yield* startLook(account, key, ask));
    }
    if (looks.length) yield* awaitLooks(looks, START_WAITS_FOR_LOOK_MS);
    return yield* knownOutage(account, ask);
  });

  const lookNow = Effect.fn("DelegateLaunches.lookNow")(function* (
    instanceId: ProviderInstanceId,
    requested?: string,
  ) {
    yield* awaitLooks(yield* readKeys(instanceId), START_WAITS_FOR_LOOK_MS);
    const model = yield* canonicalModel(instanceId, requested);
    const { key: binding } = yield* accountKey(instanceId);
    const startedAt = yield* Clock.currentTimeMillis;
    const looks: Array<Deferred.Deferred<void>> = [];
    const stuck = startFailures.get(instanceId);
    const own = <T extends Ask>(ask: T): Ask => ({ ...ask, instanceId });
    const byKey = namesByKey(instanceId);
    const users = byKey.has("user") ? "user" : "own";
    const held = accountsOf(binding).filter(({ gatewayKey }) => byKey.has(gatewayKey));
    const asks: ReadonlyArray<Ask> = model
      ? [{ instanceId, model, options: undefined, gatewayKey: users }]
      : [
          ...held.flatMap(({ account, gatewayKey }) => [
            ...account.outs.values().map(({ ask }) => own(ask)),
            ...[...(account.models?.keys() ?? [])].flatMap((asked) =>
              isHeld(account, asked, startedAt)
                ? [{ instanceId, model: asked, options: undefined, gatewayKey }]
                : [],
            ),
          ]),
          ...(stuck ? [own(stuck.ask)] : []),
        ];
    if (providers && held.some(({ account }) => account.quota || account.modelResets.size))
      looks.push(yield* readUsage(providers, instanceId));
    const askFor = ({ gatewayKey, model }: Ask) => `${gatewayKey}\0${model}`;
    for (const ask of new Map(asks.toReversed().map((ask) => [askFor(ask), ask])).values()) {
      const key = launchKey(onKey(binding, ask.gatewayKey), ask.model);
      const account = accountFor(key);
      lookAfresh(account, ask.model, startedAt);
      looks.push(yield* startLook(account, key, ask));
    }
    yield* awaitLooks(looks, LOOK_TIMEOUT_MS);
    if (stuck) {
      const asked = model ?? stuck.ask.model;
      const hasAnswered = accountsOf(binding).some(
        ({ account }) => (account.answers.get(asked) ?? -Infinity) >= startedAt,
      );
      if (hasAnswered) startFailures.delete(instanceId);
    }
    yield* signal;
    return outagesOnKey(yield* outagesOf(instanceId), "user").filter(
      (outage) => !model || !outage.model || outage.model === model,
    );
  });

  const noteFailure = Effect.fnUntraced(function* (
    failed: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ModelSelection["options"];
      readonly gatewayKey: GatewayKeyName;
    },
    note: (account: Account, key: string, ask: Ask) => void,
  ) {
    const { instanceId, options, gatewayKey } = failed;
    const model = yield* canonicalModel(instanceId, failed.model);
    const { key, provider } = yield* accountAt(instanceId, model, gatewayKey);
    const account = accountFor(key);
    const known =
      provider?.auth.status === "authenticated"
        ? provider
        : ((yield* providers?.getProviders ?? Effect.succeed([])).find(
            (cached) => cached.instanceId === instanceId,
          ) ?? provider);
    if (known) updateLogin(account, known);
    note(account, key, { instanceId, model, options, gatewayKey });
    yield* signal;
  });

  const startFailed = Effect.fn("DelegateLaunches.startFailed")(function* ({
    threadId,
    failure,
    gatewayKey = "own",
    ...start
  }: Parameters<DelegateLaunches["Service"]["startFailed"]>[0]) {
    const failed = { ...start, gatewayKey };
    const now = yield* Clock.currentTimeMillis;
    const reason = failureOut(failure, now);
    if (reason)
      return yield* noteFailure(failed, (account, key, ask) =>
        suspect(account, key, ask, { ...reason, failures: 2 }, now),
      );
    if (failure.class === "usage_limit") {
      const { message } = failure;
      const resetsAt = failureResetsAt(failure, now);
      return yield* noteFailure(failed, (account, key, ask) => {
        if (isPerModel(account, key))
          suspect(account, key, ask, { kind: "usage_limit", message, resetsAt, failures: 1 }, now);
      });
    }
    const { instanceId, options } = failed;
    const model = yield* canonicalModel(instanceId, failed.model);
    const previous = startFailures.get(instanceId);
    const threads = (previous?.threads ?? new Set<ThreadId>()).add(threadId);
    const isStuck = isOut(previous) || threads.size >= 2;
    startFailures.set(instanceId, {
      kind: "not_starting",
      message: failure.message,
      since: previous?.since ?? now,
      resetsAt: undefined,
      vendors: undefined,
      standing: isStuck ? "byRuns" : "suspected",
      failures: threads.size,
      refusedAt: now,
      lookedAt: now,
      nextAt: Infinity,
      tries: previous?.tries ?? 0,
      trialAt: now + askDelay(previous?.tries ?? 0),
      ask: { instanceId, model, options, gatewayKey: "own" },
      threads,
    });
    yield* signal;
  });

  const restoreOutage = Effect.fnUntraced(function* (
    { instanceId, models }: ServerProvider,
    outage: ProviderOutage,
  ) {
    const { kind, model: scope, message, since: startedAt, resetsAt: endsAt, vendors } = outage;
    const now = yield* Clock.currentTimeMillis;
    const since = Date.parse(startedAt);
    const resetsAt = endsAt === undefined ? undefined : Date.parse(endsAt);
    const known = {
      kind,
      message,
      since,
      resetsAt,
      vendors,
      failures: 2,
      refusedAt: since,
      lookedAt: -Infinity,
      tries: 0,
    };
    const listed = models.map(({ slug }) => slug);
    const asked = scope ?? listed[0] ?? EVERY_MODEL;
    if (kind === "not_starting")
      return void startFailures.set(instanceId, {
        ...known,
        standing: "byRuns",
        nextAt: Infinity,
        trialAt: now,
        ask: { instanceId, model: asked, options: undefined, gatewayKey: "own" },
        threads: new Set(),
      });
    const instance = yield* instances.getInstance(instanceId);
    const isOneModels = scope !== undefined && kind !== "usage_limit";
    if (isOneModels && instance && instance.driverKind !== "opencode") {
      const { auth } = yield* instance.snapshot.getSnapshot;
      if (auth.status !== "authenticated") {
        knownAccounts.set(instance, instanceKey(instanceId));
        for (const key of onEachKey(instanceKey(instanceId))) endpointKeys.add(key);
      }
    }
    const { key: binding } = yield* accountKey(instanceId);
    const isPooled = scope === undefined && kind === "usage_limit" && isOpenCode(binding);
    const { gatewayKeys: names } = outage;
    const gatewayKey = names?.[0] ?? "own";
    const apart = names?.includes("own")
      ? OTHER_KEYS.filter((name) => !names.includes(name))
      : (names ?? []);
    for (const name of apart) otherKeys.set(otherKeyId(instanceId, name), "not read yet");
    for (const model of isPooled ? listed : [asked])
      yield* noteFailure({ instanceId, model, gatewayKey }, (account, key, ask) => {
        const isUnconfirmed = !account.login && !isOpenCode(key);
        if (kind !== "usage_limit" || resetsAt === undefined || account.models || isUnconfirmed) {
          account.outs.set(scope ?? scopeOf(account, key, ask.model), {
            ...known,
            standing: "restored",
            nextAt: now,
            trialAt: 0,
            ask,
          });
          return;
        }
        const hold = { at: since, reset: resetsAt, auth: account.login?.auth };
        account.limitMessage = message;
        account.limitedAt = since;
        if (scope === undefined && !isPooled) account.quota = hold;
        else account.modelResets.set(ask.model, { ...hold, model: ask.model });
      });
  });

  if (providers) {
    const byKey = yield* providers.outagesByKey;
    const known = (yield* providers.getProviders).map((provider) => ({
      provider,
      outages: byKey.get(provider.instanceId) ?? provider.outages ?? [],
    }));
    published = new Map(
      known.flatMap(({ provider, outages }) =>
        outages.length ? [[provider.instanceId, outages] as const] : [],
      ),
    );
    for (const { provider, outages } of known)
      for (const outage of outages) yield* restoreOutage(provider, outage);
  }
  yield* dispatch.pipe(Effect.forever, Effect.forkScoped);
  yield* followKeys.pipe(Effect.forever, Effect.forkScoped);

  const blocksOf = Effect.fn("DelegateLaunches.blocksOf")(function* (
    blocked: (
      account: Account,
      models: ReadonlyArray<ServerProviderModel>,
      now: number,
      isPool: boolean,
    ) => ReadonlyArray<ServerProviderModel | null>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const blocks: StartBlock[] = [];
    for (const { instanceId, snapshot } of yield* instances.listInstances) {
      const { key: binding } = yield* accountKey(instanceId);
      const held = accountsOf(binding);
      if (!held.length) continue;
      const isPool = isOpenCode(binding);
      const { models } = yield* snapshot.getSnapshot;
      const byKey = namesByKey(instanceId);
      for (const { account, gatewayKey } of held) {
        const named = byKey.get(gatewayKey);
        if (!named) continue;
        const names = byKey.size > 1 ? named : [null];
        const own = isPool
          ? models.filter(({ slug }) => accounts.get(launchKey(binding, slug)) === account)
          : models;
        for (const model of blocked(account, own, now, isPool)) {
          // A delegate's run keeps the model name its parent typed, which can be an alias.
          const slugs = model ? [model.slug, ...(model.aliases ?? [])] : [null];
          for (const slug of slugs) for (const name of names) blocks.push([instanceId, slug, name]);
        }
      }
    }
    return blocks;
  });

  return DelegateLaunches.of({
    quotaBlocks: blocksOf((account, models, now, isPool) => {
      if (!isPool) {
        const loginHeld = quotaDeadline(account.quota) > now;
        if (loginHeld && !account.models?.values().some(({ serves }) => serves)) return [null];
        if (!loginHeld && !account.modelResets.size && !account.outs.size) return [];
      }
      return models.filter(({ slug }) => isHeld(account, slug, now));
    }),
    budgetBlocks: blocksOf((account, models, now) =>
      account.outs.size ? models.filter(({ slug }) => budgetHolds(account, slug, now)) : [],
    ),
    isBudgetClosed: Effect.fn("DelegateLaunches.isBudgetClosed")(
      function* (instanceId, requested, gatewayKey) {
        const model = yield* canonicalModel(instanceId, requested);
        const { key } = yield* accountAt(instanceId, model, gatewayKey);
        const account = accounts.get(key);
        return account !== undefined && budgetHolds(account, model, yield* Clock.currentTimeMillis);
      },
    ),
    acquire: Effect.fn("DelegateLaunches.acquire")(
      function* (instanceId, parent, attemptId, slot, requested, checkout, options) {
        const model = yield* canonicalModel(instanceId, requested);
        const ready = yield* Deferred.make<void, DelegateStartRefused>();
        const limits = yield* Queue.sliding<number | null>(1);
        const readGatewayKey = slot.readGatewayKey ?? Effect.succeed("own" as const);
        const gatewayKey = yield* readGatewayKey;
        const { binding, key, provider } = yield* accountForStart(instanceId, model, gatewayKey);
        const job = yield* Effect.acquireRelease(
          Effect.sync(() => {
            movePending((id) => (id === instanceId ? binding : undefined));
            const account = accountFor(key);
            if (provider) updateLogin(account, provider);
            const queued: Job = {
              parent,
              arrival: ++sequence,
              parentTurn: sequence,
              ...(slot.resumesBudget && { budgetOrder: null }),
              instanceId,
              gatewayKey,
              model,
              options,
              account,
              attemptId,
              slot,
              ready,
              limits,
              limitedUntil: null,
              checkout,
            };
            account.pending.add(queued);
            return queued;
          }),
          (job) =>
            Effect.gen(function* () {
              const { account } = job;
              if (
                !account.pending.delete(job) &&
                account.launches.get(attemptId)?.acceptedAt === undefined
              ) {
                account.launches.delete(attemptId);
              }
              yield* signal;
            }),
        );
        const wait = Effect.gen(function* () {
          if (slot.setResendWaiting) yield* slot.setResendWaiting(true);
          yield* slot.release;
          yield* signal;
          const { setLimitedUntil } = slot;
          const showing = setLimitedUntil
            ? yield* Queue.take(job.limits).pipe(
                Effect.flatMap((until) => quiescence.busy(setLimitedUntil(until))),
                Effect.forever,
                Effect.forkScoped,
              )
            : undefined;
          const settled = Effect.gen(function* () {
            if (showing) yield* Fiber.interrupt(showing);
            if (setLimitedUntil) yield* setLimitedUntil(null);
            if (slot.setResendWaiting) yield* slot.setResendWaiting(false);
          });
          yield* quiescence.waiting(Deferred.await(job.ready)).pipe(Effect.tapError(() => settled));
          yield* settled;
        }).pipe(Effect.scoped);
        yield* wait;
        const retry = Effect.gen(function* () {
          const gatewayKey = yield* readGatewayKey;
          const current = yield* accountForStart(instanceId, model, gatewayKey);
          // Transfer the grant back into the queue without a gap for a younger sibling.
          job.account.launches.delete(attemptId);
          movePending((id) => (id === instanceId ? current.binding : undefined));
          job.gatewayKey = gatewayKey;
          job.account = accountFor(current.key);
          job.ready = Deferred.makeUnsafe<void, DelegateStartRefused>();
          job.limitedUntil = null;
          job.account.pending.add(job);
          yield* wait;
        });
        const valid = Effect.fnUntraced(function* (sessionsKey: GatewayKeyName) {
          const current = yield* accountAt(instanceId, model, sessionsKey);
          const { account } = job;
          if (accounts.get(current.key) !== account) return false;
          if (current.provider) updateLogin(account, current.provider);
          const now = yield* Clock.currentTimeMillis;
          const launch = account.launches.get(attemptId);
          if (!launch || launch.phase === "stale" || isJobBlocked(account, job, now)) return false;
          if (isPastTheGate(account, job, now)) {
            launch.phase = "starting";
            launch.checkout = undefined;
            return true;
          }
          if (launch.phase === "starting") return true;
          const { pressure } = account;
          if (
            pressure.phase !== "healthy" &&
            (pressure.nextAt > now || recentLaunches(account) >= pressure.limit)
          )
            return false;
          // Checkout waits can outlast their worker reservation. When git releases
          // several waiters, charge capacity in lease order, even for older grants.
          let occupied = 0;
          let local = 0;
          for (const owner of accounts.values()) {
            for (const other of owner.launches.values()) {
              if (other.acceptedAt !== undefined || other.phase === "granted") continue;
              if (other.launchedAt + OBSERVATION_MS > now) occupied++;
              if (owner === account && other.phase === "starting") local++;
            }
          }
          if (occupied >= slot.capacity || local >= slot.capacity) return false;
          launch.launchedAt = now;
          launch.phase = "starting";
          launch.checkout = undefined;
          account.pressure = transition(pressure, now, { type: "launch" });
          yield* signal;
          return true;
        });
        return { valid, retry };
      },
    ),
    startFailed,
    check,
    lookNow,
    accepted: Effect.fn("DelegateLaunches.accepted")(function* (attemptId, instanceId) {
      if (instanceId && startFailures.delete(instanceId)) yield* signal;
      for (const account of accounts.values()) {
        const launch = account.launches.get(attemptId);
        if (!launch || launch.acceptedAt !== undefined) continue;
        if (launch.phase === "stale") account.launches.delete(attemptId);
        else launch.acceptedAt = yield* Clock.currentTimeMillis;
        return yield* signal;
      }
    }),
    observe: Effect.fn("DelegateLaunches.observe")(function* (instanceId, item, context) {
      const timing = retryAt(item, context?.rateLimited === true, context?.timedRetries);
      const now = yield* Clock.currentTimeMillis;
      const restoring = "resetAt" in item;
      const isRetrying = !restoring && item.status === "running" && item.retry !== undefined;
      const failed =
        !restoring && (isRetrying || item.status === "failed")
          ? failureOut(item.failure, now)
          : undefined;
      const mayHideReason =
        !failed && isRetrying && item.failure.code === CLAUDE_RETRY_WITHOUT_REASON;
      if (!timing && !failed && !mayHideReason) return;
      const model = yield* canonicalModel(instanceId, restoring ? item.model : context?.model);
      const modelCooldown = context?.modelCooldown && {
        ...context.modelCooldown,
        model: yield* canonicalModel(instanceId, context.modelCooldown.model),
      };
      const instance = restoring ? yield* instances.getInstance(instanceId) : undefined;
      // Claude can report a known account limit alongside an undated model limit.
      if (restoring && !item.resetAt && instance?.driverKind !== "claudeAgent") return;
      const reset = modelCooldown
        ? Date.parse(modelCooldown.accountResetAt ?? "") || 0
        : (timing?.reset ?? 0);
      const checkQuota =
        restoring ||
        reset > now ||
        modelCooldown?.accountResetAt === null ||
        (!modelCooldown && "failure" in item && item.failure.class === "usage_limit");
      const snapshots = providers ? yield* providers.getProviders : [];
      const { latest, sources } = yield* accountSnapshots(snapshots);
      const source = sources.get(instanceId) ?? (yield* accountKey(instanceId));
      const gatewayKey = (restoring ? item.gatewayKey : context?.gatewayKey) ?? "own";
      yield* noticeKey(instanceId, gatewayKey);
      const key = launchKey(onKey(source.key, gatewayKey), model);
      const current = latest.get(launchKey(source.key, model));
      const account = accountFor(key);
      for (const report of current ?? []) updateLogin(account, report);
      const auth = account.login?.auth ?? source.provider?.auth;
      const retryLogin = !restoring && item.status === "running" ? auth : undefined;
      const sessionCurrent = context?.isUsageLoginCurrent?.(retryLogin);
      if (sessionCurrent === false) return yield* signal;
      // A running retry from a fresh session can precede its own alias's login report.
      if (
        !restoring &&
        !(sessionCurrent && retryLogin?.email && retryLogin.workspaceId) &&
        source.provider &&
        auth &&
        loginChanged(source.provider.auth, auth)
      )
        return yield* signal;
      // It can pass on one full account's time although others behind it still serve.
      if (isEndpoint(auth)) holdByModel(account);
      const isOnAnotherKey = account.models !== undefined && context?.isProviderSubagent === true;
      const ask = model ? { instanceId, model, options: context?.options, gatewayKey } : undefined;
      const failures = isRetrying ? 0 : 1;
      if (failed && ask && !isOnAnotherKey)
        suspect(account, key, ask, { ...failed, failures }, now);
      if (
        mayHideReason &&
        ask &&
        isEndpoint(auth) &&
        context?.isProviderSubagent !== true &&
        !outFor(account, ask.model) &&
        !heardLately(account, ask.model, now)
      )
        yield* startLook(account, key, ask);
      if (!timing) return yield* signal;
      const { at, until } = timing;
      const googlePlan =
        !account.models && source.provider && isGooglePlan(source.provider)
          ? source.provider
          : undefined;
      if (googlePlan && restoring) {
        if (!modelBlocked(account, model))
          account.pressure = transition(account.pressure, now, { type: "probe" });
        return yield* signal;
      }
      if (!checkQuota && !modelCooldown) {
        limit(account, now, until);
        return yield* signal;
      }
      if (isOnAnotherKey) return yield* signal;
      if (!restoring && account.models) {
        const isDelegated = context?.isDelegated === true;
        refuse(account, { ...(model && { model }), isDelegated }, now, reset > now);
        if (!failed && ask) {
          const resetsAt =
            [reset, Date.parse(modelCooldown?.resetAt ?? "")].find((at) => at > now) ??
            failureResetsAt(item.failure, now);
          const { message } = item.failure;
          suspect(account, key, ask, { kind: "usage_limit", message, resetsAt, failures }, now);
        }
      } else if (!restoring) {
        account.limitedAt = now;
        account.limitMessage = item.failure.message;
      }
      // Persisted failures identify an instance, not its current login. After a
      // restart only the current account's own exhausted windows can set a deadline.
      const awaitingProbe =
        restoring && (yield* instance?.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false));
      const hold: QuotaHold = {
        ...(restoring && { candidateUntil: reset }),
        ...(awaitingProbe && { probeUntil: Math.min(reset || Infinity, now + OBSERVATION_MS) }),
        auth: restoring ? undefined : auth,
        at,
        reset: restoring ? 0 : reset,
        ...(!restoring && isReported({ reset }, current ?? [], now) && { reported: true }),
      };
      const sharedQuota =
        googlePlan && model && !modelCooldown ? quotaShared(googlePlan, model) : undefined;
      const held = modelCooldown?.resetAt
        ? {
            model: modelCooldown.windowId ? { id: modelCooldown.windowId } : modelCooldown.model,
            reset: Date.parse(modelCooldown.resetAt),
          }
        : sharedQuota && { model: sharedQuota, reset };
      if (held) {
        const id = typeof held.model === "string" ? held.model : held.model.id;
        const previous = account.modelResets.get(id);
        const reported =
          (previous?.reported && previous.reset > now) || isReported(held, current ?? [], now);
        if (held.reset > Math.max(now, previous?.reset ?? 0))
          account.modelResets.set(id, { ...held, at, auth, ...(reported && { reported: true }) });
      }
      if (current) reconcileModels(account, current, now, at);
      if (sharedQuota && reset <= now) limit(account, now, until);
      if (sharedQuota || !checkQuota) return yield* signal;
      const quota = current ? reconcileQuota(hold, current, now) : hold;
      if (quota) {
        const previous = account.quota;
        if (!previous || quota.reset > previous.reset)
          account.quota = {
            ...quota,
            ...(previous?.reported && previous.reset > now && { reported: true }),
          };
        else if (!previous.reset && !quota.reset) {
          account.quota = {
            ...(previous.at > quota.at ? previous : quota),
            ...(restoring &&
              previous.candidateUntil !== undefined && {
                candidateUntil: Math.max(previous.candidateUntil, reset),
              }),
            probeUntil: Math.max(previous.probeUntil ?? 0, quota.probeUntil ?? 0),
          };
        }
      }
      if (!restoring || quota?.reset) limit(account, now, until);
      else if (quota) account.pressure = transition(account.pressure, now, { type: "probe" });
      yield* signal;
    }),
    finish: Effect.fn("DelegateLaunches.finish")(function* (attemptId, succeeded, answered) {
      if (!accounts.size) return;
      const now = yield* Clock.currentTimeMillis;
      for (const account of accounts.values()) {
        const launch = account.launches.get(attemptId);
        if (!launch) continue;
        account.launches.delete(attemptId);
        if (succeeded && launch.phase !== "stale")
          account.pressure = transition(account.pressure, now, {
            type: "success",
            launchedAt: launch.launchedAt,
          });
        break;
      }
      if (succeeded && answered) {
        const { instanceId, startedAt, gatewayKey = "own" } = answered;
        const model = yield* canonicalModel(instanceId, answered.model);
        const { key } = yield* accountAt(instanceId, model, gatewayKey);
        const account = accounts.get(key);
        if (account) {
          lift(account, model, startedAt, now);
          if (endOutages(account, model, startedAt, now))
            lookOnOtherKeys(key, { instanceId, model, options: undefined, gatewayKey }, now);
          const state = account.models?.get(model);
          if (state?.serves && answered.isDelegated) state.tries = 0;
        }
      }
      yield* signal;
    }),
  });
});

export const layer = Layer.effect(DelegateLaunches, make);
