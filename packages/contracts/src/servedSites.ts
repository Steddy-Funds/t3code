import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PortSchema,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const ServedSiteId = TrimmedNonEmptyString.pipe(Schema.brand("ServedSiteId"));
export type ServedSiteId = typeof ServedSiteId.Type;

/** A DNS label, so the public hook can use it as a subdomain. */
export const SERVED_SITE_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
export const ServedSiteName = Schema.String.check(Schema.isPattern(SERVED_SITE_NAME_PATTERN));

export const ServedSiteVisibility = Schema.Literals(["tailnet", "public"]);
export type ServedSiteVisibility = typeof ServedSiteVisibility.Type;

export const ServedSiteStatus = Schema.Literals([
  "publishing",
  "live",
  "stopping",
  "removed",
  "failed",
]);
export type ServedSiteStatus = typeof ServedSiteStatus.Type;

export const ServedSiteRemovedReason = Schema.Literals([
  "stopped",
  "pids-exited",
  "stop-command",
  "publish-failed",
]);
export type ServedSiteRemovedReason = typeof ServedSiteRemovedReason.Type;

export const ServedSiteProcess = Schema.Struct({
  pid: PositiveInt,
  startTimeMs: NonNegativeInt,
});
export type ServedSiteProcess = typeof ServedSiteProcess.Type;

export const ServedSite = Schema.Struct({
  id: ServedSiteId,
  name: ServedSiteName,
  threadId: ThreadId,
  projectCwd: Schema.String,
  localPort: PortSchema,
  pids: Schema.Array(ServedSiteProcess),
  visibility: ServedSiteVisibility,
  tailnetUrl: Schema.NullOr(Schema.String),
  publicUrl: Schema.NullOr(Schema.String),
  servePort: Schema.NullOr(PortSchema),
  stopCommand: Schema.NullOr(Schema.String),
  status: ServedSiteStatus,
  /** Also set while an active site's routes come down and the watcher retries that. */
  removedReason: Schema.NullOr(ServedSiteRemovedReason),
  lastError: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  removedAt: Schema.NullOr(IsoDateTime),
  /** Stopping, and the custom stop command has returned: waiting for the pids to exit. Not stored. */
  awaitingExit: Schema.optionalKey(Schema.Boolean),
});
export type ServedSite = typeof ServedSite.Type;

/** Taking the site's routes down failed; the server retries until it can remove the site. */
export const isServedSiteTearingDown = (site: Pick<ServedSite, "status" | "removedReason">) =>
  site.removedReason !== null && site.status !== "removed" && site.status !== "failed";

/** A page or pod on the user's own host, published by the hook or by a tool outside T3 Code. */
export const HostedSite = Schema.Struct({
  name: TrimmedNonEmptyString,
  threadId: ThreadId,
  kind: Schema.Literals(["page", "pod"]),
  url: TrimmedNonEmptyString,
  status: Schema.Literals(["live", "asleep", "starting", "gone"]),
});
export type HostedSite = typeof HostedSite.Type;

export const ServedSitesSnapshot = Schema.Struct({
  sites: Schema.Array(ServedSite),
  /** Absent on older servers, without a hosted command, and until its first list. */
  hosted: Schema.optionalKey(Schema.Array(HostedSite)),
});
export type ServedSitesSnapshot = typeof ServedSitesSnapshot.Type;

export const ServedSiteStopInput = Schema.Struct({
  siteId: ServedSiteId,
  /** Signal the pinned processes even when the site has a custom stop command. */
  force: Schema.optionalKey(Schema.Boolean),
});
export type ServedSiteStopInput = typeof ServedSiteStopInput.Type;

export const ServedSiteDismissInput = Schema.Struct({ siteId: ServedSiteId });
export type ServedSiteDismissInput = typeof ServedSiteDismissInput.Type;

/** Takes a page down. Names its thread, so a page another thread has since taken over stays up. */
export const HostedSiteTakeDownInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  threadId: ThreadId,
});
export type HostedSiteTakeDownInput = typeof HostedSiteTakeDownInput.Type;

/** What this server can publish to: a tailnet via `tailscale serve`, the internet via its hook. */
export const ServedSitesCapability = Schema.Struct({
  tailnet: Schema.Boolean,
  public: Schema.Boolean,
});
export type ServedSitesCapability = typeof ServedSitesCapability.Type;

export class ServedSiteError extends Schema.TaggedError<ServedSiteError>()("ServedSiteError", {
  reason: Schema.Literals(["not-found", "invalid", "unavailable", "failed"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
