import {
  adjacentMailDocuments,
  type MailDocumentCommentCount,
  mailDocumentCommentCounts,
  mailDocumentsOf,
  resolveActiveDocumentIndex,
} from "@t3tools/client-runtime/state/mailDocuments";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { textDirection } from "@t3tools/shared/textDirection";
import { part, plural, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View, type ViewInstance } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { useMailPins } from "../MailPins";
import { useMailTextComments } from "../MailTextComments";
import { MailDocumentBody } from "./MailDocumentBody";

export function MailDocuments(props: { readonly message: AgentMailMessage }) {
  const { message } = props;
  const documents = mailDocumentsOf(message);
  const { mailRef, machine } = useMailPins();
  const {
    messages,
    comments,
    selectedDocuments,
    documentScrollRequest,
    selectDocument,
    scrollToElement,
  } = useMailTextComments();
  const selectedFile = selectedDocuments.get(message.seq) ?? null;
  const [menuOpen, setMenuOpen] = useState(false);
  const tocRef = useRef<ViewInstance>(null);
  const handledScrollNonceRef = useRef(0);
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the document Contents bar into view on imperative link or pager requests
  useEffect(() => {
    if (
      documentScrollRequest === null ||
      documentScrollRequest.seq !== message.seq ||
      documentScrollRequest.hash !== null ||
      documentScrollRequest.nonce === handledScrollNonceRef.current
    ) {
      return;
    }
    handledScrollNonceRef.current = documentScrollRequest.nonce;
    scrollToElement(tocRef.current);
  }, [documentScrollRequest, message.seq, scrollToElement]);

  if (documents.length === 0) return null;

  const activeIndex = resolveActiveDocumentIndex(documents, selectedFile);
  const activeDocument = documents[activeIndex];
  if (activeDocument === undefined) return null;

  const commentCounts = mailDocumentCommentCounts(messages, comments, message.seq);
  const { previous, next } = adjacentMailDocuments(documents, activeIndex);
  const activeTitleDir = textDirection(activeDocument.title);

  const openDocument = (file: string, scrollToTop: boolean, hash?: string | null) => {
    selectDocument(
      message.seq,
      file,
      scrollToTop || hash ? { scroll: scrollToTop, hash } : undefined,
    );
    setMenuOpen(false);
  };

  return (
    <View className="mt-4 gap-3.5">
      <View ref={tocRef} collapsable={false} accessibilityLabel={gt`Contents`}>
        {documents.length === 1 ? (
          <View className="flex-row items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5">
            <View accessible={false} importantForAccessibility="no-hide-descendants">
              <SymbolView
                name="list.bullet.indent"
                size={14}
                tintColorClassName="accent-icon-muted"
              />
            </View>
            <Text
              textRole="footnote"
              numberOfLines={1}
              className="min-w-0 flex-1 font-t3-semibold text-foreground"
              style={activeTitleDir ? { writingDirection: activeTitleDir } : undefined}
            >
              {`1. ${activeDocument.title}`}
            </Text>
            <DocumentCommentBadge counts={commentCounts.get(activeDocument.file)} />
          </View>
        ) : (
          <View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${activeIndex + 1}. ${activeDocument.title}, ${activeIndex + 1} / ${documents.length}`}
              accessibilityState={{ expanded: menuOpen }}
              onPress={() => setMenuOpen((open) => !open)}
              className="min-h-[42px] flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 active:bg-subtle/60"
            >
              <View className="min-w-0 flex-1 flex-row items-center gap-2">
                <View accessible={false} importantForAccessibility="no-hide-descendants">
                  <SymbolView
                    name="list.bullet.indent"
                    size={14}
                    tintColorClassName="accent-icon-muted"
                  />
                </View>
                <Text
                  textRole="footnote"
                  numberOfLines={1}
                  className="min-w-0 flex-1 font-t3-semibold text-foreground"
                  style={activeTitleDir ? { writingDirection: activeTitleDir } : undefined}
                >
                  {`${activeIndex + 1}. ${activeDocument.title}`}
                </Text>
              </View>
              <View className="shrink-0 flex-row items-center gap-1.5">
                <Text
                  textRole="caption"
                  numberOfLines={1}
                  className="tabular-nums text-foreground-muted"
                >
                  {`${activeIndex + 1} / ${documents.length}`}
                </Text>
                <View accessible={false} importantForAccessibility="no-hide-descendants">
                  <SymbolView
                    name={menuOpen ? "chevron.up" : "chevron.down"}
                    size={12}
                    tintColorClassName="accent-icon-muted"
                  />
                </View>
              </View>
            </Pressable>

            {menuOpen ? (
              <View className="mt-1.5 gap-0.5 rounded-xl border border-border bg-card p-1.5">
                {documents.map((document, index) => (
                  <ContentsItem
                    key={document.file}
                    index={index}
                    title={document.title}
                    active={index === activeIndex}
                    counts={commentCounts.get(document.file)}
                    onSelect={() => openDocument(document.file, false)}
                  />
                ))}
              </View>
            ) : null}
          </View>
        )}
      </View>

      <MailDocumentBody
        environmentId={mailRef.environmentId}
        mailId={mailRef.mailId}
        machine={machine}
        message={message}
        fileName={activeDocument.file}
        onOpenDocument={(file, hash) => openDocument(file, true, hash)}
        onScrollToToc={() => scrollToElement(tocRef.current)}
      />

      {documents.length > 1 ? (
        <View
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
          className="mt-2 flex-row items-center justify-between gap-2 border-border pt-3"
        >
          {previous !== null ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${previous.index + 1}. ${previous.document.title}`}
              onPress={() => openDocument(previous.document.file, true)}
              className="min-h-[38px] max-w-[48%] flex-row items-center gap-1.5 rounded-lg px-2 py-1.5 active:bg-subtle/70"
            >
              <View accessible={false} importantForAccessibility="no-hide-descendants">
                <SymbolView name="chevron.left" size={13} tintColorClassName="accent-icon-muted" />
              </View>
              <Text
                textRole="footnote"
                numberOfLines={1}
                className="min-w-0 shrink font-t3-medium text-foreground-secondary"
              >
                {`${previous.index + 1}. ${previous.document.title}`}
              </Text>
            </Pressable>
          ) : (
            <View />
          )}
          {next !== null ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${next.index + 1}. ${next.document.title}`}
              onPress={() => openDocument(next.document.file, true)}
              className="ml-auto min-h-[38px] max-w-[48%] flex-row items-center gap-1.5 rounded-lg px-2 py-1.5 active:bg-subtle/70"
            >
              <Text
                textRole="footnote"
                numberOfLines={1}
                className="min-w-0 shrink font-t3-medium text-foreground-secondary"
              >
                {`${next.index + 1}. ${next.document.title}`}
              </Text>
              <View accessible={false} importantForAccessibility="no-hide-descendants">
                <SymbolView name="chevron.right" size={13} tintColorClassName="accent-icon-muted" />
              </View>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ContentsItem(props: {
  readonly index: number;
  readonly title: string;
  readonly active: boolean;
  readonly counts: MailDocumentCommentCount | undefined;
  readonly onSelect: () => void;
}) {
  const { index, title, active, counts, onSelect } = props;
  const titleDir = textDirection(title);
  const gt = useGT();
  const total = counts ? counts.waiting + counts.sent : 0;
  const label =
    total > 0
      ? `${index + 1}. ${title}, ${gt`${plural(
          { count: total },
          {
            one: part`${{ count: total }} comment`,
            other: part`${{ count: total }} comments`,
          },
        )}`}`
      : `${index + 1}. ${title}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      onPress={onSelect}
      className={cn(
        "min-h-[38px] flex-row items-center gap-2 rounded-lg border px-2.5 py-1.5",
        active ? "border-primary/35 bg-primary/14" : "border-transparent active:bg-subtle/70",
      )}
    >
      <Text
        textRole="caption"
        numberOfLines={1}
        className={cn(
          "min-w-[18px] shrink-0 font-t3-medium tabular-nums",
          active ? "text-primary-text" : "text-foreground-muted",
        )}
      >
        {index + 1}
      </Text>
      <Text
        textRole="footnote"
        numberOfLines={1}
        className={cn(
          "min-w-0 flex-1",
          active ? "font-t3-semibold text-foreground" : "text-foreground-secondary",
        )}
        style={titleDir ? { writingDirection: titleDir } : undefined}
      >
        {title}
      </Text>
      <DocumentCommentBadge counts={counts} />
    </Pressable>
  );
}

function DocumentCommentBadge(props: { readonly counts: MailDocumentCommentCount | undefined }) {
  const gt = useGT();
  const { counts } = props;
  if (counts === undefined) return null;
  const total = counts.waiting + counts.sent;
  if (total === 0) return null;
  const label = gt`${plural(
    { count: total },
    { one: part`${{ count: total }} comment`, other: part`${{ count: total }} comments` },
  )}`;
  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={label}
      className={cn(
        "h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5",
        counts.waiting > 0 ? "bg-primary" : "bg-subtle",
      )}
    >
      <Text
        textRole="caption"
        numberOfLines={1}
        className={cn(
          "font-t3-semibold tabular-nums",
          counts.waiting > 0 ? "text-primary-foreground" : "text-foreground-muted",
        )}
      >
        {total}
      </Text>
    </View>
  );
}
