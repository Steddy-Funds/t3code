import {
  linkedMailFile,
  linkMailFiles,
  mailFileShows,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type { EnvironmentId } from "@t3tools/contracts";

import ChatMarkdown, { type ChatMarkdownContextReference } from "../ChatMarkdown";
import { MailFileLink, MailFiles, MailInlinePicture } from "./MailPictures";
import { MailCommentableText } from "./MailTextComments";

export function MailText({
  environmentId,
  message,
  text,
}: {
  environmentId: EnvironmentId;
  message: AgentMailMessage;
  text?: string;
}) {
  const { files } = message;
  const linked = linkMailFiles(text ?? message.body, files);
  const showFile = ({ kind, contextId, label, leading }: ChatMarkdownContextReference) => {
    const file = linkedMailFile(files, { kind, contextId });
    if (file === undefined) return label;
    return leading === undefined && mailFileShows(file) !== "download" ? (
      <MailInlinePicture message={message} file={file} />
    ) : (
      <MailFileLink message={message} file={file} label={label} />
    );
  };
  return (
    <>
      <MailCommentableText seq={message.seq} file={null}>
        <ChatMarkdown
          text={linked.text}
          cwd={undefined}
          environmentId={environmentId}
          renderContextReference={showFile}
        />
      </MailCommentableText>
      <MailFiles message={message} named={linked.named} />
    </>
  );
}
