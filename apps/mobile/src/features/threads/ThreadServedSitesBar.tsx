import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isServedSiteTearingDown,
  type EnvironmentId,
  type ServedSite,
  type ServedSiteId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  servedSiteUrl,
  servedSitesEnvironment,
  useThreadServedSites,
} from "../../state/servedSites";
import { useAtomCommand } from "../../state/use-atom-command";
import { isEndedServedSite, servedSiteHostLabel, servedSiteStatusLabel } from "./threadServedSites";

function alertOnFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
  }
}

/** Compact strip of sites published by this thread's agent, right above the composer. */
export function ThreadServedSitesBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sites = useThreadServedSites(props);
  const canStop = useAtomValue(servedSitesEnvironment.stop.permissionAtom(props.environmentId));
  const canDismiss = useAtomValue(
    servedSitesEnvironment.dismiss.permissionAtom(props.environmentId),
  );
  const stopSite = useAtomCommand(servedSitesEnvironment.stop, { reportFailure: false });
  const dismissSite = useAtomCommand(servedSitesEnvironment.dismiss, { reportFailure: false });
  const [busyIds, setBusyIds] = useState<ReadonlySet<ServedSiteId>>(() => new Set());

  if (sites.length === 0) return null;

  const run = async (
    site: ServedSite,
    failureTitle: string,
    action: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (busyIds.has(site.id)) return;
    setBusyIds((current) => new Set(current).add(site.id));
    const result = await action();
    setBusyIds((current) => {
      const next = new Set(current);
      next.delete(site.id);
      return next;
    });
    alertOnFailure(failureTitle, result);
  };

  const stop = (site: ServedSite, force: boolean) =>
    run(site, gt("Could not stop site"), () =>
      stopSite({
        environmentId: props.environmentId,
        input: force ? { siteId: site.id, force } : { siteId: site.id },
      }),
    );

  const dismiss = (site: ServedSite) =>
    run(site, gt("Could not dismiss site"), () =>
      dismissSite({ environmentId: props.environmentId, input: { siteId: site.id } }),
    );

  const confirmCustomStop = (site: ServedSite) => {
    if (site.stopCommand === null) return;
    Dialog.confirm({
      title: gt("Run the agent's stop command?"),
      message: gt("It runs on this machine outside the agent's sandbox:\n\n{command}", {
        command: site.stopCommand,
      }),
      confirmText: gt("Run and stop"),
      destructive: true,
      onConfirm: () => {
        void stop(site, false);
      },
    });
  };

  const confirmTeardownDismiss = (site: ServedSite) => {
    Dialog.confirm({
      title: gt("Dismiss site?"),
      message: gt("Stop retrying; the public or tailnet route may stay up."),
      confirmText: gt("Dismiss"),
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
        const host = servedSiteHostLabel(url);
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
              <Pressable
                accessibilityRole={url ? "link" : "text"}
                accessibilityLabel={
                  host ? gt("{name}, {host}", { name: site.name, host }) : site.name
                }
                accessibilityHint={
                  url ? gt("Opens the site. Long-press to copy its URL.") : undefined
                }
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
                  {site.name}
                </Text>
                {site.visibility === "public" && !ended ? (
                  <View className="rounded bg-primary/15 px-1.5 py-0.5">
                    <Text className="text-[10px] font-t3-medium text-primary">
                      {gt("Public", { $context: "served site visibility badge" })}
                    </Text>
                  </View>
                ) : null}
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
              {showForceStop ? (
                <Button
                  label={gt("Force stop")}
                  tone="text"
                  disabled={busy}
                  onPress={() => void stop(site, true)}
                />
              ) : showStop ? (
                <Button
                  label={gt("Stop", { $context: "verb, stop served site" })}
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
                  label={gt("Dismiss")}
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
    </View>
  );
}
