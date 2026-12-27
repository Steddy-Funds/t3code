import type { MailId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { decodeWorkspaceCardParams } from "../components/mailbox/cards/mailCards.logic";
import { MailboxPage } from "../components/mailbox/MailboxPage";

function MailCardWorkspaceRoute() {
  const { mailId, seq, cardId } = Route.useParams();
  const parsed = decodeWorkspaceCardParams(seq, cardId);
  return <MailboxPage mailId={mailId as MailId} workspaceCard={parsed ?? "invalid"} />;
}

export const Route = createFileRoute("/_chat/mailbox/$mailId_/$seq/$cardId")({
  component: MailCardWorkspaceRoute,
});
