import { signedOnlyRejectionMessage } from "@t3tools/client-runtime/signed-message-ui";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef } from "react";
import {
  stackedThreadToast,
  toastManager,
  type StackedThreadToastOptions,
} from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { navigateToIdentitySettings } from "~/state/signedMessages";
import { fireEntries, isLocallyFiredThread, type FireEntry } from "../outbox";
import { fireTransport } from "../outbox/client";
import type { FireRecord } from "../outbox/database";
import { firstInLine } from "../outbox/delivery";
import { isQueued } from "../outbox/store";
import { openFireBox } from "./index";

function toastId(entry: FireEntry) {
  return "fire:" + entry.input.threadId;
}

function previewWords(text: string) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const head = words.slice(0, 10).join(" ");
  if (words.length > 10 || head.length > 96) return head.slice(0, 95).trimEnd() + "…";
  return head;
}

function isHeadBlocking(head: FireRecord) {
  return (
    head.editing ||
    Boolean(head.entry.sendError) ||
    head.entry.state === "not_signed" ||
    head.entry.state === "untranscribed"
  );
}

export function useFireNotices(openEntryId?: string) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const visible = useRef(new Map<string, string>());
  const openId = useRef<string | undefined>(openEntryId);
  const onError = useStableCallback((error: unknown) => {
    toastManager.add({
      id: "fire:local-error",
      type: "error",
      title: gt`Couldn’t save this message`,
      description: error instanceof Error ? error.message : String(error),
    });
  });
  const show = useStableCallback((row: FireRecord, status: string, blockedBy?: FireEntry) => {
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
      if (status === "blocked") {
        const blocker = blockedBy ? previewWords(blockedBy.input.text) : "";
        return {
          type: "info",
          title: gt`Waiting behind an earlier message`,
          description: blocker || previewWords(entry.input.text),
          timeout: 4_000,
        };
      }
      const machine = fireTransport.target(entry.environmentId).label;
      return {
        type: status === "waiting" ? "info" : "success",
        title: status === "waiting" ? gt`Waits for ${{ machine }}` : gt`Fired`,
        description: previewWords(entry.input.text),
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
    const row = firstInLine(fireEntries.records(), environmentId);
    if (!row || !isQueued(row) || !isLocallyFiredThread(row.entry.input.threadId)) return;
    const id = toastId(row.entry);
    if (visible.current.get(id) === "waiting") return;
    visible.current.set(id, "waiting");
    show(row, "waiting");
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publish only transitions from the durable outbox to the shared toast manager
  useEffect(() => {
    openId.current = openEntryId;
    const shown = visible.current;
    const sync = () => {
      const records = fireEntries.records();
      const current = new Set<string>();
      for (const row of records) {
        const { entry } = row;
        if (entry.deletedAt || (!isQueued(row) && entry.state !== "untranscribed")) continue;
        if (!isQueued(row) && entry.state === "untranscribed" && entry.id === openId.current) {
          continue;
        }
        const owned = isQueued(row)
          ? isLocallyFiredThread(entry.input.threadId)
          : fireEntries.isLocalRecording(entry.id);
        if (!owned) continue;
        const head = isQueued(row) ? firstInLine(records, entry.environmentId) : undefined;
        const blockedBy =
          head && head.entry.id !== entry.id && isHeadBlocking(head) ? head.entry : undefined;
        const status = entry.sendError
          ? "refused"
          : entry.state === "transcribing" ||
              entry.state === "untranscribed" ||
              entry.state === "not_signed"
            ? entry.state
            : blockedBy
              ? "blocked"
              : fireTransport.target(entry.environmentId).connected
                ? "fired"
                : "waiting";
        const id = toastId(entry);
        current.add(id);
        if (shown.get(id) === status) continue;
        shown.set(id, status);
        show(row, status, blockedBy);
      }
      for (const [id, status] of shown) {
        if (current.has(id)) continue;
        if (status !== "fired" && status !== "waiting" && status !== "blocked")
          toastManager.close(id);
        shown.delete(id);
      }
    };
    sync();
    return fireEntries.subscribe(sync);
  }, [openEntryId, show]);
  return { onError, onWaiting };
}
