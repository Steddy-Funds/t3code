import type { EnvironmentId, MailId, MailReply } from "@t3tools/contracts";
import { create } from "zustand";

export type BundleRowAction = NonNullable<MailReply["action"]>;

export interface StoredBundleRowAction {
  readonly action: BundleRowAction;
  readonly restoredFromUndo?: boolean;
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
  action: BundleRowAction | undefined,
): void {
  const key = bundleActionKey(environmentId, bundleId);
  useBundleRowActionsStore.setState(({ byBundle }) => {
    const current = byBundle[key];
    if (action === undefined) {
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
          [mailId]: { action },
        },
      },
    };
  });
}

export function clearBundleRowActions(environmentId: EnvironmentId, bundleId: string): void {
  const key = bundleActionKey(environmentId, bundleId);
  useBundleRowActionsStore.setState(({ byBundle }) => {
    if (!(key in byBundle)) return { byBundle };
    const nextByBundle = { ...byBundle };
    delete nextByBundle[key];
    return { byBundle: nextByBundle };
  });
}

export function restoreBundleRowActions(
  environmentId: EnvironmentId,
  bundleId: string,
  items: ReadonlyArray<{ readonly mailId: MailId; readonly reply: MailReply | null }>,
): void {
  const restored: Record<string, StoredBundleRowAction> = {};
  for (const { mailId, reply } of items) {
    if (reply?.action !== undefined) {
      restored[mailId] = { action: reply.action, restoredFromUndo: true };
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
