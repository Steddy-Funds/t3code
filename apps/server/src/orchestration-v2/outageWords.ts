import type { ProviderOutage, ServerProvider } from "@t3tools/contracts";

const QUOTED_CHARS = 400;

const names = new Intl.ListFormat("en", { type: "conjunction" });

const endpointHost = (endpoint: string) =>
  URL.canParse(endpoint) ? new URL(endpoint).host : endpoint;

const minute = (at: string) => `${at.slice(0, 16).replace("T", " ")} UTC`;

function outageReason(
  { kind, vendors, model }: ProviderOutage,
  auth: ServerProvider["auth"] | undefined,
): string {
  const at = auth?.endpoint ? ` at ${endpointHost(auth.endpoint)}` : "";
  const login = vendors?.length ? `${names.format(vendors)} login` : "login";
  switch (kind) {
    case "sign_in":
      return at ? `the ${login}${at} needs a new sign-in` : "its login needs a new sign-in";
    case "billing":
      return `the provider refuses it over billing${at}`;
    case "usage_limit":
      return `its usage limit${at} is used up`;
    case "key_budget":
      return `the key of this provider instance has used up its budget${model ? " for it" : ""}${at}`;
    case "no_usable_login":
      return `no ${login}${at} can serve it, and the endpoint doesn't say why`;
    case "switched_off":
      return `every ${login} for it${at} is switched off`;
    case "not_starting":
      return "its sessions don't start";
  }
}

const outageEnd = ({ resetsAt }: ProviderOutage) =>
  resetsAt ? `It opens again around ${minute(resetsAt)}.` : "When it can run again isn't known.";

const quoted = (message: string) => {
  const words = message.trim();
  const shown = words.length > QUOTED_CHARS ? `${words.slice(0, QUOTED_CHARS).trimEnd()}…` : words;
  return `It said: ${shown}${/[.!?…]$/u.test(shown) ? "" : "."}`;
};

export const outageNote = (
  outage: ProviderOutage,
  auth: ServerProvider["auth"] | undefined,
): string =>
  [
    `Can't run since ${minute(outage.since)}: ${outageReason(outage, auth)}.`,
    outageEnd(outage),
    ...(outage.fixUrl ? [`This page fixes it: ${outage.fixUrl}`] : []),
    ...(outage.startsWait ? ["delegate_task waits for it by itself."] : []),
  ].join(" ");

export function outageSentence(
  outage: ProviderOutage,
  target: {
    readonly instanceId: string;
    readonly auth?: ServerProvider["auth"] | undefined;
  },
): string {
  const what = outage.model
    ? `${outage.model} on provider instance ${target.instanceId}`
    : `Provider instance ${target.instanceId}`;
  return [
    `${what} can't run since ${minute(outage.since)}: ${outageReason(outage, target.auth)}.`,
    ...(outage.message ? [quoted(outage.message)] : []),
    outageEnd(outage),
    ...(outage.fixUrl ? [`This page fixes it: ${outage.fixUrl}`] : []),
  ].join(" ");
}
