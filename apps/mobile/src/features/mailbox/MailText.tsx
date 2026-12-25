import {
  linkedMailFile,
  linkMailFiles,
  mailFileShows,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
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
import { MailDownloadRow, MailFiles, MailInlinePicture } from "./MailPictures";
import { useMailPins } from "./MailPins";

const HELD_CARD_LINK =
  /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)|!?\[([^[\]\n]+)\]\(\s*card:[^\s)]+\s*\)/g;

function stripHeldCardLinks(text: string): string {
  return text.replace(HELD_CARD_LINK, (whole, code: string | undefined, label?: string) =>
    code !== undefined ? whole : (label ?? ""),
  );
}

export function MailText(props: {
  readonly message: AgentMailMessage;
  readonly text?: string;
}) {
  const gt = useGT();
  const { mailRef, open } = useMailPins();
  const styles = useMarkdownPreviewStyles();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const { message } = props;
  const { files } = message;
  const linked = linkMailFiles(stripHeldCardLinks(props.text ?? message.body), files);

  const fileForHref = (href: string) => {
    const parsed = parseComposerContextHref(href);
    return parsed === null ? undefined : linkedMailFile(files, parsed);
  };

  const openFileLink = (href: string) => {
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
          const file = fileForHref(href);
          if (file === undefined) return undefined;
          return {
            title: file.caption ?? file.name,
            actions: [{ id: "open-mail-file", title: gt`Open`, disabled: file.state !== "here" }],
          };
        }}
        onFileContextMenuAction={(href, actionId) => {
          if (actionId === "open-mail-file") openFileLink(href);
        }}
      />
      <MailFiles message={message} named={linked.named} />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}
