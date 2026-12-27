import { withoutPanelFile } from "@t3tools/client-runtime/state/composer-panel";
import { withoutDocumentFiles } from "@t3tools/client-runtime/state/mailDocuments";
import { linkMailFiles } from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { type EnvironmentId, mailCardOf } from "@t3tools/contracts";
import type { ReactNode } from "react";

import ChatMarkdown from "../ChatMarkdown";
import { MailCardLink } from "./cards/MailCardPreview";
import { useOptionalMailCards } from "./cards/MailCardsContext";
import { MailDocuments, mailFileRenderer } from "./documents/MailDocuments";
import { MailFiles } from "./MailPictures";
import { useMailPins } from "./MailPins";
import { MailCommentableText, useMailTextComments } from "./MailTextComments";

export function MailText({
  environmentId,
  message: original,
  text,
}: {
  environmentId: EnvironmentId;
  message: AgentMailMessage;
  text?: string;
}) {
  const message = withoutPanelFile(original);
  const { mailRef, machine } = useMailPins();
  const { selectDocument } = useMailTextComments();
  const cardsContext = useOptionalMailCards();
  const shownBody = text ?? message.body;
  const linked = linkMailFiles(shownBody, message.files);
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
      <MailCommentableText seq={message.seq} file={null}>
        <ChatMarkdown
          text={linked.text}
          cwd={undefined}
          environmentId={environmentId}
          renderContextReference={mailFileRenderer(
            message,
            (file, hash) => selectDocument(message.seq, file, { scroll: true, hash }),
            linked.hashes,
          )}
          renderCardLink={showCard}
        />
      </MailCommentableText>
      <MailFiles message={withoutDocumentFiles(message)} named={linked.named} body={shownBody} />
      <MailDocuments {...mailRef} machine={machine} message={message} />
    </>
  );
}
