import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type { MailFileView } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CircleAlertIcon } from "lucide-react";

import ChatMarkdown from "../../ChatMarkdown";
import { Skeleton } from "../../ui/skeleton";
import { MailCommentableText, MailTextCommentViewport } from "../MailTextComments";
import { useMailCards } from "./MailCardsContext";
import { useMailTextFile } from "./useMailTextFile";

export function MailCardDocumentView({
  message,
  fileName,
  viewport,
}: {
  readonly message: AgentMailMessage;
  readonly fileName: string;
  readonly viewport?: HTMLElement | null | undefined;
}) {
  const file = message.files.find(({ name }) => name === fileName);
  return (
    <MailTextCommentViewport viewport={viewport} className="min-w-0 flex-1">
      <MailTextFileDocument seq={message.seq} file={file} />
    </MailTextCommentViewport>
  );
}

export function MailTextFileDocument({
  seq,
  file,
}: {
  readonly seq: number;
  readonly file: MailFileView | undefined;
}) {
  const gt = useGT();
  const { mailRef, machine } = useMailCards();
  const loaded = useMailTextFile(mailRef.environmentId, mailRef.mailId, file);

  if (loaded.state === "loading") {
    return (
      <div role="status" aria-label={gt`Loading document`} className="flex flex-col gap-3 py-2">
        <Skeleton className="h-4 w-2/5" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-11/12" />
        <Skeleton className="h-3 w-4/5" />
      </div>
    );
  }
  if (loaded.state === "away") {
    const message =
      loaded.fileState === "arriving"
        ? gt`This document is still on its way.`
        : loaded.fileState === "failed"
          ? gt`This document didn't arrive.`
          : gt`Still on ${{ machine }}: no room here.`;
    return (
      <p role="status" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
        <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
        {message}
      </p>
    );
  }
  if (loaded.state === "error" || file === undefined) {
    return (
      <p role="alert" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
        <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
        <T>This document couldn't be loaded.</T>
      </p>
    );
  }
  return (
    <MailCommentableText seq={seq} file={file.name}>
      <ChatMarkdown text={loaded.text} cwd={undefined} environmentId={mailRef.environmentId} />
    </MailCommentableText>
  );
}
