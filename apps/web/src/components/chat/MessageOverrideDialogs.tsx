import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type MessageRef,
  type OverrideHolder,
  type ThreadId,
} from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { newMessageId } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";
import { identityEnvironment } from "~/state/identity";
import {
  openOverrideNotifyModal,
  pendingOverrideNotifyAtom,
  signDesktopStatement,
  type PendingOverrideNotify,
} from "~/state/signedMessages";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

const MAX_NOTIFY_THREADS = 10;

export function WithdrawMessageDialog({
  open,
  onOpenChange,
  environmentId,
  target,
  messagePreview,
  fingerprint,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly target: MessageRef;
  readonly messagePreview: string;
  readonly fingerprint?: string | undefined;
}) {
  const gt = useGT();
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const recordOverride = useAtomCommand(identityEnvironment.recordOverride, {
    reportFailure: false,
  });

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setErrorText(null);
    const trimmedReason = reason.trim();
    const signed = await signDesktopStatement({
      environmentId,
      threadId: target.threadId,
      messageId: newMessageId(),
      kind: "retract",
      text: trimmedReason,
      overrides: target,
      ...(fingerprint ? { fingerprint } : {}),
    }).catch((error: unknown) => ({
      ok: false as const,
      message: error instanceof Error ? error.message : gt`Could not sign withdrawal.`,
    }));
    if (!signed.ok) {
      setErrorText(signed.message);
      setSubmitting(false);
      return;
    }
    const recorded = await recordOverride({
      environmentId,
      input: {
        statement: signed.statement,
        armored: signed.armored,
        text: trimmedReason,
      },
    });
    setSubmitting(false);
    if (recorded._tag === "Failure") {
      setErrorText(gt`Could not record withdrawal on this server.`);
      return;
    }
    setReason("");
    onOpenChange(false);
    openOverrideNotifyModal({ environmentId, target, kind: "retract" });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <form className="contents" onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader>
            <DialogTitle>
              <T>Withdraw message</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-sm text-foreground">
              <div className="line-clamp-3 whitespace-pre-wrap wrap-break-word">
                {messagePreview}
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="withdraw-reason-input" className="block text-sm font-medium">
                <T>Reason (optional)</T>
              </label>
              <Input
                id="withdraw-reason-input"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                disabled={submitting}
              />
            </div>
            {errorText ? <p className="text-destructive text-sm">{errorText}</p> : null}
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" variant="destructive" disabled={submitting}>
              {submitting ? <Spinner size="sm" /> : null}
              <T>Withdraw</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function defaultSelectedHolderIds(holders: ReadonlyArray<OverrideHolder>): ReadonlySet<ThreadId> {
  const selected = new Set<ThreadId>();
  for (const holder of holders) {
    if (selected.size >= MAX_NOTIFY_THREADS) break;
    if (holder.active && !holder.alreadyNotified) {
      selected.add(holder.threadId);
    }
  }
  return selected;
}

function OverrideHolderRow({
  holder,
  checked,
  disabled,
  onToggle,
}: {
  readonly holder: OverrideHolder;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onToggle: (checked: boolean) => void;
}) {
  const holderEnvironment = useEnvironment(holder.environmentId);
  const machineLabel = holderEnvironment?.label;
  return (
    <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-border/70 px-3 py-2.5 text-sm hover:bg-accent/40">
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={(value) => onToggle(Boolean(value))}
      />
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="truncate font-medium text-foreground">{holder.title}</span>
        {machineLabel ? (
          <span className="shrink-0 truncate text-muted-foreground text-xs">{machineLabel}</span>
        ) : null}
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {holder.alreadyNotified ? (
          <Badge size="sm" variant="outline">
            <T>Notified</T>
          </Badge>
        ) : null}
        {holder.active ? (
          <Badge size="sm" variant="info">
            <T>Running</T>
          </Badge>
        ) : holder.settled ? (
          <span className="text-muted-foreground text-xs">
            <T>Sees it if it runs again</T>
          </span>
        ) : (
          <Badge size="sm" variant="outline">
            <T>Idle</T>
          </Badge>
        )}
      </span>
    </label>
  );
}

export function OverrideNotifyDialog() {
  const pending = useAtomValue(pendingOverrideNotifyAtom);
  if (!pending) return null;
  const dialogKey = `${pending.environmentId}:${pending.target.threadId}:${pending.target.messageId}:${pending.kind}`;
  return <OverrideNotifyDialogInner key={dialogKey} pending={pending} />;
}

function OverrideNotifyDialogInner({ pending }: { readonly pending: PendingOverrideNotify }) {
  const gt = useGT();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [holders, setHolders] = useState<ReadonlyArray<OverrideHolder>>([]);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<ThreadId>>(new Set());
  const loadHolders = useAtomCommand(identityEnvironment.overrideHolders, {
    reportFailure: false,
  });
  const notifyOverride = useAtomCommand(identityEnvironment.notifyOverride, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads quoting threads when the override notify dialog mounts
  useEffect(() => {
    let cancelled = false;
    void loadHolders({
      environmentId: pending.environmentId,
      input: { ref: pending.target },
    }).then((result) => {
      if (cancelled) return;
      setLoading(false);
      if (result._tag === "Success") {
        setHolders(result.value.holders);
        setSelectedIds(defaultSelectedHolderIds(result.value.holders));
      } else {
        setHolders([]);
        setSelectedIds(new Set());
        setLoadError(gt`Could not load threads that quote this message.`);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [pending, loadHolders, gt]);

  const handleRetry = async () => {
    setLoading(true);
    setLoadError(null);
    const result = await loadHolders({
      environmentId: pending.environmentId,
      input: { ref: pending.target },
    });
    setLoading(false);
    if (result._tag === "Success") {
      setHolders(result.value.holders);
      setSelectedIds(defaultSelectedHolderIds(result.value.holders));
    } else {
      setHolders([]);
      setSelectedIds(new Set());
      setLoadError(gt`Could not load threads that quote this message.`);
    }
  };

  const toggleHolder = (threadId: ThreadId, checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) {
        if (next.size >= MAX_NOTIFY_THREADS) return current;
        next.add(threadId);
      } else {
        next.delete(threadId);
      }
      return next;
    });
  };

  const handleClose = () => {
    openOverrideNotifyModal(null);
  };

  const handleNotify = async () => {
    const threadIds = [...selectedIds];
    if (threadIds.length === 0) {
      handleClose();
      return;
    }
    setSubmitting(true);
    const result = await notifyOverride({
      environmentId: pending.environmentId,
      input: { ref: pending.target, threadIds },
    });
    setSubmitting(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not notify selected threads.`,
      });
      return;
    }
    const notifiedCount = result.value.notified.length;
    if (notifiedCount > 0) {
      toastManager.add({
        type: "success",
        title: gt`${plural(
          { count: notifiedCount },
          {
            one: part`Notified ${{ count: notifiedCount }} thread`,
            other: part`Notified ${{ count: notifiedCount }} threads`,
          },
        )}`,
      });
    }
    handleClose();
  };

  const selectedCount = selectedIds.size;

  return (
    <Dialog open onOpenChange={(open) => !open && handleClose()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {pending.kind === "replace" ? (
              <T>Notify threads of replacement</T>
            ) : (
              <T>Notify threads of withdrawal</T>
            )}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {loading ? (
            <div className="flex items-center justify-center py-6">
              <Spinner size="md" />
            </div>
          ) : loadError ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2.5 text-sm">
              <p className="text-destructive">{loadError}</p>
              <Button type="button" size="xs" variant="outline" onClick={() => void handleRetry()}>
                <T>Retry</T>
              </Button>
            </div>
          ) : holders.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              <T>No other threads quote this message.</T>
            </p>
          ) : (
            <div className="space-y-2">
              {holders.map((holder) => {
                const checked = selectedIds.has(holder.threadId);
                const disabled = (!checked && selectedCount >= MAX_NOTIFY_THREADS) || submitting;
                return (
                  <OverrideHolderRow
                    key={holder.threadId}
                    holder={holder}
                    checked={checked}
                    disabled={disabled}
                    onToggle={(value) => toggleHolder(holder.threadId, value)}
                  />
                );
              })}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={handleClose}>
            {holders.length === 0 ? <T>Done</T> : <T>Skip</T>}
          </Button>
          {holders.length > 0 ? (
            <Button
              type="button"
              disabled={submitting || selectedCount === 0}
              onClick={() => void handleNotify()}
            >
              {submitting ? <Spinner size="sm" /> : null}
              {gt`${plural(
                { count: selectedCount },
                {
                  one: part`Notify ${{ count: selectedCount }} thread`,
                  other: part`Notify ${{ count: selectedCount }} threads`,
                },
              )}`}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
