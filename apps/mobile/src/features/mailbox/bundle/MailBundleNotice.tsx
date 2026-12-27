import type { EnvironmentId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { Toast } from "../../../components/ui/Toast";
import { tryCopyTextWithHaptic } from "../../../lib/copyTextWithHaptic";

export interface BundleNoticeItem {
  readonly id: string;
  readonly scopeKey?: string;
  readonly title: string;
  readonly description?: string;
  readonly tone: "default" | "warning";
  readonly copyText?: string;
  readonly copyLabel?: string;
}

export const bundleNoticeScopeKey = (environmentId: EnvironmentId, bundleId: string): string =>
  JSON.stringify([environmentId, bundleId]);

let nextId = 0;
let notices: ReadonlyArray<BundleNoticeItem> = [];
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function pushBundleNotice(item: Omit<BundleNoticeItem, "id" | "scopeKey">): string {
  nextId += 1;
  const id = `bundle-notice-${nextId}`;
  notices = [...notices, { ...item, id }];
  notify();
  return id;
}

export function setScopedBundleNotice(
  scopeKey: string,
  item: Omit<BundleNoticeItem, "id" | "scopeKey">,
): string {
  nextId += 1;
  const id = `bundle-notice-${nextId}`;
  notices = [
    ...notices.filter((existing) => existing.scopeKey !== scopeKey),
    { ...item, id, scopeKey },
  ];
  notify();
  return id;
}

export function clearScopedBundleNotice(scopeKey: string): void {
  const next = notices.filter((existing) => existing.scopeKey !== scopeKey);
  if (next.length === notices.length) return;
  notices = next;
  notify();
}

export function dismissBundleNotice(id: string): void {
  const next = notices.filter((item) => item.id !== id);
  if (next.length === notices.length) return;
  notices = next;
  notify();
}

export function clearBundleNotices(): void {
  if (notices.length === 0) return;
  notices = [];
  notify();
}

export function useBundleNotices(): ReadonlyArray<BundleNoticeItem> {
  return useSyncExternalStore(
    subscribe,
    () => notices,
    () => notices,
  );
}

export function MailBundleNotice(props: {
  readonly scopeKey?: string;
  readonly includeGlobal?: boolean;
}) {
  const { scopeKey, includeGlobal = true } = props;
  const items = useBundleNotices().filter((item) =>
    item.scopeKey === undefined
      ? includeGlobal
      : scopeKey !== undefined && item.scopeKey === scopeKey,
  );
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
                    void tryCopyTextWithHaptic(text, { target: "shared reply" }).then((ok) => {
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
