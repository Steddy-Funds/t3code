import { withoutPanelFile } from "@t3tools/client-runtime/state/composer-panel";
import { linkMailFiles } from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type { EnvironmentId } from "@t3tools/contracts";

import ChatMarkdown from "../ChatMarkdown";
import { MailFiles } from "./MailPictures";
import { useMailPins } from "./MailPins";
import { MailCommentableText, useMailTextComments } from "./MailTextComments";
import { MailDocuments, mailFileRenderer } from "./documents/MailDocuments";
import { withoutDocumentFiles } from "./documents/mailDocuments.logic";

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
  const linked = linkMailFiles(text ?? message.body, message.files);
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
        />
      </MailCommentableText>
      <MailFiles message={withoutDocumentFiles(message)} named={linked.named} />
      <MailDocuments {...mailRef} machine={machine} message={message} />
    </>
  );
}
