import type { LegendListRef } from "@legendapp/list/react";
import { MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import { stripDocFencesToCleanMarkdown } from "@t3tools/shared/docDiff";
import { serializeRenderedMarkdownBlock } from "@t3tools/shared/markdownClipboard";
import type { ReactNode, RefObject } from "react";

import type { MessageReply } from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { captureAssistantMessageSelector } from "../../lib/assistantTextSelection";
import type { TimelineEntry } from "../../session-logic";
import { MarkdownFindContext } from "./markdownFindContext";
import { MARKDOWN_IMAGE_SELECTOR } from "./messageSwipeReply.logic";
import {
  type DocUnitReplyInput,
  ThreadDocContext,
  type ThreadDocContextValue,
  useStableThreadDocEntries,
} from "./threadDocContext";
import { TIMELINE_MINIMAP_TARGET_OFFSET } from "./MessagesTimeline.logic";
import type { TimelineRow } from "./timelineRowContext";
import { userMessageReplyText, withoutRepliedCitations } from "./TimelineUserMessageRow.logic";

/** What the timeline tells the Markdown inside its rows: whether find runs, and the thread's docs. */
export function TimelineMarkdownContexts(props: {
  readonly findActive: boolean;
  readonly threadDocs: ThreadDocContextValue;
  readonly children: ReactNode;
}) {
  return (
    <MarkdownFindContext value={props.findActive}>
      <ThreadDocContext value={props.threadDocs}>{props.children}</ThreadDocContext>
    </MarkdownFindContext>
  );
}

/** Replies to a message, a section of one or a doc change, and jumps between a doc's versions. */
export function useTimelineReplies({
  rows,
  timelineEntries,
  threadRef,
  onReplyToMessage,
  viewport,
  listRef,
  navigateTimeline,
  prefersReducedMotion,
}: {
  readonly rows: ReadonlyArray<TimelineRow>;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly threadRef: ScopedThreadRef | null;
  /** Absent turns replies off, as in the guest view. */
  readonly onReplyToMessage: ((reply: MessageReply) => boolean) | undefined;
  readonly viewport: HTMLElement | null;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly navigateTimeline: () => void;
  readonly prefersReducedMotion: boolean;
}) {
  const threadDocEntries = useStableThreadDocEntries(timelineEntries);
  // A section narrows the reply to one Markdown block; without one it covers the whole message.
  const replyToMessage = useStableCallback(
    (messageId: MessageId, section: HTMLElement | null = null) => {
      if (!onReplyToMessage || !threadRef) return;
      const row = rows.find(
        (candidate) => candidate.kind === "message" && candidate.message.id === messageId,
      );
      if (row?.kind !== "message") return;
      const sectionMarkdown = section ? serializeRenderedMarkdownBlock(section) : null;
      if (row.message.role === "user") {
        onReplyToMessage({
          kind: "quote",
          text: sectionMarkdown
            ? withoutRepliedCitations(sectionMarkdown)
            : userMessageReplyText(row.message),
        });
        return;
      }
      const source = viewport?.querySelector<HTMLElement>(
        `[data-assistant-citation-source="${CSS.escape(messageId)}"]`,
      );
      // A citation anchors on text, which an image has none of; its Markdown keeps the path.
      const image = section?.matches(MARKDOWN_IMAGE_SELECTOR) ?? false;
      const selector =
        source && !image
          ? captureAssistantMessageSelector(
              source,
              section && source.contains(section) ? section : source,
            )
          : null;
      // A virtualized-away message, or one with no readable text such as a diagram or removed diff stub, is quoted.
      const docDiffReplyText = section?.dataset.docDiffReplyText;
      onReplyToMessage(
        selector
          ? {
              kind: "citation",
              citation: { version: 1, ...threadRef, messageId, ...selector },
            }
          : {
              kind: "quote",
              text:
                docDiffReplyText ||
                sectionMarkdown ||
                stripDocFencesToCleanMarkdown(row.message.text),
            },
      );
    },
  );
  const jumpToDoc = useStableCallback((sourceMessageId: string, sourceDocKey: string) => {
    const targetIndex = rows.findIndex(
      (candidate) =>
        (candidate.kind === "message" && candidate.message.id === sourceMessageId) ||
        (candidate.kind === "sent-message" && candidate.id === sourceMessageId),
    );
    const flashDoc = (attemptsLeft: number) => {
      const target = viewport?.querySelector<HTMLElement>(
        `[data-doc-key="${CSS.escape(sourceDocKey)}"]`,
      );
      if (target) {
        target.scrollIntoView({
          block: "center",
          behavior: prefersReducedMotion ? "auto" : "smooth",
        });
        target.removeAttribute("data-doc-flash");
        void target.offsetWidth;
        target.setAttribute("data-doc-flash", "true");
        window.setTimeout(() => {
          target.removeAttribute("data-doc-flash");
        }, 1450);
        return;
      }
      if (attemptsLeft > 0) {
        requestAnimationFrame(() => flashDoc(attemptsLeft - 1));
      }
    };
    if (targetIndex >= 0) {
      navigateTimeline();
      void listRef.current?.scrollToIndex({
        index: targetIndex,
        animated: !prefersReducedMotion,
        viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
      });
    }
    flashDoc(12);
  });
  const replyToDocUnit = useStableCallback((input: DocUnitReplyInput) => {
    if (!onReplyToMessage || !threadRef) return;
    if (input.messageId && input.unitElement && input.newText.trim()) {
      const source = viewport?.querySelector<HTMLElement>(
        `[data-assistant-citation-source="${CSS.escape(input.messageId)}"]`,
      );
      const selector =
        source && source.contains(input.unitElement)
          ? captureAssistantMessageSelector(source, input.unitElement)
          : null;
      if (selector) {
        onReplyToMessage({
          kind: "citation",
          citation: {
            version: 1,
            ...threadRef,
            messageId: MessageId.make(input.messageId),
            ...selector,
          },
        });
        return;
      }
    }
    const text = input.newText.trim() || input.oldText.trim();
    if (text) {
      onReplyToMessage({ kind: "quote", text });
    }
  });
  const canReply = onReplyToMessage !== undefined && threadRef !== null;
  const threadDocs: ThreadDocContextValue = {
    entries: threadDocEntries,
    onJumpToDoc: jumpToDoc,
    onReplyToDocUnit: canReply ? replyToDocUnit : undefined,
  };
  return { replyToMessage: canReply ? replyToMessage : undefined, threadDocs };
}
