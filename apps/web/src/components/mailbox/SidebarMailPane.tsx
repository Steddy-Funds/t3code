import { mailQueue } from "@t3tools/client-runtime/state/mailbox";
import { type MailId, THREAD_JUMP_KEYBINDING_COMMANDS } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { SquarePenIcon } from "lucide-react";
import { type MouseEvent as ReactMouseEvent, useEffect } from "react";

import { openFireBox } from "~/fire/box";
import { FireAttentionRow } from "~/fire/list/FireAttentionRow";
import { useFireAvailable } from "~/fire/outbox";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { formatSnapShotShortcutLabel } from "~/lib/snapShotShortcut";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useMailboxState } from "~/state/mailbox";

import { useCustomSnoozeRequest } from "../customSnoozeDialogStore";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { useSidebarMobile } from "../ui/sidebar";
import { useVisibleMailIds } from "./MailAnswered";
import { MailQueue, useOpenMailId } from "./MailQueue";
import { leadMailIdForOpenMail } from "@t3tools/client-runtime/state/mailBundle";

const OPEN_DIALOG_SELECTOR =
  '[role="alertdialog"], [role="dialog"][aria-modal="true"], [data-slot="dialog-popup"]:is([data-open],[data-ending-style]), [data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])';

const isDialogOpen = (): boolean =>
  useCustomSnoozeRequest.getState().request !== null ||
  document.querySelector(OPEN_DIALOG_SELECTOR) !== null;

const takesKeys = (event: KeyboardEvent): boolean =>
  !event.repeat && !isCommandPaletteOpen() && !isModelPickerOpen() && !isDialogOpen();

export function SidebarMailPane() {
  const gt = useGT();
  const mailbox = useMailboxState();
  const openMailId = useOpenMailId();
  const navigate = useNavigate();
  const mailIds = useVisibleMailIds(mailbox);
  const fireAvailable = useFireAvailable();
  const fireShortcut = useClientSettings((settings) => settings.snapShotShortcut);
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const fireShortcutLabel = formatSnapShotShortcutLabel(fireShortcut);
  const handleComposeFire = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (isMobile) setOpenMobile(false);
    openFireBox({ opener: event.currentTarget });
  };

  const open = useStableCallback((event: KeyboardEvent, mailId: MailId | undefined) => {
    event.preventDefault();
    event.stopPropagation();
    if (mailId !== undefined) void navigate({ to: "/mailbox/$mailId", params: { mailId } });
  });
  const currentMailId =
    mailbox.state === "ready"
      ? leadMailIdForOpenMail(mailQueue(mailbox.view.mails), openMailId)
      : openMailId;
  const step = useStableCallback((event: KeyboardEvent, by: 1 | -1) => {
    const at = mailIds.findIndex((id) => id === currentMailId);
    open(event, mailIds[at === -1 ? 0 : at + by]);
  });
  const jump = useStableCallback((event: KeyboardEvent, position: number) =>
    open(event, mailIds[position]),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the shortcuts that step through mail for as long as the mail list is shown
  useEffect(() => {
    const disposers = [
      registerCommands(
        {
          "thread.previous": (event) => step(event, -1),
          "thread.next": (event) => step(event, 1),
        },
        { capture: true, when: takesKeys },
      ),
      registerCommands(
        Object.fromEntries(
          THREAD_JUMP_KEYBINDING_COMMANDS.map((command, position) => [
            command,
            (event: KeyboardEvent) => jump(event, position),
          ]),
        ),
        { when: takesKeys },
      ),
    ];
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, [jump, step]);

  return (
    <>
      <div className="flex shrink-0 flex-col gap-1 px-(--sidebar-content-inset) pt-(--sidebar-content-inset) empty:hidden">
        <FireAttentionRow />
        {fireAvailable ? (
          <div className="flex items-center justify-end">
            <SidebarHeaderIconButton
              label={gt`Fire and forget`}
              tooltip={gt`Fire and forget (${{ shortcut: fireShortcutLabel }})`}
              onClick={handleComposeFire}
            >
              <SquarePenIcon />
            </SidebarHeaderIconButton>
          </div>
        ) : null}
      </div>
      <MailQueue />
    </>
  );
}
