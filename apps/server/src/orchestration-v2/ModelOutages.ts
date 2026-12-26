import {
  type GatewayKeyName,
  type ModelSelection,
  OrchestrationV2ProviderFailure,
  type ProviderInstanceId,
  type ProviderOutage,
  type ProviderOutageKind,
  type TextGenerationError,
} from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  classifyProviderOutage,
  gatewayOpensInMs,
  isGatewayText,
  outageFixUrl,
  outageVendors,
  providerWords,
  resetAfterMs,
} from "@t3tools/provider-core/server/outage";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

export const EVERY_MODEL = "";
const SAME_RESET_MS = 60_000;

export interface Ask {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly options: ModelSelection["options"];
  readonly gatewayKey: GatewayKeyName;
}

export interface Out {
  kind: ProviderOutageKind;
  message: string | undefined;
  readonly since: number;
  resetsAt: number | undefined;
  readonly vendors: ReadonlyArray<string> | undefined;
  standing: "suspected" | "restored" | "refused" | "byRuns";
  failures: number;
  refusedAt: number;
  lookedAt: number;
  nextAt: number;
  tries: number;
  trialAt: number;
  readonly ask: Ask;
}

export type LookAnswer =
  | { readonly type: "answered" }
  | { readonly type: "silent" }
  | { readonly type: "unaskable" }
  | {
      readonly type: "refused";
      readonly kind: ProviderOutageKind;
      readonly message: string | undefined;
      readonly resetsAt: number | undefined;
      readonly vendors?: ReadonlyArray<string>;
      readonly isNamed: boolean;
      readonly namesItsEnd: boolean;
    };

type KnownOut = Out & { readonly standing: Exclude<Out["standing"], "suspected"> };

export const isOut = (out: Out | undefined): out is KnownOut =>
  out !== undefined && out.standing !== "suspected";

export const isLimit = (kind: ProviderOutageKind) =>
  kind === "usage_limit" || kind === "key_budget";

const CLI_ERROR = /^(?:Claude|Codex) CLI command failed: /u;
const USAGE_LIMIT_TEXT = /\b(?:usage|rate|session|weekly) limit\b|\bquota\b|\blimit reached\b/iu;

function cliErrorText(detail: string) {
  const text = detail.replace(CLI_ERROR, "");
  const lastError = text.split("\n").findLast((line) => line.startsWith("ERROR: "));
  return lastError?.slice("ERROR: ".length) ?? text;
}

const isProviderFailure = Schema.is(OrchestrationV2ProviderFailure);

function namedByProvider(failure: OrchestrationV2ProviderFailure) {
  const words = providerWords(failure.message);
  return failure.outage ?? (isGatewayText(words) ? classifyProviderOutage(words) : undefined);
}

function readFailure({ cause, detail, resetAt }: TextGenerationError, now: number) {
  if (isProviderFailure(cause))
    return {
      named: namedByProvider(cause),
      isUsageLimit: cause.class === "usage_limit",
      message: cause.message,
      resetsAt: failureResetsAt(cause, now),
    };
  const text = cliErrorText(detail);
  const words = providerWords(text);
  const failure = makeProviderFailure({ message: words.text, providerText: text });
  const resetsAt = resetAt ? Date.parse(resetAt) : now + (resetAfterMs(words.text) ?? NaN);
  return {
    named:
      failure.outage ??
      (failure.class === "usage_limit" ? failure.class : makeProviderFailure({ cause }).outage),
    isUsageLimit: words.status === 429 || USAGE_LIMIT_TEXT.test(words.text),
    message: failure.message,
    resetsAt: resetsAt > now ? resetsAt : undefined,
  };
}

export function lookAnswer(error: TextGenerationError, now: number): LookAnswer {
  if (error.answered === true) return { type: "answered" };
  const { named, isUsageLimit, message, resetsAt } = readFailure(error, now);
  const kind = named ?? (isUsageLimit ? "usage_limit" : undefined);
  if (kind === undefined) return { type: "silent" };
  return {
    type: "refused",
    kind,
    message,
    resetsAt,
    isNamed: named !== undefined,
    namesItsEnd: error.resetAt !== undefined,
  };
}

export function failureResetsAt(
  { message, resetAt }: Pick<OrchestrationV2ProviderFailure, "message" | "resetAt">,
  now: number,
  failedAt = now,
) {
  const reset =
    resetAt == null ? failedAt + (gatewayOpensInMs(message) ?? NaN) : Date.parse(resetAt);
  return reset > now ? reset : undefined;
}

export function failureOut(failure: OrchestrationV2ProviderFailure, now: number, failedAt = now) {
  const { outage: kind, message } = failure;
  return kind && { kind, message, resetsAt: failureResetsAt(failure, now, failedAt) };
}

export function asUsageLimit(
  { outage, ...failure }: OrchestrationV2ProviderFailure,
  resetAt: string,
): OrchestrationV2ProviderFailure {
  return {
    ...failure,
    class: "usage_limit",
    resetAt,
    ...(outage && outage !== "no_usable_login" && { outage }),
  };
}

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

export function toProviderOutage(
  out: Pick<Out, "kind" | "message" | "since" | "resetsAt"> & Partial<Pick<Out, "vendors">>,
  model: string | undefined,
  now: number,
  waitMs: number,
  gatewayKeys?: ReadonlyArray<GatewayKeyName>,
): ProviderOutage {
  const { kind, message, since, resetsAt } = out;
  const named = message === undefined ? [] : outageVendors(message);
  const vendors = named.length > 0 ? named : (out.vendors ?? []);
  const isFixable = kind === "billing" || kind === "sign_in";
  const fixUrl = isFixable && message !== undefined ? outageFixUrl(message) : undefined;
  const ends = resetsAt !== undefined && resetsAt > now ? resetsAt : undefined;
  return {
    kind,
    ...(model && { model }),
    since: iso(since),
    ...(message !== undefined && { message }),
    ...(ends !== undefined && { resetsAt: iso(ends) }),
    ...(fixUrl !== undefined && fixUrl.length <= 2_048 && { fixUrl }),
    ...(vendors.length > 0 && { vendors }),
    ...(isLimit(kind) && ends !== undefined && ends - now <= waitMs && { startsWait: true }),
    ...(gatewayKeys && { gatewayKeys }),
  };
}

function isSameReset(left: string | undefined, right: string | undefined) {
  if (left === undefined || right === undefined) return left === right;
  return Math.abs(Date.parse(left) - Date.parse(right)) < SAME_RESET_MS;
}

export function withoutNews(
  previous: ReadonlyArray<ProviderOutage>,
  current: ReadonlyArray<ProviderOutage>,
): ReadonlyArray<ProviderOutage> {
  const outages = current.map((outage) => {
    const known = previous.find(
      ({ kind, model, gatewayKeys }) =>
        kind === outage.kind &&
        model === outage.model &&
        gatewayKeys?.join() === outage.gatewayKeys?.join(),
    );
    if (!known) return outage;
    return known.vendors?.join() === outage.vendors?.join() &&
      known.fixUrl === outage.fixUrl &&
      known.startsWait === outage.startsWait &&
      isSameReset(known.resetsAt, outage.resetsAt)
      ? known
      : { ...outage, since: known.since };
  });
  return outages.length === previous.length &&
    outages.every((outage, index) => outage === previous[index])
    ? previous
    : outages;
}
