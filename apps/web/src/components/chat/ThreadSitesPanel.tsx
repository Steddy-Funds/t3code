import type { MessageResolver } from "~/i18n/messages";
import { msg, useGT, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { hostedSiteStatusLabel } from "@t3tools/client-runtime/state/servedSites";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type HostedSite,
  isServedSiteTearingDown,
  type ServedSite,
  type ThreadId,
} from "@t3tools/contracts";
import { CheckIcon, CopyIcon, GlobeIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { useEnvironment } from "../../state/environments";
import { servedSitesEnvironment, siteUrl, useThreadSites } from "../../state/servedSites";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

/** Rows past this many scroll with the card instead of counting toward its density. */
const SITE_FITTING_ROWS = 2;

interface ThreadSitesPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

const isEnded = (site: ServedSite) => site.status === "removed" || site.status === "failed";

const pidLabel = (site: ServedSite) =>
  `${site.pids.length === 1 ? "PID" : "PIDs"} ${site.pids.map((each) => each.pid).join(", ")}`;

interface SiteStatus {
  readonly label: string;
  readonly detail: string | null;
}

/** Null for a healthy live site; otherwise one short word, with the sentence for the tooltip. */
function siteStatus(site: ServedSite, m: MessageResolver): SiteStatus | null {
  if (isServedSiteTearingDown(site)) {
    return {
      label: m(msg("Taking down")),
      detail: m(msg("Retrying until its routes come down.")),
    };
  }
  switch (site.status) {
    case "publishing":
      return { label: m(msg("Publishing")), detail: null };
    case "stopping":
      return site.awaitingExit === true
        ? {
            label: m(msg("Waiting")),
            detail: m(msg("The stop command ran; waiting for the server to exit.")),
          }
        : { label: m(msg("Stopping")), detail: null };
    case "live":
      return null;
    case "failed":
      return { label: m(msg("Failed")), detail: null };
    case "removed":
      switch (site.removedReason) {
        case "pids-exited":
          return { label: m(msg("Exited")), detail: `${pidLabel(site)} exited.` };
        case "stop-command":
          return {
            label: m(msg("Stopped")),
            detail: m(msg("Stopped by its stop command.")),
          };
        default:
          return { label: m(msg("Stopped")), detail: null };
      }
  }
}

const hostedSiteKey = (site: HostedSite) => `${site.kind}:${site.name}`;

/** Sites this thread's agent published, and its pod. Hidden while it has none. */
export function ThreadSitesPanel(props: ThreadSitesPanelProps) {
  const gt = useGT();

  const { served: sites, hosted } = useThreadSites(props);
  const publicEnabled =
    useEnvironment(props.environmentId)?.serverConfig?.environment.capabilities.servedSites
      ?.public === true;
  const canStop = useAtomValue(servedSitesEnvironment.stop.permissionAtom(props.environmentId));
  const canDismiss = useAtomValue(
    servedSitesEnvironment.dismiss.permissionAtom(props.environmentId),
  );
  const canTakeDown = useAtomValue(
    servedSitesEnvironment.takeDown.permissionAtom(props.environmentId),
  );
  const stopSite = useAtomCommand(servedSitesEnvironment.stop, { label: "served site stop" });
  const dismissSite = useAtomCommand(servedSitesEnvironment.dismiss, {
    label: "served site dismiss",
  });
  const takeDownSite = useAtomCommand(servedSitesEnvironment.takeDown, {
    label: "hosted page take down",
  });
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());

  if (sites.length + hosted.length === 0) return null;
  const showPublicHint =
    !publicEnabled &&
    sites.some((site) => site.visibility === "public" && site.status === "failed");

  const run = async (
    id: string,
    title: string,
    action: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (busyIds.has(id)) return;
    setBusyIds((current) => new Set(current).add(id));
    const result = await action();
    setBusyIds((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  };

  const stop = (site: ServedSite, force: boolean) =>
    run(site.id, "Could not stop site", () =>
      stopSite({
        environmentId: props.environmentId,
        input: force ? { siteId: site.id, force } : { siteId: site.id },
      }),
    );
  const dismiss = (site: ServedSite) =>
    run(site.id, "Could not dismiss site", () =>
      dismissSite({ environmentId: props.environmentId, input: { siteId: site.id } }),
    );
  const takeDown = (page: HostedSite) =>
    run(hostedSiteKey(page), "Could not take down page", () =>
      takeDownSite({
        environmentId: props.environmentId,
        input: { name: page.name, threadId: page.threadId },
      }),
    );

  return (
    <ThreadDetailsSection headingId="thread-details-sites-heading" title={gt`Sites`}>
      <ul className="m-0 list-none p-0">
        {sites.map((site, index) => (
          <SiteRow
            key={site.id}
            site={site}
            overflow={index >= SITE_FITTING_ROWS}
            busy={busyIds.has(site.id)}
            canStop={canStop}
            canDismiss={canDismiss}
            onStop={(force) => void stop(site, force)}
            onDismiss={() => void dismiss(site)}
          />
        ))}
        {hosted.map((site, index) => (
          <HostedSiteRow
            key={hostedSiteKey(site)}
            site={site}
            overflow={sites.length + index >= SITE_FITTING_ROWS}
            busy={busyIds.has(hostedSiteKey(site))}
            canTakeDown={canTakeDown}
            onTakeDown={() => void takeDown(site)}
          />
        ))}
      </ul>
      {showPublicHint ? (
        <p className="m-0 px-2 text-2xs text-muted-foreground">
          {gt`Public URLs need servedSites.publicExposeCommand in the server's settings.json.`}
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}

interface SiteRowProps {
  readonly site: ServedSite;
  readonly overflow: boolean;
  readonly busy: boolean;
  readonly canStop: boolean;
  readonly canDismiss: boolean;
  readonly onStop: (force: boolean) => void;
  readonly onDismiss: () => void;
}

// Globe, name, Public badge and copy, then status and action on the right. Only the name shrinks;
// the widest fixed set (public, tearing down: badge, "Taking down", Dismiss) is ~14rem.
function SiteRow(props: SiteRowProps) {
  const gt = useGT();
  const m = useMessages();

  const { site } = props;
  const ended = isEnded(site);
  const tearingDown = isServedSiteTearingDown(site);
  // A publishing site is not reachable yet, and an ended or tearing-down one no longer is.
  const url = site.status === "live" && !tearingDown ? siteUrl(site) : null;
  // A live site's error is a stop that left the server running; a failed one's is why. A
  // pending teardown is still retrying.
  const error =
    site.status === "live" || site.status === "failed" || tearingDown ? site.lastError : null;
  const status = siteStatus(site, m);
  const showForceStop =
    props.canStop &&
    site.status === "live" &&
    !tearingDown &&
    error !== null &&
    site.stopCommand !== null;

  return (
    <li
      data-thread-details-site-overflow={props.overflow || undefined}
      className={cn("flex min-w-0 flex-col rounded-lg px-2 py-1", ended && "opacity-64")}
    >
      <div className="flex h-6 min-w-0 items-center gap-1.5">
        <GlobeIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <SiteName name={site.name} url={url}>
          <span className="block">{pidLabel(site)}</span>
        </SiteName>
        {site.visibility === "public" && !ended ? (
          <Badge size="sm" variant="info">
            {gt`Public`}
          </Badge>
        ) : null}
        {url === null ? null : <CopySiteUrl url={url} />}
        <span className="flex-1" />
        {status === null ? null : <StatusLabel status={status} />}
        <SiteActions {...props} ended={ended} tearingDown={tearingDown} hasError={error !== null} />
      </div>
      {error !== null ? (
        <div className="flex min-w-0 items-center gap-1.5 ps-5.5">
          <SiteError error={error} />
          {showForceStop ? (
            <ThreadDetailsControl
              size="xs"
              variant="ghost"
              part="meta"
              tone="destructive"
              disabled={props.busy}
              onClick={() => props.onStop(true)}
            >
              {gt`Force stop`}
            </ThreadDetailsControl>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

interface HostedSiteRowProps {
  readonly site: HostedSite;
  readonly overflow: boolean;
  readonly busy: boolean;
  readonly canTakeDown: boolean;
  readonly onTakeDown: () => void;
}

/** A pod has no action: it ends with its work, outside T3 Code. */
function HostedSiteRow(props: HostedSiteRowProps) {
  const gt = useGT();
  const m = useMessages();

  const { site } = props;
  const gone = site.status === "gone";
  const url = gone ? null : site.url;
  const status = hostedSiteStatusLabel(site, m);
  return (
    <li
      data-thread-details-site-overflow={props.overflow || undefined}
      className={cn("flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2", gone && "opacity-64")}
    >
      <GlobeIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <SiteName name={site.name} url={url} />
      {site.kind === "pod" ? (
        <Badge size="sm" variant="secondary">
          {gt({ context: "badge on a development machine in a thread's list of sites" })`Pod`}
        </Badge>
      ) : null}
      {url === null ? null : <CopySiteUrl url={url} />}
      <span className="flex-1" />
      {status === null ? null : <StatusLabel status={{ label: status, detail: null }} />}
      {site.kind === "page" && !gone && props.canTakeDown ? (
        <ThreadDetailsControl
          size="xs"
          variant="ghost"
          part="meta"
          tone="destructive"
          disabled={props.busy}
          onClick={props.onTakeDown}
        >
          {gt({ context: "button, takes a published page offline" })`Take down`}
        </ThreadDetailsControl>
      ) : null}
    </li>
  );
}

/** Opens in a tab; a hosted page refuses to load in a frame. */
function SiteName(props: {
  readonly name: string;
  readonly url: string | null;
  readonly children?: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      onlyWhenTruncated={props.url === null && !props.children}
      label={
        <>
          <span className="block font-medium">{props.name}</span>
          {props.url === null ? null : <span className="block">{props.url}</span>}
          {props.children}
        </>
      }
      render={
        props.url === null ? (
          <span className="min-w-0 truncate text-sm font-medium leading-4 text-foreground/85" />
        ) : (
          <a
            href={props.url}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 truncate text-sm font-medium leading-4 text-foreground/85 underline-offset-2 hover:underline"
          />
        )
      }
    >
      {props.name}
    </SharedTooltipTrigger>
  );
}

function StatusLabel(props: { readonly status: SiteStatus }) {
  const label = (
    <span className="shrink-0 whitespace-nowrap text-2xs text-muted-foreground">
      {props.status.label}
    </span>
  );
  if (props.status.detail === null) return label;
  return (
    <Tooltip>
      <TooltipTrigger render={label} />
      <TooltipPopup side="left">{props.status.detail}</TooltipPopup>
    </Tooltip>
  );
}

/** The headline on one line; the detail after it (the hook's stderr) on hover. */
function SiteError(props: { readonly error: string }) {
  const [headline = "", ...rest] = props.error.split("\n");
  const detail = rest.join("\n").trim();
  return (
    <SharedTooltipTrigger
      onlyWhenTruncated={detail === ""}
      side="bottom"
      render={<span className="min-w-0 truncate text-2xs text-destructive" />}
      label={
        <span className="block max-w-96 whitespace-pre-wrap break-words">
          {detail === "" ? headline : detail}
        </span>
      }
    >
      {headline}
    </SharedTooltipTrigger>
  );
}

function CopySiteUrl(props: { readonly url: string }) {
  const gt = useGT();

  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ThreadDetailsControl
            size="icon-xs"
            variant="ghost"
            part="icon"
            aria-label={gt`Copy ${{ url: props.url }}`}
            onClick={() => copyToClipboard(props.url, undefined)}
          />
        }
      >
        {isCopied ? (
          <CheckIcon aria-hidden className="size-3" />
        ) : (
          <CopyIcon aria-hidden className="size-3" />
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{isCopied ? gt`Copied` : gt`Copy URL`}</TooltipPopup>
    </Tooltip>
  );
}

function SiteActions(
  props: SiteRowProps & {
    readonly ended: boolean;
    readonly tearingDown: boolean;
    readonly hasError: boolean;
  },
) {
  const gt = useGT();

  const { site } = props;
  if (props.ended || props.tearingDown) {
    if (!props.canDismiss) return null;
    const dismiss = (
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        part="meta"
        tone="muted"
        disabled={props.busy}
        onClick={props.onDismiss}
      >
        {gt`Dismiss`}
      </ThreadDetailsControl>
    );
    if (props.ended) return dismiss;
    return (
      <Tooltip>
        <TooltipTrigger render={dismiss} />
        <TooltipPopup side="left">
          {gt`Stop retrying; the public or tailnet route may stay up.`}
        </TooltipPopup>
      </Tooltip>
    );
  }
  if (!props.canStop) return null;
  const stopProps = {
    size: "xs",
    variant: "ghost",
    part: "meta",
    tone: "destructive",
    disabled: props.busy,
    onClick: () => props.onStop(false),
  } as const;
  // Stopping a publishing site interrupts its hook; no stop command runs.
  if (site.status === "publishing") {
    return <ThreadDetailsControl {...stopProps}>{gt`Stop`}</ThreadDetailsControl>;
  }
  // A live site with an error and a stop command offers Force stop beside the error instead.
  if (site.status !== "live" || (props.hasError && site.stopCommand !== null)) return null;
  if (site.stopCommand === null) {
    return <ThreadDetailsControl {...stopProps}>{gt`Stop`}</ThreadDetailsControl>;
  }
  return (
    <CustomStop
      command={site.stopCommand}
      busy={props.busy}
      onConfirm={() => props.onStop(false)}
    />
  );
}

/** The agent wrote this command and it runs unsandboxed, so the user reads it before it runs. */
function CustomStop(props: {
  readonly command: string;
  readonly busy: boolean;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();

  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <ThreadDetailsControl
              size="xs"
              variant="ghost"
              part="meta"
              tone="destructive"
              disabled={props.busy}
              onClick={() => setConfirming(true)}
            />
          }
        >
          {gt`Stop`}
        </TooltipTrigger>
        <TooltipPopup side="left">
          {gt`Runs`} <code className="font-mono">{props.command}</code>
        </TooltipPopup>
      </Tooltip>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Run the agent's stop command?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`It runs on this machine outside the agent's sandbox.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <pre className="mx-6 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted px-3 py-2 font-mono text-xs">
            {props.command}
          </pre>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" size="sm" />}>
              {gt`Cancel`}
            </AlertDialogClose>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                setConfirming(false);
                props.onConfirm();
              }}
            >
              {gt`Run and stop`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
