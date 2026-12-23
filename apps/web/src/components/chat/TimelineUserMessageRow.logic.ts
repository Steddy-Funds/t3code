import { type ChatFileAttachment, type ChatImageAttachment, type ChatMessage } from "../../types";
import type { ComposerContextRecord, KnownComposerContextRecord } from "@t3tools/contracts";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { asKnownContextRecord, resolveUserMessageContext } from "~/lib/composerContextRecords";

/** The user's own words, without the citations they replied to unless nothing else is left. */
export function withoutRepliedCitations(text: string): string {
  let own = "";
  let cursor = 0;
  for (const match of collectAssistantCitations(text)) {
    own += text.slice(cursor, match.start);
    cursor = match.end;
  }
  own = (own + text.slice(cursor)).trim();
  return own || assistantCitationsToPlainText(text).trim();
}

export function userMessageFileLabel(
  file: Pick<ChatFileAttachment, "name" | "source">,
  resolve: MessageResolver = mSource,
) {
  return file.source?._tag === "pasted-text" ? resolve(msg("Pasted text")) : file.name;
}

/** The words a reply quotes: as the row shows them, without the citations they replied to. */
export function userMessageReplyText(message: ChatMessage): string {
  const presentation = resolveUserMessagePresentation(message);
  const context = resolveUserMessageContext({ ...message, text: presentation.text });
  return withoutRepliedCitations(
    replaceComposerContextReferences(context.text, (reference) => reference.label),
  );
}

const LONE_IMAGE_MAX_HEIGHT_PX = 192;
/** Keeps a sliver of an image tappable; past it the whole image still shows, letterboxed. */
export const LONE_IMAGE_MIN_SIDE_PX = 24;

/** A lone image's frame in a wide column: its own shape, at most 192px tall and never upscaled. */
export function loneImageFrameSize(natural: { width: number; height: number }) {
  const height = Math.min(natural.height, LONE_IMAGE_MAX_HEIGHT_PX);
  const width = Math.max(
    (height * natural.width) / natural.height,
    Math.min(LONE_IMAGE_MIN_SIDE_PX, natural.width),
  );
  return { width, height };
}

/** An annotation owns only the screenshot its record names; messages from before structured context matched by file name. */
export function resolvePreviewAnnotationImage(input: {
  record: Extract<KnownComposerContextRecord, { kind: "preview-annotation" }>;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
  userImages: ReadonlyArray<ChatImageAttachment>;
  legacy: boolean;
}): ChatImageAttachment | null {
  if (input.record.screenshotContextId) {
    const screenshotRecord = asKnownContextRecord(
      input.recordsById.get(input.record.screenshotContextId),
    );
    return screenshotRecord?.kind === "image"
      ? (input.userImages.find((image) => image.id === screenshotRecord.attachmentId) ?? null)
      : null;
  }
  if (!input.legacy) return null;
  return (
    input.userImages.find(
      (image) => image.name === `preview-annotation-${input.record.annotationId}.png`,
    ) ?? null
  );
}
