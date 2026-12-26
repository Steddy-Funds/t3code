import type { EnvironmentId, MailId, MailReply } from "@t3tools/contracts";
import { create } from "zustand";

export type BundleRowAction = NonNullable<MailReply["action"]>;

export interface StoredBundleRowAction {
  readonly action: BundleRowAction;
  readonly seq: number;
  readonly undone?: boolean;
}

type BundleActionsByMail = Readonly<Record<string, StoredBundleRowAction>>;
type BundleActionMap = Readonly<Record<string, BundleActionsByMail>>;

const EMPTY_BUNDLE_ACTIONS: BundleActionsByMail = {};

const bundleActionKey = (environmentId: EnvironmentId, bundleId: string): string =>
  JSON.stringify([environmentId, bundleId]);

const useBundleRowActionsStore = create<{ readonly byBundle: BundleActionMap }>(() => ({
  byBundle: {},
}));

export const useBundleRowActions = (
  environmentId: EnvironmentId,
  bundleId: string,
): BundleActionsByMail =>
  useBundleRowActionsStore(
    ({ byBundle }) => byBundle[bundleActionKey(environmentId, bundleId)] ?? EMPTY_BUNDLE_ACTIONS,
  );

export const readBundleRowActions = (
  environmentId: EnvironmentId,
  bundleId: string,
): BundleActionsByMail =>
  useBundleRowActionsStore.getState().byBundle[bundleActionKey(environmentId, bundleId)] ??
  EMPTY_BUNDLE_ACTIONS;

export function setBundleRowAction(
  environmentId: EnvironmentId,
  bundleId: string,
  mailId: MailId,
  picked: { readonly action: BundleRowAction; readonly seq: number } | undefined,
): void {
  const key = bundleActionKey(environmentId, bundleId);
  useBundleRowActionsStore.setState(({ byBundle }) => {
    const current = byBundle[key];
    if (picked === undefined) {
      if (current === undefined || !(mailId in current)) return { byBundle };
      const nextBundle = { ...current };
      delete nextBundle[mailId];
      const nextByBundle = { ...byBundle };
      if (Object.keys(nextBundle).length === 0) delete nextByBundle[key];
      else nextByBundle[key] = nextBundle;
      return { byBundle: nextByBundle };
    }
    return {
      byBundle: {
        ...byBundle,
        [key]: {
          ...current,
          [mailId]: { action: picked.action, seq: picked.seq },
        },
      },
    };
  });
}

export function clearMailBundleRowActions(
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
): void {
  if (mailIds.length === 0) return;
  const targets = new Set<string>(mailIds);
  useBundleRowActionsStore.setState(({ byBundle }) => {
    let changed = false;
    const nextByBundle: Record<string, BundleActionsByMail> = {};
    for (const [key, current] of Object.entries(byBundle)) {
      const [storedEnv] = JSON.parse(key) as [EnvironmentId, string];
      if (storedEnv !== environmentId) {
        nextByBundle[key] = current;
        continue;
      }
      let bundleChanged = false;
      const nextBundle: Record<string, StoredBundleRowAction> = {};
      for (const [mailId, stored] of Object.entries(current)) {
        if (targets.has(mailId)) {
          bundleChanged = true;
          changed = true;
        } else {
          nextBundle[mailId] = stored;
        }
      }
      if (!bundleChanged) {
        nextByBundle[key] = current;
      } else if (Object.keys(nextBundle).length > 0) {
        nextByBundle[key] = nextBundle;
      }
    }
    return changed ? { byBundle: nextByBundle } : { byBundle };
  });
}

export function restoreBundleRowActions(
  environmentId: EnvironmentId,
  bundleId: string,
  items: ReadonlyArray<{
    readonly mailId: MailId;
    readonly lastSeen?: number;
    readonly reply: MailReply | null;
  }>,
): void {
  const restored: Record<string, StoredBundleRowAction> = {};
  for (const { mailId, lastSeen, reply } of items) {
    if (reply?.action !== undefined && lastSeen !== undefined) {
      restored[mailId] = { action: reply.action, seq: lastSeen, undone: true };
    }
  }
  if (Object.keys(restored).length === 0) return;
  const key = bundleActionKey(environmentId, bundleId);
  useBundleRowActionsStore.setState(({ byBundle }) => ({
    byBundle: {
      ...byBundle,
      [key]: {
        ...byBundle[key],
        ...restored,
      },
    },
  }));
}

export function clearAllBundleRowActions(): void {
  useBundleRowActionsStore.setState({ byBundle: {} });
}
