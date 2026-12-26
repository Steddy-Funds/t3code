import {
  linkedMailFile,
  linkMailFiles,
  mailCardNamedFiles,
  mailFileShows,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { mailCardOf } from "@t3tools/contracts";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import {
  SelectableMarkdownText,
  type MarkdownImageRenderer,
} from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { ThreadMarkdownImageView } from "../threads/ThreadMarkdownImage";
import { useOptionalMailCards } from "./cards/MailCardsContext";
import { isMailCardHref, parseMailCardHref, stripUnknownCardLinks } from "./cards/mailCardsLogic";
import { MailDownloadRow, MailFiles, MailInlinePicture } from "./MailPictures";
import { useMailPins } from "./MailPins";

export function MailText(props: { readonly message: AgentMailMessage; readonly text?: string }) {
  const gt = useGT();
  const { mailRef, open } = useMailPins();
  const cards = useOptionalMailCards();
  const styles = useMarkdownPreviewStyles();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const { message } = props;
  const { files } = message;
  const shownBody = props.text ?? message.body;
  const linked = linkMailFiles(
    stripUnknownCardLinks(shownBody, cards === null ? undefined : message.cards),
    files,
  );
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
    return parsed === null ? undefined : linkedMailFile(files, parsed);
  };

  const openFileLink = (href: string) => {
    const cardId = parseMailCardHref(href);
    if (cardId !== null && cards !== null && mailCardOf(message.cards, cardId) !== undefined) {
      cards.openPreview(message.seq, cardId);
      return;
    }
    if (isMailCardHref(href)) return;
    const file = fileForHref(href);
    if (file === undefined) {
      void tryOpenWebLink(href, "markdown-link");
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
    const file = fileForHref(image.href);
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
      <SelectableMarkdownText
        markdown={linked.text}
        textStyle={styles.nativeTextStyle}
        writingDirection={markdownProseDirection(linked.text)}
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
          const file = fileForHref(href);
          if (file === undefined) return undefined;
          return {
            title: file.caption ?? file.name,
            actions: [{ id: "open-mail-file", title: gt`Open`, disabled: file.state !== "here" }],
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
      <MailFiles message={message} named={linked.named} inCards={inCards} />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}
