import * as DateTime from "effect/DateTime";

import type { UnclaimedAppCalls } from "../../../appKeys/AppKeys.ts";
import type {
  GatewayBudgetChange,
  GatewayBudgetChangeRequest,
  GatewayBudgetEvent,
  GatewayBudgetForecast,
  GatewayBudgetKey,
  GatewayBudgetProvider,
  GatewayBudgetsOn,
} from "../../../gatewayBudget/GatewayBudgetApi.ts";
import type {
  GatewayBudgetChangeRefusedError,
  GatewayBudgetUnavailableError,
} from "../../../gatewayBudget/GatewayBudgetClient.ts";

const MAX_GATEWAY_TEXT = 300;
const MAX_EVENTS = 10;
const MAX_STRANGERS = 10;

export const oneLine = (text: string, most = MAX_GATEWAY_TEXT) => {
  const line = text.replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  const characters = [...line];
  return characters.length > most ? `${characters.slice(0, most - 1).join("")}…` : line;
};

const time = (value: DateTime.Utc) => DateTime.formatIso(value).replace(/:\d{2}(?:\.\d+)?Z$/, "Z");
const timeOrUnknown = (value: DateTime.Utc | null) => (value === null ? "unknown" : time(value));

const dollars = (value: number) => {
  const size = Math.abs(value);
  return `${value < 0 ? "-" : ""}$${Number.isInteger(size) ? size : size.toFixed(2)}`;
};
const dollarsOrUnknown = (value: number | null) => (value === null ? "unknown" : dollars(value));

const sentence = (...parts: ReadonlyArray<string | false | null>) =>
  parts.filter((part) => typeof part === "string" && part !== "").join(" ");

export type NameThread = (threadId: string) => string;

const madeBy = (thread: string | null, reason: string | null, nameThread: NameThread) =>
  sentence(
    thread !== null && `by ${nameThread(thread)}`,
    reason !== null && `(${oneLine(reason)})`,
  );

const closedReasons: ReadonlyMap<string, string> = new Map([
  ["used", "it was used up"],
  ["swarm_back", "the limited keys were busy again"],
  ["stale", "the levels were too old to go by"],
]);

const spareLine = (spare: GatewayBudgetProvider["spare"]) => {
  if (spare === null) return "Spare: unknown. Wait: spare keys may be refused.";
  if (spare.open && spare.usd_now === null) {
    return "Spare: open, but how much is unknown. Wait: spare keys are refused until it is known.";
  }
  const expected =
    spare.usd_expected === null
      ? "What to expect is unknown."
      : `${dollars(spare.usd_expected)} expected${spare.expected_until === null ? "" : ` by ${time(spare.expected_until)}`}.`;
  if (spare.open) {
    return sentence(
      `Spare: open${spare.since === null ? "" : ` since ${time(spare.since)}`}, ${dollarsOrUnknown(spare.usd_now)} now.`,
      expected,
    );
  }
  const why = spare.closed_reason;
  return sentence(
    `Spare: closed${spare.last_closed_at === null ? "" : ` since ${time(spare.last_closed_at)}`}${why === null ? "" : `, ${closedReasons.get(why) ?? oneLine(why)}`}.`,
    spare.opens_at_usd !== null && `Opens when limited keys have ${dollars(spare.opens_at_usd)}.`,
    `Not before: ${timeOrUnknown(spare.earliest_open_at)}.`,
    expected,
  );
};

const enforcedText = (
  { enforcing, pot }: GatewayBudgetProvider,
  { enforce, limits }: GatewayBudgetsOn,
) => {
  if (limits?.on === false) return "Limits are off: limited keys are not refused.";
  if (enforcing === null) return "Whether limits are enforced here is unknown.";
  if (!enforcing) {
    return `Not enforced${enforce === "off" ? "" : " yet"}: limited keys are not refused here, spare keys are.`;
  }
  return pot === null
    ? "Limits are enforced, but not while what is left is unknown: until then limited keys are not refused, spare keys are."
    : "Limits are enforced.";
};

const enforcingLine = (provider: GatewayBudgetProvider, status: GatewayBudgetsOn) => {
  const { error_check: check } = provider;
  return sentence(
    enforcedText(provider, status),
    check !== null &&
      `Error check: ${check.good} of ${check.blocks} blocks good, ${check.needed} needed.`,
    check !== null &&
      check.failing_since !== null &&
      `It fails since ${time(check.failing_since)}.`,
  );
};

const potLine = (
  { pot, pace_usd_per_hour: pace }: GatewayBudgetProvider,
  { changes, limits }: GatewayBudgetsOn,
) => {
  const closed = pot !== null && limits?.on !== false && (pot.usd <= 0 || pot.opens_at !== null);
  const extras = changes.filter(({ op }) => op === "extra");
  return sentence(
    pot === null
      ? "Limited keys: what they have left is unknown."
      : `Limited keys share ${dollars(pot.usd)} now, ${dollars(pot.cap_usd)} at most.`,
    closed &&
      (pot.opens_at === null
        ? "When it opens again is unknown."
        : `Opens again ${time(pot.opens_at)}.`),
    pace !== null && `${dollars(pace)} is added an hour.`,
    extras.length > 0 &&
      "Beyond this they may spend what is left of the extra under Changes in force.",
  );
};

const redeemBlockedBy = new Map([
  ["no_organization_id", "its organization id is missing"],
  ["unread", "it has no reading from the last hour"],
]);

const loginLine = (login: GatewayBudgetProvider["logins"][number]) => {
  const percent = (value: number | null) => (value === null ? "unknown" : `${value}%`);
  const resets =
    login.free_resets === null
      ? ", free resets unknown"
      : login.free_resets > 0
        ? `, ${login.free_resets} free reset${login.free_resets === 1 ? "" : "s"} (expires ${timeOrUnknown(login.free_reset_expires_at)})`
        : "";
  const redeemBlocked =
    login.redeem_blocked === null
      ? ""
      : `, blocks nitro from using a free reset: ${redeemBlockedBy.get(login.redeem_blocked) ?? oneLine(login.redeem_blocked, 80)}`;
  return `Login ${oneLine(login.index, 40)} (${oneLine(login.login, 80)}): ${login.enabled ? "" : "switched off, "}${percent(login.used_percent)} used, resets ${timeOrUnknown(login.resets_at)}, ${percent(login.held_percent)} held and ${percent(login.cushion_percent)} cushion${resets}${redeemBlocked}`;
};

const refusedFor = {
  pace: "over the pace",
  hold: "held for guaranteed keys",
  spare: "no spare",
  empty: "every login spent",
} as const;

const refusedText = ({ refused }: GatewayBudgetKey) => {
  if (refused === null) return "Refused today: unknown.";
  const reasons = (["pace", "hold", "spare", "empty"] as const)
    .filter((reason) => refused[reason] > 0)
    .map((reason) => `${refused[reason]} ${refusedFor[reason]}`);
  return `Refused today: ${reasons.length === 0 ? "none" : reasons.join(", ")}.`;
};

const keyLine = (key: GatewayBudgetKey, nameThread: NameThread) => {
  const changed =
    key.mode !== key.mode_in_file || key.mode_until !== null
      ? ` until ${timeOrUnknown(key.mode_until)} ${madeBy(key.set_by_thread, key.reason, nameThread)}, else ${oneLine(key.mode_in_file, 40)}`
      : "";
  const guarantees = Object.entries(key.guarantee ?? {}).map(
    ([provider, guarantee]) =>
      `Guaranteed on ${oneLine(provider, 40)}: ${dollars(guarantee.left_usd)} left of ${dollars(guarantee.day_usd)} today.`,
  );
  return sentence(
    `${oneLine(key.key, 80)}: ${oneLine(key.mode, 40)}${changed}.`,
    `${dollars(key.today.usd)} today, ${dollars(key.week.usd)} in 7 days.`,
    ...guarantees,
    refusedText(key),
  );
};

const changeLine = (change: GatewayBudgetChange, nameThread: NameThread) => {
  const value =
    change.op === "extra" && typeof change.value === "number"
      ? dollars(change.value)
      : typeof change.value === "string"
        ? change.value
        : JSON.stringify(change.value);
  return sentence(
    oneLine(change.op, 40),
    change.key !== null && oneLine(change.key, 80),
    oneLine(value, 80),
    `until ${timeOrUnknown(change.until)}`,
    madeBy(change.thread, change.reason, nameThread),
  );
};

const eventLine = (event: GatewayBudgetEvent) => {
  const { count, message } = event.detail ?? {};
  return sentence(
    `${time(event.at)}:`,
    oneLine(event.kind, 40).replaceAll("_", " "),
    event.provider !== null && oneLine(event.provider, 40),
    event.key !== null && oneLine(event.key, 80),
    event.reason !== null && `(${oneLine(event.reason, 80)})`,
    typeof count === "number" && `x${count}`,
    typeof message === "string" && oneLine(message),
  );
};

const listed = (title: string, lines: ReadonlyArray<string>) =>
  lines.length === 0 ? [] : [[title, ...lines.map((line) => `- ${line}`)].join("\n")];

const problemsList = ({ problems }: Pick<GatewayBudgetsOn, "problems">) =>
  listed(
    "Problems",
    problems.map(({ message }) => oneLine(message)),
  );

const boundsText = ({ agent_bounds: bounds }: GatewayBudgetsOn) =>
  bounds === null
    ? "What agents may still add today is unknown."
    : `Agents have added ${dollars(bounds.extra_usd_used)} of today's ${dollars(bounds.extra_usd_max)} and used ${bounds.redemptions_used} of ${bounds.redemptions_max} free resets. The day renews at ${timeOrUnknown(bounds.renews_at)}. A change lasts ${bounds.max_minutes} minutes at most.`;

export const statusText = (status: GatewayBudgetsOn, nameThread: NameThread) => {
  const { limits } = status;
  const limitsLine =
    limits === null
      ? "Whether limits are on is unknown."
      : limits.on
        ? status.providers.length > 0 &&
          status.providers.every(({ enforcing }) => enforcing === false)
          ? "Limits are off: no provider enforces yet. A spare key is refused all the same."
          : "Limits are on."
        : `${sentence(`Limits are off until ${timeOrUnknown(limits.off_until)}`, madeBy(limits.set_by_thread, limits.reason, nameThread))}.`;
  const seesAll = status.you.role === "manager";
  return [
    [
      `Gateway budget at ${time(status.now)}. Times are UTC, dollars API list price.`,
      sentence(
        limitsLine,
        `Oldest level reading: ${timeOrUnknown(status.levels_read_at)}.`,
        status.levels_stale === null
          ? "Whether every login has one from the last hour is unknown."
          : status.levels_stale && "At least one login has none from the last hour.",
      ),
      boundsText(status),
    ].join("\n"),
    ...status.providers.map((provider) =>
      [
        `${oneLine(provider.provider, 40)}: ${enforcingLine(provider, status)}`,
        `- ${potLine(provider, status)}`,
        `- ${spareLine(provider.spare)}`,
        ...provider.logins.map((login) => `- ${loginLine(login)}`),
      ].join("\n"),
    ),
    ...listed(
      `Keys (${seesAll ? "" : `only this server's own, ${oneLine(status.you.key, 80)}, is shown; `}today is New York's day)`,
      status.keys.map((key) => keyLine(key, nameThread)),
    ),
    ...listed(
      "Changes in force",
      status.changes.map((change) => changeLine(change, nameThread)),
    ),
    ...listed(
      `Last 24 hours${status.events.length > MAX_EVENTS ? `, the newest ${MAX_EVENTS} of ${status.events.length}` : ""}`,
      status.events.slice(-MAX_EVENTS).map(eventLine),
    ),
    ...problemsList(status),
    ...listed(
      "Models without a price, counted at their provider's dearest",
      status.unpriced_models.length === 0
        ? []
        : [oneLine(status.unpriced_models.map((model) => oneLine(model, 80)).join(", "), 600)],
    ),
  ].join("\n\n");
};

export const onNoThreadText = (unclaimed: UnclaimedAppCalls | null): ReadonlyArray<string> => {
  if (unclaimed === null) return [];
  const { usd, partial, strangers } = unclaimed;
  const largest = strangers.toSorted((left, right) => right.usd - left.usd);
  const more = largest.length - MAX_STRANGERS;
  return [
    [
      sentence(
        `On this key, but on no thread: about ${dollars(usd)} today.`,
        partial &&
          "A linked machine did not answer or runs an older T3 Code, so some of it can be that machine's threads.",
      ),
      ...(largest.length === 0
        ? []
        : [
            "App keys T3 Code did not make, each with all it ever used, not only today:",
            ...largest
              .slice(0, MAX_STRANGERS)
              .map((stranger) => `- ${oneLine(stranger.label, 80)}: ${dollars(stranger.usd)}`),
            ...(more > 0 ? [`- and ${more} more`] : []),
          ]),
    ].join("\n"),
  ];
};

export const forecastText = (
  forecast: Extract<GatewayBudgetForecast, { readonly enabled: true }>,
) =>
  [
    `Gateway forecast from ${time(forecast.now)}, ${forecast.hours} hours ahead. Times are UTC, dollars API list price.`,
    ...forecast.providers.map((provider) => {
      const spare =
        provider.spare_now_usd === null
          ? "Spare now is unknown. Wait: spare keys are refused until it is known."
          : provider.spare_now_usd > 0
            ? `Spare now: ${dollars(provider.spare_now_usd)}.`
            : `No spare now, ${provider.spare_opens_at === null ? "and when it opens is unknown" : `expected to open ${time(provider.spare_opens_at)}`}.`;
      return sentence(
        `${oneLine(provider.provider, 40)}: ${spare}`,
        `Spare over these hours: ${dollarsOrUnknown(provider.spare_expected_usd)}.`,
        `Limited keys may spend: ${dollarsOrUnknown(provider.limited_expected_usd)}.`,
        ...provider.resets_expiring.map(
          (reset) =>
            `A free reset of login ${oneLine(reset.index, 40)} (${oneLine(reset.login, 80)}) expires ${time(reset.at)}.`,
        ),
      );
    }),
    "Start only work that fits in what is expected. It moves with what the other keys spend.",
  ].join("\n");

export const budgetsOffText = (off: Pick<GatewayBudgetsOn, "problems">) =>
  [
    "The gateway's budgets are off: it limits no key, so a usage limit is the provider's own.",
    ...problemsList(off),
  ].join("\n\n");

export const readerKeyText =
  "The key on this server may only read. The budget is changed on the server that holds the gateway's manager key, by the thread the user picked there.";

export const notConfiguredText =
  "This T3 Code is not connected to a gateway's budget, so it can't tell whether a usage limit is a gateway's or the provider's own. The user connects it in Settings → Providers.";

export const nobodyMayChangeText =
  "Nobody may change the gateway budget here until the user picks the thread for it in Settings → Providers.";

export type ManagingThread =
  | { readonly _tag: "Here"; readonly title: string }
  | { readonly _tag: "Gone" }
  | { readonly _tag: "Unread" };

export const onlyThreadMayChangeText = (managing: ManagingThread) => {
  switch (managing._tag) {
    case "Here":
      return `Only the thread "${oneLine(managing.title, 120)}" may change the gateway budget. Send it what you need.`;
    case "Gone":
      return "Only the thread the user picked may change the gateway budget, and it is no longer here. The user picks another in Settings → Providers.";
    case "Unread":
      return "Only the thread the user picked may change the gateway budget. Its name can't be read right now: try once more in a few minutes.";
  }
};

export const invalidAddressText =
  "The gateway address in Settings → Providers is not valid, so its budget can't be read or changed. The user can correct it there.";

export const keyUnreadableText =
  "The gateway key saved in Settings → Providers can't be read, so the budget can't be read or changed. The user can save it again there.";

const cannotAsk = {
  invalid_access:
    "The gateway's address or key in Settings → Providers is not usable. The user can correct it there.",
  key_rejected:
    "The gateway does not accept the key saved in Settings → Providers. The user can save another there.",
  no_budgets: "The gateway answers, but has no budgets at the address in Settings → Providers.",
  unsupported_version:
    "The gateway's budgets have a version this T3 Code does not know. T3 Code needs an update.",
  unexpected_answer: "The gateway gave an answer this T3 Code can't read.",
  unreachable: "The gateway did not answer.",
} as const satisfies Record<GatewayBudgetUnavailableError["reason"], string>;

export const unavailableText = ({ reason }: GatewayBudgetUnavailableError) =>
  reason === "unreachable"
    ? `${cannotAsk.unreachable} Its budget is unknown for now. Try once more in a few minutes, not at once.`
    : `${cannotAsk[reason]} Asking again won't help.`;

export const changeUnavailableText = ({ reason }: GatewayBudgetUnavailableError) =>
  reason === "unreachable" || reason === "unexpected_answer" || reason === "unsupported_version"
    ? `${cannotAsk[reason]} Whether the change was made is unknown. Read the status in a few minutes. If the change is missing, send it once more just as it was: in this turn it counts once.`
    : `${cannotAsk[reason]} Nothing was changed.`;

const boundTexts: ReadonlyMap<string, (value: number) => string> = new Map([
  ["over_daily_usd", dollars],
  ["over_daily_redemptions", (value) => `${value} free reset${value === 1 ? "" : "s"}`],
  ["too_long", (value) => `${value} minutes`],
]);

export const refusedChangeText = ({
  code,
  explanation,
  bound,
  asked,
}: Pick<GatewayBudgetChangeRefusedError, "code" | "explanation" | "bound" | "asked">) => {
  if (code === "not_manager") {
    return "The key this T3 Code holds may only read the gateway budget, so nothing was changed. The user can save the key that may change it in Settings → Providers.";
  }
  const why = oneLine(explanation, 500).replace(/^Agents have/, "agents have");
  const inUnit = boundTexts.get(code) ?? String;
  return sentence(
    `Gateway budget: ${why}`,
    bound !== null &&
      asked !== null &&
      `The bound is ${inUnit(bound)}, this would make it ${inUnit(asked)}.`,
    code.startsWith("over_daily") &&
      !why.includes("Only the user can raise it") &&
      "Only the user can raise it.",
    "Nothing was changed.",
    code === "not_ready" && "Try once more in a few minutes.",
  );
};

const madeText = (request: GatewayBudgetChangeRequest, change: GatewayBudgetChange) => {
  const until = `until ${timeOrUnknown(change.until)}`;
  switch (request.op) {
    case "mode":
      return request.mode === "default"
        ? `${request.key} is back to its own mode.`
        : `${request.key} is ${request.mode} ${until}.`;
    case "limits":
      return request.state === "on" ? "Limits are on." : `Limits are off ${until}.`;
    case "extra":
      return `Limited keys may spend ${dollars(request.usd)} more ${until}. Asking for the same again in this turn adds nothing.`;
  }
};

export const changedText = (
  request: GatewayBudgetChangeRequest,
  change: GatewayBudgetChange,
  status: GatewayBudgetsOn | null,
) => {
  if (status === null) {
    return `${madeText(request, change)} What is left for today could not be read.`;
  }
  const lasts = change.until !== null;
  const inForce = status.changes.some(({ id }) => id === change.id);
  return sentence(
    lasts && !inForce
      ? "The gateway took this change, but it is not in force now: it has ended or was replaced, or it repeats one from this turn that did. To make it again, give another reason."
      : madeText(request, change),
    boundsText(status),
  );
};
