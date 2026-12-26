import type { MailId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { MailboxPage } from "../components/mailbox/MailboxPage";

function MailRoute() {
  const { mailId } = Route.useParams();
  return <MailboxPage mailId={mailId as MailId} />;
}

export const Route = createFileRoute("/_chat/mailbox/$mailId")({
  component: MailRoute,
});
