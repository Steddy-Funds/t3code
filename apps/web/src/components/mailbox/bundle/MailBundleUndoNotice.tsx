import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { Undo2Icon } from "lucide-react";
import { useState } from "react";

import { requestWorkspaceFocus } from "~/lib/workspaceFocus";

import { Button } from "../../ui/button";
import { toastManager } from "../../ui/toast";
import { type HeldMailBundle, undoMailBundle } from "./mailBundleSend";

export function MailBundleUndoNotice({ held }: { readonly held: HeldMailBundle }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [undoing, setUndoing] = useState(false);

  const isDone = held.items.every(({ messageId }) => messageId === null);
  const count = held.items.length;

  const undo = async () => {
    setUndoing(true);
    const problem = await undoMailBundle(held);
    setUndoing(false);
    if (problem === null) {
      requestWorkspaceFocus({ area: "mailbox" });
      void navigate({ to: "/mailbox/$mailId", params: { mailId: held.leadMailId } });
      return;
    }
    toastManager.add({ type: "error", title: gt`Not undone`, description: m(problem) });
  };

  return (
    <div
      role="status"
      className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background py-1 pr-1 pl-2.5 text-xs"
    >
      <Undo2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">
        {isDone
          ? gt`Done (${{ count }})`
          : held.label
            ? gt`Sent "${{ label: held.label }}"`
            : gt`Sent to ${{ count }} mails`}
      </span>
      <Button size="xs" variant="ghost" disabled={undoing} onClick={() => void undo()}>
        {gt`Undo`}
      </Button>
    </div>
  );
}
