import { signedOnlyRejectionMessage } from "@t3tools/client-runtime/signed-message-ui";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useEffect } from "react";
import {
  stackedThreadToast,
  toastManager,
  type StackedThreadToastOptions,
} from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { navigateToIdentitySettings } from "~/state/signedMessages";
import { fireEntries, type FireEntry } from "../outbox";
import { fireTransport } from "../outbox/client";
import type { FireRecord } from "../outbox/database";
import { isQueued } from "../outbox/store";
import { openFireBox } from "./index";

function toastId(entry: FireEntry) {
  return "fire:" + entry.input.threadId;
}

export function useFireNotices() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const onError = useStableCallback((error: unknown) => {
    toastManager.add({
      id: "fire:local-error",
      type: "error",
      title: gt`Couldn’t save this message`,
      description: error instanceof Error ? error.message : String(error),
    });
  });
  const show = useStableCallback((row: FireRecord, status: string) => {
    const { entry } = row;
    const retry = () => void fireEntries.retry(entry.id).catch(onError);
    function notice(): StackedThreadToastOptions {
      if (entry.signedOnly) {
        return {
          type: "warning",
          timeout: 0,
          title:
            entry.signedOnly.reason === "unsigned"
              ? gt`This server only accepts signed messages. Set up a signing key to send.`
              : m(signedOnlyRejectionMessage(entry.signedOnly)),
          actionProps: {
            children: gt`Identity settings`,
            onClick: () => navigateToIdentitySettings(navigate),
          },
        };
      }
      if (entry.signingError) {
        const reason = entry.signingError.trim();
        const title = /^(Couldn['’]t sign|Could not sign)/i.test(reason)
          ? reason
          : gt`Couldn't sign: ${{ reason }}`;
        return {
          type: "warning",
          timeout: 0,
          title,
          actionProps: { children: gt`Try again`, onClick: retry },
          data: {
            secondaryActionProps: {
              children: gt`Send unsigned`,
              onClick: () => void fireEntries.sendUnsigned(entry.id).catch(onError),
            },
          },
        };
      }
      if (entry.state === "untranscribed") {
        return {
          type: "warning",
          timeout: 0,
          title: gt`Transcription failed`,
          actionProps: { children: gt`Retry`, onClick: retry },
        };
      }
      if (entry.sendError) {
        return {
          type: "error",
          timeout: 0,
          title: entry.sendError,
          actionProps: { children: gt`Edit`, onClick: () => openFireBox({ entryId: entry.id }) },
          data: { secondaryActionProps: { children: gt`Retry`, onClick: retry } },
        };
      }
      if (status === "transcribing") {
        return { type: "loading", timeout: 0, title: gt`Transcribing…` };
      }
      const machine = fireTransport.target(entry.environmentId).label;
      const firstWords = entry.input.text.trim().split(/\s+/).slice(0, 10).join(" ").slice(0, 96);
      return {
        type: status === "waiting" ? "info" : "success",
        title: status === "waiting" ? gt`Waits for ${{ machine }}` : gt`Fired`,
        description: firstWords,
        timeout: 4_000,
      };
    }
    const options = notice();
    toastManager.add({
      id: toastId(entry),
      ...stackedThreadToast({ ...options, data: { ...options.data, hideCopyButton: true } }),
      actionProps: options.actionProps,
      description: options.description,
    });
  });
  const onWaiting = useStableCallback((environmentId: EnvironmentId) => {
    const row = fireEntries
      .records()
      .find((item) => isQueued(item) && item.entry.environmentId === environmentId);
    if (row) show(row, "waiting");
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publish only transitions from the durable outbox to the shared toast manager
  useEffect(() => {
    const visible = new Map<string, string>();
    return fireEntries.subscribe(() => {
      const current = new Set<string>();
      for (const row of fireEntries.records()) {
        const { entry } = row;
        if (entry.deletedAt || (!isQueued(row) && entry.state !== "untranscribed")) continue;
        const status = entry.sendError
          ? "refused"
          : entry.state === "transcribing" ||
              entry.state === "untranscribed" ||
              entry.state === "not_signed"
            ? entry.state
            : fireTransport.target(entry.environmentId).connected
              ? "fired"
              : "waiting";
        const id = toastId(entry);
        current.add(id);
        if (visible.get(id) === status) continue;
        visible.set(id, status);
        show(row, status);
      }
      for (const [id, status] of visible) {
        if (current.has(id)) continue;
        if (status !== "fired" && status !== "waiting") toastManager.close(id);
        visible.delete(id);
      }
    });
  }, [show]);
  return { onError, onWaiting };
}
