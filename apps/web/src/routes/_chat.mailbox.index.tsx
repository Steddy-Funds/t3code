import { createFileRoute } from "@tanstack/react-router";

import { MailboxPage } from "../components/mailbox/MailboxPage";

export const Route = createFileRoute("/_chat/mailbox/")({
  component: () => <MailboxPage />,
});
