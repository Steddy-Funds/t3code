import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { hostedSiteStatusLabel } from "@t3tools/client-runtime/state/servedSites";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isServedSiteTearingDown,
  type EnvironmentId,
  type HostedSite,
  type ServedSite,
  type ThreadId,
} from "@t3tools/contracts";
import { type M, msg, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { servedSiteUrl, servedSitesEnvironment, useThreadSites } from "../../state/servedSites";
import { useAtomCommand } from "../../state/use-atom-command";
import { isEndedServedSite, servedSiteHostLabel, servedSiteStatusLabel } from "./threadServedSites";

function alertOnFailure(m: M, title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
  }
}

const hostedSiteKey = (site: HostedSite) => `${site.kind}:${site.name}`;

/** Compact strip of the thread's published sites and its pod, right above the composer. */
export function ThreadServedSitesBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { served: sites, hosted } = useThreadSites(props);
  const canStop = useAtomValue(servedSitesEnvironment.stop.permissionAtom(props.environmentId));
  const canDismiss = useAtomValue(
    servedSitesEnvironment.dismiss.permissionAtom(props.environmentId),
  );
  const canTakeDown = useAtomValue(
    servedSitesEnvironment.takeDown.permissionAtom(props.environmentId),
  );
  const stopSite = useAtomCommand(servedSitesEnvironment.stop, { reportFailure: false });
  const dismissSite = useAtomCommand(servedSitesEnvironment.dismiss, { reportFailure: false });
  const takeDownSite = useAtomCommand(servedSitesEnvironment.takeDown, { reportFailure: false });
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  if (sites.length + hosted.length === 0) return null;

  const run = async (
    id: string,
    failureTitle: string,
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
    alertOnFailure(messages, failureTitle, result);
  };

  const stop = (site: ServedSite, force: boolean) =>
    run(site.id, gt`Could not stop site`, () =>
      stopSite({
        environmentId: props.environmentId,
        input: force ? { siteId: site.id, force } : { siteId: site.id },
      }),
    );

  const dismiss = (site: ServedSite) =>
    run(site.id, gt`Could not dismiss site`, () =>
      dismissSite({ environmentId: props.environmentId, input: { siteId: site.id } }),
    );

  const takeDown = (page: HostedSite) =>
    run(hostedSiteKey(page), gt`Could not take down page`, () =>
      takeDownSite({
        environmentId: props.environmentId,
        input: { name: page.name, threadId: page.threadId },
      }),
    );

  const confirmCustomStop = (site: ServedSite) => {
    if (site.stopCommand === null) return;
    Dialog.confirm({
      title: gt`Run the agent's stop command?`,
      message: gt`It runs on this machine outside the agent's sandbox:

${{ command: site.stopCommand }}`,
      confirmText: gt`Run and stop`,
      destructive: true,
      onConfirm: () => {
        void stop(site, false);
      },
    });
  };

  const confirmTeardownDismiss = (site: ServedSite) => {
    Dialog.confirm({
      title: gt`Dismiss site?`,
      message: gt`Stop retrying; the public or tailnet route may stay up.`,
      confirmText: gt`Dismiss`,
      destructive: true,
      onConfirm: () => {
        void dismiss(site);
      },
    });
  };

  return (
    <View className="gap-1 px-4 pb-2">
      {sites.map((site) => {
        const ended = isEndedServedSite(site);
        const tearingDown = isServedSiteTearingDown(site);
        const url = site.status === "live" && !tearingDown ? servedSiteUrl(site) : null;
        const statusLabel = servedSiteStatusLabel(site, messages);
        const error =
          site.status === "live" || site.status === "failed" || tearingDown ? site.lastError : null;
        const errorHeadline = error?.split("\n")[0]?.trim() || null;
        const busy = busyIds.has(site.id);
        const showForceStop =
          canStop &&
          site.status === "live" &&
          !tearingDown &&
          error !== null &&
          site.stopCommand !== null;
        const showStop =
          canStop &&
          !ended &&
          !tearingDown &&
          (site.status === "publishing" ||
            (site.status === "live" && !(error !== null && site.stopCommand !== null)));
        const showDismiss = (ended || tearingDown) && canDismiss;

        return (
          <View key={site.id} className={cn("gap-0.5", ended && "opacity-65")}>
            <View className="flex-row items-center gap-2">
              <SiteLink name={site.name} url={url} statusLabel={statusLabel}>
                {site.visibility === "public" && !ended ? (
                  <View className="rounded bg-primary/15 px-1.5 py-0.5">
                    <Text className="text-[10px] font-t3-medium text-primary">
                      {gt({ context: "served site visibility badge" })`Public`}
                    </Text>
                  </View>
                ) : null}
              </SiteLink>
              {showForceStop ? (
                <Button
                  label={gt`Force stop`}
                  tone="text"
                  disabled={busy}
                  onPress={() => void stop(site, true)}
                />
              ) : showStop ? (
                <Button
                  label={gt({ context: "verb, stop served site" })`Stop`}
                  tone="text"
                  disabled={busy}
                  onPress={() => {
                    if (site.status === "live" && site.stopCommand !== null) {
                      confirmCustomStop(site);
                    } else {
                      void stop(site, false);
                    }
                  }}
                />
              ) : showDismiss ? (
                <Button
                  label={gt`Dismiss`}
                  tone="text"
                  disabled={busy}
                  onPress={() => {
                    if (tearingDown) confirmTeardownDismiss(site);
                    else void dismiss(site);
                  }}
                />
              ) : null}
            </View>
            {errorHeadline ? (
              <Text className="pl-4 text-xs text-danger-foreground" numberOfLines={1}>
                {errorHeadline}
              </Text>
            ) : null}
          </View>
        );
      })}
      {hosted.map((site) => {
        const gone = site.status === "gone";
        return (
          <View
            key={hostedSiteKey(site)}
            className={cn("flex-row items-center gap-2", gone && "opacity-65")}
          >
            <SiteLink
              name={site.name}
              url={gone ? null : site.url}
              statusLabel={hostedSiteStatusLabel(site, messages)}
            >
              {site.kind === "pod" ? (
                <View className="rounded bg-subtle px-1.5 py-0.5">
                  <Text className="text-[10px] font-t3-medium text-foreground-muted">
                    {gt({
                      context: "badge on a development machine in a thread's list of sites",
                    })`Pod`}
                  </Text>
                </View>
              ) : null}
            </SiteLink>
            {site.kind === "page" && !gone && canTakeDown ? (
              <Button
                label={gt({ context: "button, takes a published page offline" })`Take down`}
                tone="text"
                disabled={busyIds.has(hostedSiteKey(site))}
                onPress={() => void takeDown(site)}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/** Opens in the phone's browser; a hosted page refuses to load in a frame. */
function SiteLink(props: {
  readonly name: string;
  readonly url: string | null;
  readonly statusLabel: string | null;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const { name, url, statusLabel } = props;
  const host = servedSiteHostLabel(url);
  return (
    <>
      <Pressable
        accessibilityRole={url ? "link" : "text"}
        accessibilityLabel={host ? gt`${{ name }}, ${{ host }}` : name}
        accessibilityHint={url ? gt`Opens the site. Long-press to copy its URL.` : undefined}
        disabled={url === null}
        onPress={() => {
          if (url) void tryOpenExternalUrl(url);
        }}
        onLongPress={() => {
          if (url) copyTextWithHaptic(url, { target: "site-url" });
        }}
        className="min-w-0 flex-1 flex-row items-center gap-1.5 py-0.5"
        style={({ pressed }) => ({ opacity: pressed && url !== null ? 0.6 : 1 })}
      >
        <SymbolView name="globe" size={12} tintColorClassName="accent-foreground-muted" />
        <Text className="shrink text-xs font-t3-medium text-foreground" numberOfLines={1}>
          {name}
        </Text>
        {props.children}
        {host ? (
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
            {host}
          </Text>
        ) : statusLabel ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {statusLabel}
          </Text>
        ) : null}
      </Pressable>
      {statusLabel && host ? (
        <Text className="text-xs text-foreground-muted">{statusLabel}</Text>
      ) : null}
    </>
  );
}
