import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { fireMoveRequest } from "@t3tools/client-runtime/fire/presentation";
import { createFireCommands } from "@t3tools/client-runtime/operations";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { FireDelivery, ScopedThreadRef, ThreadPlace } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ArrowRightIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useAtomCommand } from "~/state/use-atom-command";
import { refreshFireHistory } from "../list/useFireShelf";

export const { fireMove } = createFireCommands(connectionAtomRuntime);

export function MoveFire({
  origin,
  delivery,
  inline = false,
  onMoved,
}: {
  origin: ScopedThreadRef;
  delivery: FireDelivery;
  inline?: boolean;
  onMoved?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(fireMove.permissionAtom(origin.environmentId));
  const move = useAtomCommand(fireMove, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const candidates = delivery.candidates?.slice(0, 2);
  if (!allowed || !candidates?.length || (delivery.state !== "sent" && delivery.state !== "failed"))
    return null;
  const choose = async (candidate: ThreadPlace) => {
    if (busy || !allowed) return;
    setBusy(true);
    setError(null);
    const result = await move(fireMoveRequest(origin, delivery, candidate));
    setBusy(false);
    if (result._tag === "Failure") {
      setError(
        isAtomCommandOutcomeUnknown(result)
          ? gt`Could not confirm the move. Check Fire and forget.`
          : (errorDisplayMessage(squashAtomCommandFailure(result), m) ??
              gt`Could not move the message.`),
      );
      return;
    }
    refreshFireHistory(origin.environmentId);
    setOpen(false);
    onMoved?.();
  };

  const choices = (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      <span className="me-1 text-xs text-muted-foreground">{gt`Move to`}</span>
      {candidates.map((candidate) => (
        <Button
          key={JSON.stringify([candidate.environmentId, candidate.threadId])}
          className="max-w-full"
          variant="outline"
          size="xs"
          disabled={busy}
          onClick={() => void choose(candidate)}
        >
          <span className="truncate">{candidate.title || gt`Untitled thread`}</span>
        </Button>
      ))}
      {error ? (
        <span
          role="alert"
          className="block w-full text-xs wrap-anywhere text-destructive-foreground"
        >
          {error}
        </span>
      ) : null}
    </span>
  );
  return inline ? (
    choices
  ) : (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        label={gt`Move to`}
        render={
          <PopoverTrigger
            render={<Button variant="ghost-muted" size="icon-sm" aria-label={gt`Move to`} />}
          />
        }
      >
        <ArrowRightIcon aria-hidden />
      </SharedTooltipTrigger>
      <PopoverPopup align="end" aria-label={gt`Move to`}>
        <div className="w-max max-w-[min(18rem,calc(100vw-4rem))]">{choices}</div>
      </PopoverPopup>
    </Popover>
  );
}
