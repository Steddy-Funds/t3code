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
  unreachable: ({ mailbox }) => msg`${{ mailbox }} doesn't answer. They go when it's back.`,
  link_missing: ({ machine, mailbox }) => msg`${{ machine }} has no link to ${{ mailbox }}.`,
  link_refused: ({ machine, mailbox }) =>
    msg`${{ mailbox }} no longer accepts the link from ${{ machine }}.`,
  link_read_only: ({ machine, mailbox }) =>
    msg`The link from ${{ machine }} to ${{ mailbox }} can only read.`,
  mailbox_too_old: ({ mailbox }) => msg`${{ mailbox }} needs a newer T3 Code.`,
};

export function StuckMailNotice({ stuck }: { stuck: StuckMail }) {
  const gt = useGT();
  const m = useMessages();
  const machine = useEnvironment(stuck.environmentId)?.label ?? stuck.environmentId;
  const needsLink = stuck.reason.startsWith("link_");
  return (
    <Alert variant="warning" size="compact" className="mb-1.5">
      <TriangleAlertIcon />
      <AlertTitle>
        {gt`${plural(
          { count: stuck.count },
          {
            "=1": part`1 mail can't reach ${{ mailbox: stuck.mailboxName }}`,
            other: part`${{ count: stuck.count }} mails can't reach ${{ mailbox: stuck.mailboxName }}`,
          },
        )}`}
      </AlertTitle>
      <AlertDescription>
        <span>
          {m(WHY[stuck.reason]({ machine, mailbox: stuck.mailboxName }))}
          {needsLink ? (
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
