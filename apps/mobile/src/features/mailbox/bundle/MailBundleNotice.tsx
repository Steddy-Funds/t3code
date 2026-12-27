import type { MailboxView } from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailDetail, MailId, MailMessageId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { Toast } from "../../../components/ui/Toast";
import { tryCopyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../../state/atom-registry";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../../layout/adaptive-workspace-context";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../../layout/workspace/WorkspaceTabsContext";
import { mailboxEnvironment } from "../mailboxState";
import type { MailRef } from "../mailStorage";

export interface UnclearNoticeTrack {
  readonly environmentId: EnvironmentId;
  readonly mailIds: ReadonlyArray<MailId>;
  readonly messageIds?: Readonly<Record<string, MailMessageId>>;
}

export interface BundleNoticeItem {
  readonly id: string;
  readonly key?: string;
  readonly title: string;
  readonly description?: string;
  readonly tone: "default" | "warning" | "danger";
  readonly copyText?: string;
  readonly copyLabel?: string;
  readonly copyTarget?: string;
  readonly unclearTrack?: UnclearNoticeTrack;
}

interface StoredBundleNotice extends BundleNoticeItem {
  readonly initialView?: MailboxView | null;
}

export const bundleNoticeKey = (environmentId: EnvironmentId, bundleId: string): string =>
  JSON.stringify(["bundle", environmentId, bundleId]);

export const mailNoticeKey = (ref: MailRef): string =>
  JSON.stringify(["mail", ref.environmentId, ref.mailId]);

let nextId = 0;
let notices: ReadonlyArray<StoredBundleNotice> = [];
const listeners = new Set<() => void>();
const trackedEnvSubs = new Map<EnvironmentId, () => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const isMailSettledInView = (
  view: MailboxView,
  mailId: MailId,
  viewChanged: boolean,
): boolean => {
  const found = view.mails.find(({ id }) => id === mailId);
  if (found !== undefined) {
    return found.status.state === "held" || found.status.state === "closed";
  }
  return viewChanged;
};

const syncTrackedEnvSubscriptions = () => {
  const needed = new Set<EnvironmentId>();
  for (const item of notices) {
    if (item.unclearTrack !== undefined) needed.add(item.unclearTrack.environmentId);
  }
  for (const [envId, unsubscribe] of trackedEnvSubs) {
    if (!needed.has(envId)) {
      unsubscribe();
      trackedEnvSubs.delete(envId);
    }
  }
  for (const envId of needed) {
    if (trackedEnvSubs.has(envId)) continue;
    const unsubscribe = appAtomRegistry.subscribe(mailboxEnvironment.mailbox(envId), (result) => {
      const view = Option.getOrNull(AsyncResult.value(result));
      if (view !== null) reconcileUnclearNoticesWithView(envId, view);
    });
    trackedEnvSubs.set(envId, unsubscribe);
  }
};

function reconcileUnclearNoticesWithView(environmentId: EnvironmentId, view: MailboxView): void {
  const next = notices.filter((item) => {
    const track = item.unclearTrack;
    if (track === undefined || track.environmentId !== environmentId) return true;
    const viewChanged = view !== item.initialView;
    return !track.mailIds.every((mailId) => isMailSettledInView(view, mailId, viewChanged));
  });
  if (next.length === notices.length) return;
  notices = next;
  syncTrackedEnvSubscriptions();
  notify();
}

export function hasUnclearNoticeFor(
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
): boolean {
  if (mailIds.length === 0) return false;
  const set = new Set<MailId>(mailIds);
  return notices.some(
    ({ unclearTrack }) =>
      unclearTrack !== undefined &&
      unclearTrack.environmentId === environmentId &&
      unclearTrack.mailIds.some((mailId) => set.has(mailId)),
  );
}

const isTrackDeliveredInDetails = (
  track: UnclearNoticeTrack,
  byMail: ReadonlyMap<MailId, MailDetail>,
): boolean => {
  const messageIds = track.messageIds;
  if (messageIds === undefined || track.mailIds.length === 0) return false;
  return track.mailIds.every((mailId) => {
    const messageId = messageIds[mailId];
    const detail = byMail.get(mailId);
    if (messageId === undefined || detail === undefined) return false;
    return detail.messages.some(({ id }) => id === messageId);
  });
};

export function isUnclearNoticeDelivered(
  environmentId: EnvironmentId,
  details: ReadonlyArray<MailDetail>,
): boolean {
  const byMail = new Map(details.map((detail) => [detail.id, detail]));
  return notices.some(
    ({ unclearTrack }) =>
      unclearTrack !== undefined &&
      unclearTrack.environmentId === environmentId &&
      isTrackDeliveredInDetails(unclearTrack, byMail),
  );
}

export function clearDeliveredUnclearNotices(
  environmentId: EnvironmentId,
  details: ReadonlyArray<MailDetail>,
): void {
  const byMail = new Map(details.map((detail) => [detail.id, detail]));
  const next = notices.filter(
    ({ unclearTrack }) =>
      unclearTrack === undefined ||
      unclearTrack.environmentId !== environmentId ||
      !isTrackDeliveredInDetails(unclearTrack, byMail),
  );
  if (next.length === notices.length) return;
  notices = next;
  syncTrackedEnvSubscriptions();
  notify();
}

export function pushBundleNotice(item: Omit<BundleNoticeItem, "id" | "key">): string {
  nextId += 1;
  const id = `bundle-notice-${nextId}`;
  notices = [...notices, { ...item, id }];
  syncTrackedEnvSubscriptions();
  notify();
  return id;
}

export function setKeyedBundleNotice(
  key: string,
  item: Omit<BundleNoticeItem, "id" | "key">,
): string {
  let initialView: MailboxView | null = null;
  if (item.unclearTrack !== undefined) {
    initialView = Option.getOrNull(
      AsyncResult.value(
        appAtomRegistry.get(mailboxEnvironment.mailbox(item.unclearTrack.environmentId)),
      ),
    );
    if (
      initialView !== null &&
      item.unclearTrack.mailIds.every((mailId) => isMailSettledInView(initialView!, mailId, false))
    ) {
      clearKeyedBundleNotice(key);
      return "";
    }
  }
  nextId += 1;
  const id = `bundle-notice-${nextId}`;
  notices = [
    ...notices.filter((existing) => existing.key !== key),
    { ...item, id, key, initialView },
  ];
  syncTrackedEnvSubscriptions();
  notify();
  return id;
}

export function clearKeyedBundleNotice(key: string): void {
  const next = notices.filter((existing) => existing.key !== key);
  if (next.length === notices.length) return;
  notices = next;
  syncTrackedEnvSubscriptions();
  notify();
}

export function dismissBundleNotice(id: string): void {
  const next = notices.filter((item) => item.id !== id);
  if (next.length === notices.length) return;
  notices = next;
  syncTrackedEnvSubscriptions();
  notify();
}

export function clearBundleNotices(): void {
  if (notices.length === 0 && trackedEnvSubs.size === 0) return;
  notices = [];
  syncTrackedEnvSubscriptions();
  notify();
}

export function useBundleNotices(): ReadonlyArray<BundleNoticeItem> {
  return useSyncExternalStore(
    subscribe,
    () => notices,
    () => notices,
  );
}

export function useIsMailboxListVisible(): boolean {
  const { layout } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const controls = useWorkspaceTabControls();
  const selectedTab = useWorkspaceTabsSelector((state) => state.selectedTab);
  if (!layout.usesSplitView || !panes.primarySidebarVisible) return false;
  if (controls === null) return true;
  return selectedTab === "mail" && !controls.settingsOpen;
}

export function MailBundleNotice() {
  const items = useBundleNotices();
  if (items.length === 0) return null;

  return (
    <View className="gap-2">
      {items.map((item) => (
        <Toast
          key={item.id}
          message={item.title}
          description={item.description}
          tone={item.tone}
          leading={
            item.tone === "default" ? (
              <SymbolView name="info.circle" size={18} tintColorClassName="accent-icon" />
            ) : undefined
          }
          action={
            item.copyText !== undefined && item.copyLabel !== undefined
              ? {
                  label: item.copyLabel,
                  onPress: () => {
                    const text = item.copyText;
                    if (text === undefined) return;
                    void tryCopyTextWithHaptic(text, {
                      target: item.copyTarget ?? "shared reply",
                    }).then((ok) => {
                      if (ok) dismissBundleNotice(item.id);
                    });
                  },
                }
              : undefined
          }
          onDismiss={() => dismissBundleNotice(item.id)}
        />
      ))}
    </View>
  );
}
