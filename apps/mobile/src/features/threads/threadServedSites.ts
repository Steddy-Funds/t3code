import { isServedSiteTearingDown, type ServedSite } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export function isEndedServedSite(site: ServedSite): boolean {
  return site.status === "removed" || site.status === "failed";
}

export function servedSiteHostLabel(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export function servedSiteStatusLabel(
  site: ServedSite,
  resolve: MessageResolver = m,
): string | null {
  if (isServedSiteTearingDown(site)) {
    return resolve(msg("Taking down", { $context: "served site status" }));
  }
  switch (site.status) {
    case "publishing":
      return resolve(msg("Publishing", { $context: "served site status" }));
    case "stopping":
      return site.awaitingExit === true
        ? resolve(msg("Waiting", { $context: "served site status" }))
        : resolve(msg("Stopping", { $context: "served site status" }));
    case "live":
      return null;
    case "failed":
      return resolve(msg("Failed", { $context: "served site status" }));
    case "removed":
      return site.removedReason === "pids-exited"
        ? resolve(msg("Exited", { $context: "served site status" }))
        : resolve(msg("Stopped", { $context: "served site status" }));
  }
}
