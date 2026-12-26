import { mailDocumentsOf, withoutDocumentFiles } from "@t3tools/client-runtime/state/mailDocuments";
import {
  linkedMailFile,
  linkedMailFileHash,
  linkMailFiles,
  mailFileShows,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import type { MarkdownImageRenderer } from "../../native/SelectableMarkdownText";
import { ThreadMarkdownImageView } from "../threads/ThreadMarkdownImage";
import { MailDocuments } from "./documents/MailDocuments";
import { rewriteDocumentLinkLabels } from "./mailCommentBlocks";
import { MailDownloadRow, MailFiles, MailInlinePicture } from "./MailPictures";
import { useMailPins } from "./MailPins";
import { MailCommentableMarkdown, useMailTextComments } from "./MailTextComments";

const HELD_CARD_LINK =
  /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)|!?\[([^[\]\n]+)\]\(\s*card:[^\s)]+\s*\)/g;

function stripHeldCardLinks(text: string): string {
  return text.replace(HELD_CARD_LINK, (whole, code: string | undefined, label?: string) =>
    code !== undefined ? whole : (label ?? ""),
  );
}

export function MailText(props: { readonly message: AgentMailMessage; readonly text?: string }) {
  const gt = useGT();
  const { mailRef, open } = useMailPins();
  const { selectDocument } = useMailTextComments();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const { message } = props;
  const { files } = message;
  const documents = mailDocumentsOf(message);
  const linked = linkMailFiles(stripHeldCardLinks(props.text ?? message.body), files);
  const markdown = rewriteDocumentLinkLabels(linked.text, message);

  const fileForHref = (href: string) => {
    const parsed = parseComposerContextHref(href);
    return parsed === null
      ? { parsed: null, file: undefined }
      : { parsed, file: linkedMailFile(files, parsed) };
  };

  const openFileLink = (href: string) => {
    const { parsed, file } = fileForHref(href);
    if (file === undefined) {
      void tryOpenWebLink(href, "markdown-link");
      return;
    }
    const targetDocument = documents.find((entry) => entry.file === file.name);
    if (targetDocument !== undefined) {
      const hash = parsed ? linkedMailFileHash(linked.hashes, parsed) : null;
      selectDocument(message.seq, targetDocument.file, { scroll: true, hash });
      return;
    }
    if (file.state !== "here") return;
    if (mailFileShows(file) !== "download") {
      open(message.seq, file.name);
      return;
    }
    setPreview({
      kind: file.mimeType === "application/pdf" ? "pdf" : "document",
      name: file.name,
      mimeType: file.mimeType,
      environmentId: mailRef.environmentId,
      resource: {
        _tag: "mail-file",
        mailId: mailRef.mailId,
        sha256: file.sha256,
        disposition: "attachment",
      },
    });
  };

  const renderImage: MarkdownImageRenderer = (image) => {
    const { file } = fileForHref(image.href);
    if (file !== undefined) {
      return mailFileShows(file) !== "download" ? (
        <MailInlinePicture message={message} file={file} />
      ) : (
        <MailDownloadRow file={file} onPreview={setPreview} />
      );
    }
    return (
      <ThreadMarkdownImageView
        uri={image.href}
        sourceKey={image.href}
        unavailable={false}
        alt={image.alt}
        onPressPreview={setPreview}
      />
    );
  };

  return (
    <View>
      <MailCommentableMarkdown
        seq={message.seq}
        file={null}
        message={message}
        hasDocumentOpener
        markdown={markdown}
        onLinkPress={openFileLink}
        renderImage={renderImage}
        fileContextMenu={(href) => {
          const { file } = fileForHref(href);
          if (file === undefined) return undefined;
          const targetDocument = documents.find((entry) => entry.file === file.name);
          return {
            title: targetDocument?.title ?? file.caption ?? file.name,
            actions: [
              {
                id: "open-mail-file",
                title: gt`Open`,
                disabled: targetDocument === undefined && file.state !== "here",
              },
            ],
          };
        }}
        onFileContextMenuAction={(href, actionId) => {
          if (actionId === "open-mail-file") openFileLink(href);
        }}
      />
      <MailFiles message={withoutDocumentFiles(message)} named={linked.named} />
      <MailDocuments message={message} />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}
