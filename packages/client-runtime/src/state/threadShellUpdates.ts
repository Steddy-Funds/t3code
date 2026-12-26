import {
  applyThreadPromotion,
  type OrchestrationV2ThreadShell,
  withPinTags,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type {
  PinThreadInput,
  ReorderActiveThreadInput,
  ReorderPinnedThreadInput,
  SetThreadAutoSettleInput,
  SnoozeThreadInput,
  UnsettleThreadInput,
  UpdateThreadMetadataInput,
} from "../operations/commands.ts";
import type { ThreadShellUpdate } from "./threadCommandQueue.ts";

/** What each thread command does to the thread's shell row, shown before the server answers. */

/** The server drops a thread's `pin:` tags when it stops being pinned. */
const withoutPinClass = (thread: OrchestrationV2ThreadShell) =>
  thread.tags === undefined ? {} : { tags: withPinTags(thread.tags, []) };

// Until accepted, a thread with work or a question in progress stays: the server may refuse it.
export const settle: ThreadShellUpdate = (thread, now, accepted) =>
  !accepted &&
  (thread.pendingRuntimeRequest !== null ||
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status))
    ? thread
    : {
        ...thread,
        pendingRuntimeRequest: null,
        settledOverride: "settled",
        settledAt: thread.settledOverride === "settled" ? (thread.settledAt ?? now) : now,
        unsettledAt: thread.activeOrderKey == null ? thread.unsettledAt : null,
        activeOrderKey: null,
        activeOrderAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        ...withoutPinClass(thread),
        snoozedAt: null,
        snoozedUntil: null,
        mailAndSettle:
          thread.mailAndSettle?.state === "pending_settle"
            ? {
                state: "settled",
                mailId: thread.mailAndSettle.mailId,
                mailboxEnvironmentId: thread.mailAndSettle.mailboxEnvironmentId,
                ...(thread.mailAndSettle.mailTitle === undefined
                  ? {}
                  : { mailTitle: thread.mailAndSettle.mailTitle }),
                settledAt: DateTime.formatIso(now),
              }
            : thread.mailAndSettle?.state === "settled"
              ? thread.mailAndSettle
              : null,
      };

export const unsettle =
  (input: Pick<UnsettleThreadInput, "reason" | "restoreUnsettledAt">): ThreadShellUpdate =>
  (thread, now) => ({
    ...thread,
    settledOverride: input.reason === "user" ? "active" : null,
    settledAt: null,
    mailAndSettle: null,
    unsettledAt:
      thread.settledOverride === "active"
        ? (thread.unsettledAt ?? null)
        : input.restoreUnsettledAt === undefined
          ? now
          : input.restoreUnsettledAt === null
            ? null
            : DateTime.makeUnsafe(input.restoreUnsettledAt),
  });

export const snooze =
  (input: Pick<SnoozeThreadInput, "snoozedUntil">): ThreadShellUpdate =>
  (thread, now, accepted) =>
    (!accepted &&
      ((thread.pendingRuntimeRequest !== null &&
        thread.pendingRuntimeRequest.kind !== "user_input") ||
        ["preparing", "queued", "starting"].includes(thread.status))) ||
    !(Date.parse(input.snoozedUntil) > DateTime.toEpochMillis(now))
      ? thread
      : {
          ...thread,
          snoozedUntil: DateTime.makeUnsafe(input.snoozedUntil),
          snoozedAt: now,
        };

export const unsnooze: ThreadShellUpdate = (thread) => ({
  ...thread,
  snoozedUntil: null,
  snoozedAt: null,
});

export const setAutoSettle =
  (input: Pick<SetThreadAutoSettleInput, "enabled">): ThreadShellUpdate =>
  (thread, now) => ({
    ...thread,
    autoSettleDisabledAt: input.enabled ? null : (thread.autoSettleDisabledAt ?? now),
  });

export const setPromoted =
  (input: { readonly promoted: boolean }): ThreadShellUpdate =>
  (thread, now) =>
    applyThreadPromotion(thread, input.promoted ? now : null);

export const pin =
  (input: Pick<PinThreadInput, "orderKey" | "pinTags">): ThreadShellUpdate =>
  (thread, now) => {
    // Changing a pinned thread's class leaves its snooze and settle state, as the server does.
    if (thread.pinnedAt != null && input.pinTags !== undefined) {
      return { ...thread, tags: withPinTags(thread.tags ?? [], input.pinTags) };
    }
    return {
      ...thread,
      pinnedAt: thread.pinnedAt ?? now,
      pinOrderKey: thread.pinnedAt == null ? (input.orderKey ?? null) : thread.pinOrderKey,
      ...(input.pinTags !== undefined
        ? { tags: withPinTags(thread.tags ?? [], input.pinTags) }
        : thread.pinnedAt == null
          ? withoutPinClass(thread)
          : {}),
      ...(thread.settledOverride === "settled"
        ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
        : {}),
      snoozedUntil: null,
      snoozedAt: null,
    };
  };

export const unpin: ThreadShellUpdate = (thread) => ({
  ...thread,
  pinnedAt: null,
  pinOrderKey: null,
  ...withoutPinClass(thread),
});

export const reorderPin =
  (input: Pick<ReorderPinnedThreadInput, "orderKey">): ThreadShellUpdate =>
  (thread) => ({ ...thread, pinOrderKey: input.orderKey });

export const reorderActive =
  (input: Pick<ReorderActiveThreadInput, "orderKey">): ThreadShellUpdate =>
  (thread, now) => ({ ...thread, activeOrderKey: input.orderKey, activeOrderAt: now });

// Shown at once, so a composer that releases its accepted pick keeps showing it.
export const setModelSelection =
  (input: Required<Pick<UpdateThreadMetadataInput, "modelSelection">>): ThreadShellUpdate =>
  (thread) => ({ ...thread, modelSelection: input.modelSelection });
