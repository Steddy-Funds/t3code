import { withoutPanelFile } from "@t3tools/client-runtime/state/composer-panel";
import { mailDocumentsOf, withoutDocumentFiles } from "@t3tools/client-runtime/state/mailDocuments";
import {
  linkedMailFile,
  linkedMailFileHash,
  linkMailFiles,
  mailCardNamedFiles,
  mailFileShows,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { mailCardOf } from "@t3tools/contracts";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import type { MarkdownImageRenderer } from "../../native/SelectableMarkdownText";
import { ThreadMarkdownImageView } from "../threads/ThreadMarkdownImage";
import { useOptionalMailCards } from "./cards/MailCardsContext";
import { isMailCardHref, parseMailCardHref, stripUnknownCardLinks } from "./cards/mailCardsLogic";
import { MailDocuments } from "./documents/MailDocuments";
import { rewriteDocumentLinkLabels } from "./mailCommentBlocks";
import { MailDownloadRow, MailFiles, MailInlinePicture } from "./MailPictures";
import { useMailPins } from "./MailPins";
import { MailCommentableMarkdown, useOptionalMailTextComments } from "./MailTextComments";

export function MailText(props: { readonly message: AgentMailMessage; readonly text?: string }) {
  const gt = useGT();
  const { mailRef, open } = useMailPins();
  const cards = useOptionalMailCards();
  const textComments = useOptionalMailTextComments();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const message = withoutPanelFile(props.message);
  const { files } = message;
  const documents = mailDocumentsOf(message);
  const shownBody = props.text ?? message.body;
  const linked = linkMailFiles(
    stripUnknownCardLinks(shownBody, cards === null ? undefined : message.cards),
    files,
  );
  const markdown = rewriteDocumentLinkLabels(linked.text, message);
  const inCards =
    cards === null
      ? undefined
      : mailCardNamedFiles({
          body: shownBody,
          cards: message.cards,
          questions: message.questions,
        });

  const fileForHref = (href: string) => {
    const parsed = parseComposerContextHref(href);
    return parsed === null
      ? { parsed: null, file: undefined }
      : { parsed, file: linkedMailFile(files, parsed) };
  };

  const openFileLink = (href: string) => {
    const cardId = parseMailCardHref(href);
    if (cardId !== null && cards !== null && mailCardOf(message.cards, cardId) !== undefined) {
      cards.openPreview(message.seq, cardId);
      return;
    }
    if (isMailCardHref(href)) return;
    const { parsed, file } = fileForHref(href);
    if (file === undefined) {
      void tryOpenWebLink(href, "markdown-link");
      return;
    }
    const targetDocument = documents.find((entry) => entry.file === file.name);
    if (targetDocument !== undefined) {
      if (textComments !== null) {
        const hash = parsed ? linkedMailFileHash(linked.hashes, parsed) : null;
        textComments.selectDocument(message.seq, targetDocument.file, { scroll: true, hash });
      }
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
          const cardId = parseMailCardHref(href);
          if (cardId !== null && cards !== null) {
            const card = mailCardOf(message.cards, cardId);
            if (card !== undefined) {
              return {
                title: card.title,
                actions: [
                  { id: "open-mail-card-preview", title: gt`Preview` },
                  { id: "open-mail-card-full", title: gt`Open` },
                ],
              };
            }
          }
          const { file } = fileForHref(href);
          if (file === undefined) return undefined;
          const targetDocument = documents.find((entry) => entry.file === file.name);
          return {
            title: targetDocument?.title ?? file.caption ?? file.name,
            actions: [
              {
                id: "open-mail-file",
                title: gt`Open`,
                disabled:
                  targetDocument !== undefined ? textComments === null : file.state !== "here",
              },
            ],
          };
        }}
        onFileContextMenuAction={(href, actionId) => {
          const cardId = parseMailCardHref(href);
          if (
            cardId !== null &&
            cards !== null &&
            mailCardOf(message.cards, cardId) !== undefined
          ) {
            if (actionId === "open-mail-card-preview") cards.openPreview(message.seq, cardId);
            else if (actionId === "open-mail-card-full") cards.openFull(message.seq, cardId);
            return;
          }
          if (actionId === "open-mail-file") openFileLink(href);
        }}
      />
      <MailFiles message={withoutDocumentFiles(message)} named={linked.named} inCards={inCards} />
      {documents.length > 0 && textComments !== null ? <MailDocuments message={message} /> : null}
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}
