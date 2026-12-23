import { isServedSiteTearingDown, type ServedSite } from "@t3tools/contracts";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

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
  resolve: MessageResolver = mSource,
): string | null {
  if (isServedSiteTearingDown(site)) {
    return resolve(msg({ context: "served site status" })`Taking down`);
  }
  switch (site.status) {
    case "publishing":
      return resolve(msg({ context: "served site status" })`Publishing`);
    case "stopping":
      return site.awaitingExit === true
        ? resolve(msg({ context: "served site status" })`Waiting`)
        : resolve(msg({ context: "served site status" })`Stopping`);
    case "live":
      return null;
    case "failed":
      return resolve(msg({ context: "served site status" })`Failed`);
    case "removed":
      return site.removedReason === "pids-exited"
        ? resolve(msg({ context: "served site status" })`Exited`)
        : resolve(msg({ context: "served site status" })`Stopped`);
  }
}
