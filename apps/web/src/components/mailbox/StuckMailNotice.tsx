import type { StuckMail } from "@t3tools/client-runtime/state/mailbox";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages, type Msg } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import { useEnvironment } from "~/state/environments";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";

const WHY: Record<
  StuckMail["reason"],
  (names: { machine: string; mailbox: string }) => string | Msg
> = {
  unreachable: ({ mailbox }) => msg`On its way again when ${{ mailbox }} is back.`,
  link_missing: ({ machine, mailbox }) => msg`${{ machine }} has no link to ${{ mailbox }}.`,
  link_refused: ({ machine, mailbox }) =>
    msg`${{ mailbox }} no longer accepts the link from ${{ machine }}.`,
  link_read_only: ({ machine, mailbox }) =>
    msg`The link from ${{ machine }} to ${{ mailbox }} can only read.`,
  mailbox_too_old: ({ mailbox }) => msg`${{ mailbox }} needs a newer T3 Code.`,
  mail_not_found: ({ mailbox }) => msg`Gone from ${{ mailbox }}. Only the agent can send it again.`,
};

export function useStuckMailWords(stuck: StuckMail) {
  const gt = useGT();
  const m = useMessages();
  const machine = useEnvironment(stuck.environmentId)?.label ?? stuck.environmentId;
  const mailbox = stuck.mailboxName;
  return {
    what: gt`${plural(
      { count: stuck.count },
      {
        "=1": part`1 mail from ${{ machine }} can't reach ${{ mailbox }}`,
        other: part`${{ count: stuck.count }} mails from ${{ machine }} can't reach ${{ mailbox }}`,
      },
    )}`,
    why: m(WHY[stuck.reason]({ machine, mailbox })),
  };
}

export function StuckMailNotice({ stuck }: { stuck: StuckMail }) {
  const gt = useGT();
  const { what, why } = useStuckMailWords(stuck);
  return (
    <Alert variant="warning" size="compact">
      <TriangleAlertIcon />
      <AlertTitle>{what}</AlertTitle>
      <AlertDescription>
        <span>
          {why}
          {stuck.reason.startsWith("link_") ? (
            <>
              {" "}
              <Link to="/settings/connections" className="underline underline-offset-2">
                {gt`Connections`}
              </Link>
            </>
          ) : null}
        </span>
      </AlertDescription>
    </Alert>
  );
}
