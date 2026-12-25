import { mailQueue } from "@t3tools/client-runtime/state/mailbox";
import { type MailId, THREAD_JUMP_KEYBINDING_COMMANDS } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { useStableCallback } from "~/hooks/useStableCallback";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useMailboxState } from "~/state/mailbox";

import { MailQueue, useOpenMailId } from "./MailQueue";

const takesKeys = (event: KeyboardEvent): boolean =>
  !event.repeat && !isCommandPaletteOpen() && !isModelPickerOpen();

export function SidebarMailPane() {
  const mailbox = useMailboxState();
  const openMailId = useOpenMailId();
  const navigate = useNavigate();
  const queue = mailbox.state === "ready" ? mailQueue(mailbox.view.mails) : [];

  const open = useStableCallback((event: KeyboardEvent, mailId: MailId | undefined) => {
    event.preventDefault();
    event.stopPropagation();
    if (mailId !== undefined) void navigate({ to: "/mailbox/$mailId", params: { mailId } });
  });
  const step = useStableCallback((event: KeyboardEvent, by: 1 | -1) => {
    const at = queue.findIndex(({ id }) => id === openMailId);
    open(event, queue[at === -1 ? 0 : at + by]?.id);
  });
  const jump = useStableCallback((event: KeyboardEvent, position: number) =>
    open(event, queue[position]?.id),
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

  return <MailQueue />;
}
