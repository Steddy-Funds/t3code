import {
  linkedMailFile,
  linkMailFiles,
  mailFileShows,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { type EnvironmentId, mailCardOf } from "@t3tools/contracts";
import type { ReactNode } from "react";

import ChatMarkdown, { type ChatMarkdownContextReference } from "../ChatMarkdown";
import { MailCardLink } from "./cards/MailCardPreview";
import { useOptionalMailCards } from "./cards/MailCardsContext";
import { MailFileLink, MailFiles, MailInlinePicture } from "./MailPictures";

export function MailText({
  environmentId,
  message,
  text,
}: {
  environmentId: EnvironmentId;
  message: AgentMailMessage;
  text?: string;
}) {
  const cardsContext = useOptionalMailCards();
  const { files } = message;
  const shownBody = text ?? message.body;
  const linked = linkMailFiles(shownBody, files);
  const showFile = ({ kind, contextId, label, leading }: ChatMarkdownContextReference) => {
    const file = linkedMailFile(files, { kind, contextId });
    if (file === undefined) return label;
    return leading === undefined && mailFileShows(file) !== "download" ? (
      <MailInlinePicture message={message} file={file} />
    ) : (
      <MailFileLink message={message} file={file} label={label} />
    );
  };
  const showCard = ({ id, children }: { readonly id: string; readonly children: ReactNode }) => {
    if (cardsContext === null) return null;
    const card = mailCardOf(message.cards, id);
    if (card === undefined) return null;
    return (
      <MailCardLink message={message} cardId={id} card={card}>
        {children}
      </MailCardLink>
    );
  };
  return (
    <>
      <ChatMarkdown
        text={linked.text}
        cwd={undefined}
        environmentId={environmentId}
        renderContextReference={showFile}
        renderCardLink={showCard}
      />
      <MailFiles message={message} named={linked.named} body={shownBody} />
    </>
  );
}
