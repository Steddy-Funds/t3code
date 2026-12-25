import type { ProviderOutage, ServerProvider } from "@t3tools/contracts";

const names = new Intl.ListFormat("en", { type: "conjunction" });

const endpointHost = (endpoint: string) =>
  URL.canParse(endpoint) ? new URL(endpoint).host : endpoint;

const minute = (at: string) => `${at.slice(0, 16).replace("T", " ")} UTC`;

export function outageReason(
  { kind, vendors }: ProviderOutage,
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
      return `the budget of this provider instance's key${at} is used up`;
    case "no_usable_login":
      return `no ${login}${at} can serve it, and the endpoint doesn't say why`;
    case "switched_off":
      return `every ${login} for it${at} is switched off`;
    case "not_starting":
      return "its sessions don't start";
  }
}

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
  const words = outage.message.trim();
  return [
    `${what} can't run since ${minute(outage.since)}: ${outageReason(outage, target.auth)}.`,
    `It said: ${words}${/[.!?…]$/u.test(words) ? "" : "."}`,
    outage.resetsAt
      ? `It opens again around ${minute(outage.resetsAt)}.`
      : "When it can run again isn't known.",
    ...(outage.fixUrl ? [`This page fixes it: ${outage.fixUrl}`] : []),
  ].join(" ");
}
