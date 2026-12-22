import { RETURN_FROM_SANDBOX_FIRST } from "@t3tools/client-runtime/state/compute";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { openSandboxDialog, useSandboxHostName } from "~/state/compute";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

/** In place of a dialog that would move the thread with this machine's folder. */
export function InSandboxDialog({
  threadRef,
  title,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly title: ReactNode;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const machine = useSandboxHostName(threadRef.environmentId)(threadRef.environmentId);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{m(RETURN_FROM_SANDBOX_FIRST)}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={() => {
              onClose();
              openSandboxDialog(threadRef, "return");
            }}
          >
            {gt`Return to ${{ machine }}…`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
