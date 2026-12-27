import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { signedOnlyRejectionMessage } from "@t3tools/client-runtime/signed-message-ui";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import { PencilIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { RelativeTimeLabel } from "~/components/sidebar/SidebarThreadRow";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { navigateToIdentitySettings, useSignedMessagesOnly } from "~/state/signedMessages";
import { editWaitingEntry, fireEntries, type FireEntry } from "./outboxAdapter";

export function LocalFireRow({
  entry,
  machine,
  close,
  onDeleted,
}: {
  entry: FireEntry;
  machine: string | undefined;
  onDeleted: (id: string) => void;
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const requiresSigning = useSignedMessagesOnly(entry.environmentId);
  const [busy, setBusy] = useState(false);
  const locked = busy || entry.state === "sending";
  const detail = entry.signingError?.trim();
  const signingFailed = entry.state === "not_signed";
  const transcriptionFailed = entry.state === "untranscribed";
  const signedOnly = entry.signedOnly !== undefined || (requiresSigning && signingFailed);
  const error = entry.signedOnly
    ? m(signedOnlyRejectionMessage(entry.signedOnly, { locale }))
    : signingFailed
      ? detail
        ? /^(Couldn['’]t sign|Could not sign)/i.test(detail)
          ? detail
          : gt`Couldn't sign: ${{ detail }}`
        : gt`Couldn't sign`
      : transcriptionFailed
        ? entry.transcriptionError || gt`Couldn't transcribe the recording`
        : entry.sendError || null;
  const status =
    entry.state === "sending"
      ? gt`Sending…`
      : entry.state === "transcribing"
        ? gt`Transcribing…`
        : entry.state === "capturing"
          ? gt`Capturing…`
          : machine
            ? gt`Waiting for ${{ machine }}`
            : gt`Waiting`;
  const report = (reason: unknown) => {
    toastManager.add({
      type: "error",
      title: thrownErrorMessage(reason, m) ?? gt`Could not update the message.`,
    });
  };
  const act = async (action: "edit" | "remove" | "retry" | "sendUnsigned") => {
    if (!fireEntries || locked) return;
    setBusy(true);
    try {
      if (action === "edit") {
        await editWaitingEntry(entry.id);
        close();
      } else {
        await fireEntries[action](entry.id);
        if (action === "remove" && fireEntries.record(entry.id)?.entry.deletedAt) {
          onDeleted(entry.id);
        }
      }
    } catch (reason) {
      report(reason);
    }
    setBusy(false);
  };

  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)_3.5rem] items-start gap-1 py-2">
      <div className="flex items-baseline gap-2 pt-1 pe-2">
        <span className="line-clamp-2 min-w-0 flex-1 text-sm wrap-anywhere">
          {entry.input.text.trim() || (entry.recording ? gt`Voice message` : gt`Screenshot`)}
        </span>
        <time
          className="shrink-0 text-xs text-muted-foreground tabular-nums"
          dateTime={entry.input.firedAt}
        >
          <RelativeTimeLabel timestamp={entry.input.firedAt} />
        </time>
      </div>
      {error ? (
        <div className="col-span-full row-start-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-destructive/20 bg-destructive/5 p-2">
          <p className="min-w-0 flex-auto text-xs wrap-anywhere text-destructive-foreground">
            {error}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {signedOnly ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  close();
                  navigateToIdentitySettings(navigate);
                }}
              >{gt`Identity settings`}</Button>
            ) : signingFailed ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={locked}
                onClick={() => void act("sendUnsigned")}
              >{gt`Send unsigned`}</Button>
            ) : null}
            <Button size="xs" variant="outline" disabled={locked} onClick={() => void act("retry")}>
              {transcriptionFailed ? gt`Retry` : gt`Try again`}
            </Button>
          </div>
        </div>
      ) : (
        <p className="col-span-full row-start-2 text-xs wrap-anywhere text-muted-foreground">
          {status}
        </p>
      )}
      {entry.state !== "sending" ? (
        <div className="col-start-2 row-start-1 flex items-center justify-end">
          <SharedTooltipTrigger
            label={gt`Edit waiting message`}
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                disabled={locked}
                aria-label={gt`Edit waiting message`}
                onClick={() => void act("edit")}
              />
            }
          >
            <PencilIcon aria-hidden />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            label={gt`Delete waiting message`}
            render={
              <Button
                size="icon-sm"
                variant="ghost-destructive"
                disabled={locked}
                aria-label={gt`Delete waiting message`}
                onClick={() => void act("remove")}
              />
            }
          >
            <Trash2Icon aria-hidden />
          </SharedTooltipTrigger>
        </div>
      ) : null}
    </li>
  );
}
