import type {
  AnnotationSide,
  CodeViewDiffItem,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { CodeViewHandle, CodeViewProps } from "@pierre/diffs/react";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import {
  type ReviewItem,
  reviewItemSectionId,
  type ReviewThreadEntry,
} from "@t3tools/shared/reviewNote";
import { useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode, type Ref } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { fnv1a32, resolveFileDiffPath, resolveFileDiffPreviousPath } from "~/lib/diffRendering";
import {
  buildDiffReviewComment,
  diffSelectionBottom,
  relocateDiffReviewComment,
  resolveDiffReviewPosition,
  type ReviewCommentContext,
  restoreDiffReviewCommentRange,
} from "~/reviewCommentContext";

import { buildReviewItemReply } from "~/reviewNotes";

import { ReviewCommentBox } from "./ReviewCommentBox";
import { ReviewNoteAnnotation } from "./ReviewNoteAnnotation";
import { isAttachedReviewNote, type PlacedReviewNote } from "./reviewNoteAnchoring";
import { StyledDiffCodeView, type StyledDiffCodeViewOptions } from "./StyledDiffCodeView";
import type { DiffCodeViewTokenActivate } from "./useCodeViewTokenNavigation";
import {
  keepDraftWords,
  type SendReviewComments,
  useReviewCommentDrafts,
  withQuotedSelection,
} from "./useReviewCommentDrafts";

interface DiffCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment" | "note";
  rangeLabel: string;
  /** Empty for a draft: typing in the box must not re-version its file. */
  text: string;
}

/** The agent's review notes and the user's sent comments on the shown diff. */
export interface DiffReviewNotes {
  /** Only the items with lines in the diff are shown; the rest belong to the panel's list. */
  readonly placed: ReadonlyArray<PlacedReviewNote>;
  readonly answeredIds: ReadonlySet<string>;
  /** By item id: what was said under it. */
  readonly conversations: ReadonlyMap<string, ReadonlyArray<ReviewThreadEntry>>;
  readonly onDismiss: (noteId: string) => void;
}

const NO_CONVERSATION: ReadonlyArray<ReviewThreadEntry> = [];

const NO_REVIEW_NOTES: ReadonlyArray<PlacedReviewNote> = [];

interface DiffCommentAnnotationGroup {
  entries: DiffCommentAnnotationEntry[];
  imagePath?: string;
}

type DiffCommentLineAnnotation = DiffLineAnnotation<DiffCommentAnnotationGroup>;
export type AnnotatableCodeViewHandle = CodeViewHandle<DiffCommentAnnotationGroup, undefined>;

const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];
const EMPTY_ANNOTATIONS: DiffCommentLineAnnotation[] = [];

/** Lines of one file of the view. The paths keep a draft through a lazily loaded patch. */
interface DiffCommentRange {
  readonly fileVersion: number;
  readonly fileKey: string;
  readonly filePath: string;
  readonly previousFilePath: string;
  readonly lines: SelectedLineRange;
}

/** Whether `node` is under `root`, looking through the shadow roots the viewer renders into. */
function composedContains(root: Node, node: Node | null): boolean {
  for (let current = node; current;) {
    if (current === root) return true;
    current = current.parentNode ?? (current instanceof ShadowRoot ? current.host : null);
  }
  return false;
}

function pushAnnotationEntry(
  annotations: DiffCommentLineAnnotation[],
  range: SelectedLineRange,
  entry: DiffCommentAnnotationEntry,
): void {
  const side: AnnotationSide =
    (range.endSide ?? range.side) === "deletions" ? "deletions" : "additions";
  const existing = annotations.find(
    (annotation) => annotation.side === side && annotation.lineNumber === range.end,
  );
  if (existing) {
    existing.metadata.entries.push(entry);
    return;
  }
  annotations.push({
    side,
    lineNumber: range.end,
    metadata: { entries: [entry] },
  });
}

interface AnnotatableCodeViewProps {
  environmentId?: EnvironmentId | undefined;
  projectId?: ProjectId | null | undefined;
  codeViewKey: string;
  files: ReadonlyArray<{
    fileDiff: FileDiffMetadata;
    filePath: string;
    fileKey: string;
    fileVersion: number;
    collapsed: boolean;
  }>;
  pendingFiles: ReadonlyArray<FileDiffMetadata>;
  sectionId: string;
  sectionTitle: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  /** Absent where a comment can only join the message. */
  onSendComments?: SendReviewComments | undefined;
  reviewNotes?: DiffReviewNotes | undefined;
  options: StyledDiffCodeViewOptions<DiffCommentAnnotationGroup>;
  viewerRef?: Ref<AnnotatableCodeViewHandle>;
  onScroll?: CodeViewProps<DiffCommentAnnotationGroup, undefined>["onScroll"];
  className?: string;
  renderCodeViewFooter?: () => ReactNode;
  unsafeCSSExtra?: string;
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderFilenameSuffix: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderPrefix: (
    fileDiff: FileDiffMetadata,
    fileKey: string,
    collapsed: boolean,
  ) => ReactNode;
  onFileCollapsedChange: (fileKey: string, collapsed: boolean) => void;
  onTokenActivate?: DiffCodeViewTokenActivate | undefined;
  /** Git sends no patch for an image, so its row can show the file at this path instead. */
  imagePreviewPath?: (fileDiff: FileDiffMetadata) => string | null;
  renderImagePreview?: (path: string) => ReactNode;
}

interface DiffSelectionContext {
  item: CodeViewItem<DiffCommentAnnotationGroup>;
}

export function AnnotatableCodeView({
  environmentId,
  projectId,
  codeViewKey,
  files,
  pendingFiles,
  sectionId,
  sectionTitle,
  composerDraftTarget,
  onSendComments,
  reviewNotes,
  options,
  viewerRef,
  onScroll,
  className,
  renderCodeViewFooter,
  unsafeCSSExtra,
  renderHeaderMetadata,
  renderHeaderFilenameSuffix,
  renderHeaderPrefix,
  onFileCollapsedChange,
  onTokenActivate,
  imagePreviewPath,
  renderImagePreview,
}: AnnotatableCodeViewProps) {
  const messages = useMessages();
  const [selectedLines, setSelectedLines] = useState<{
    id: string;
    range: SelectedLineRange;
  } | null>(null);
  // Pressing the gutter clears the text selection before Pierre reports the click.
  const selectedTextRef = useRef("");

  const filesByKey = new Map(files.map((file) => [file.fileKey, file]));
  const setReviewComments = useComposerDraftStore((store) => store.setReviewComments);
  const reviewComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
  );
  const comments = useReviewCommentDrafts<DiffCommentRange>({
    composerDraftTarget,
    onSend: onSendComments,
    buildComment: ({ id, range, text, selectedText }) => {
      const file = filesByKey.get(range.fileKey);
      if (!file) return null;
      const comment = buildDiffReviewComment({
        id,
        sectionId,
        sectionTitle,
        filePath: file.filePath,
        fileDiff: file.fileDiff,
        range: range.lines,
        text,
      });
      return comment && withQuotedSelection(comment, selectedText);
    },
    ownsComment: (comment) =>
      comment.sectionId === sectionId && (comment.fenceLanguage ?? "diff") === "diff",
  });
  const draft = comments.annotations.find((annotation) => annotation.kind === "draft");
  if (
    draft &&
    !filesByKey.has(draft.range.fileKey) &&
    // Lazy placeholders have provisional change types, so match both paths instead.
    !pendingFiles.some(
      (file) =>
        resolveFileDiffPath(file) === draft.range.filePath &&
        resolveFileDiffPreviousPath(file) === draft.range.previousFilePath,
    )
  ) {
    comments.cancel();
    setSelectedLines(null);
  }

  const draftFile = draft && filesByKey.get(draft.range.fileKey);
  if (draft && draftFile && draft.range.fileVersion !== draftFile.fileVersion) {
    const moved = relocateDiffReviewComment(draftFile.fileDiff, draft.quote);
    if (moved?.selection) {
      comments.moveDraft({
        ...draft.range,
        fileVersion: draftFile.fileVersion,
        lines: moved.selection,
      });
      if (selectedLines?.id === draft.range.fileKey) {
        setSelectedLines({ id: draft.range.fileKey, range: moved.selection });
      }
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queued comments live in the composer draft store; a refreshed diff moves the lines they quote, so their label and excerpt follow
  useEffect(() => {
    if (reviewComments.length === 0) return;
    let hasSectionDiffComment = false;
    for (const comment of reviewComments) {
      if (comment.sectionId === sectionId && (comment.fenceLanguage ?? "diff") === "diff") {
        hasSectionDiffComment = true;
        break;
      }
    }
    if (!hasSectionDiffComment) return;
    const filesByPath = new Map<string, (typeof files)[number]>();
    for (const candidate of files) {
      if (!filesByPath.has(candidate.filePath)) filesByPath.set(candidate.filePath, candidate);
    }
    let moved = false;
    const next = reviewComments.map((comment) => {
      if (comment.sectionId !== sectionId || (comment.fenceLanguage ?? "diff") !== "diff") {
        return comment;
      }
      const file = filesByPath.get(comment.filePath);
      if (!file) return comment;
      const relocated = relocateDiffReviewComment(file.fileDiff, comment);
      if (!relocated || relocated.diff === comment.diff) return comment;
      moved = true;
      return { ...comment, ...relocated };
    });
    if (moved) setReviewComments(composerDraftTarget, next);
  }, [composerDraftTarget, files, reviewComments, sectionId, setReviewComments]);

  const attachedNotes = (reviewNotes?.placed ?? NO_REVIEW_NOTES).filter(isAttachedReviewNote);
  const notesBySection = new Map(
    attachedNotes.map(({ note }) => [reviewItemSectionId(note), note]),
  );
  const noteReplies = useReviewCommentDrafts<ReviewItem>({
    composerDraftTarget,
    onSend: onSendComments,
    buildComment: ({ id, range, text, selectedText }) =>
      withQuotedSelection(buildReviewItemReply({ id, item: range, text }, messages), selectedText),
    ownsComment: (comment) => notesBySection.has(comment.sectionId),
  });
  const repliesTo = (noteId: string) =>
    noteReplies.annotations.filter((annotation) =>
      annotation.kind === "draft"
        ? annotation.range.id === noteId
        : notesBySection.get(annotation.comment.sectionId)?.id === noteId,
    );
  const noteDraft = noteReplies.annotations.find((annotation) => annotation.kind === "draft");
  const draftAnchor = noteDraft
    ? reviewNotes?.placed.find(({ note }) => note.id === noteDraft.range.id)?.anchor.kind
    : undefined;
  // A reloading file holds its notes as pending; the reply waits for it.
  const orphanedReply =
    noteDraft && (draftAnchor === undefined || draftAnchor === "unattached") ? noteDraft : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a reply whose note left its lines (the file changed under it) keeps its words in the composer's draft store
  useEffect(() => {
    if (orphanedReply) keepDraftWords(noteReplies);
  }, [orphanedReply, noteReplies]);
  const keepOpenBoxWords = useEffectEvent(() => {
    if (draft && !draft.sending) keepDraftWords(comments);
    if (noteDraft && !noteDraft.sending) keepDraftWords(noteReplies);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the view goes with a box open (another layout, the panel closed, another turn shown); its words go to the composer's draft store
  useEffect(() => () => keepOpenBoxWords(), []);
  // One box at a time: a comment or a reply stays open until it is sent, saved or cancelled.
  const boxOpen = draft !== undefined || noteDraft !== undefined;

  const selectedFileDiff = selectedLines ? filesByKey.get(selectedLines.id)?.fileDiff : undefined;
  if (selectedLines && selectedFileDiff && !boxOpen && options.diffStyle === "unified") {
    // Pierre pins the + to the lower endpoint. Stacked context rows have no left-side gutter.
    const bottom = diffSelectionBottom(selectedFileDiff, selectedLines.range);
    if (
      bottom.side === "deletions" &&
      resolveDiffReviewPosition(selectedFileDiff, bottom.lineNumber, bottom.side)?.kind !==
        "deleted"
    ) {
      setSelectedLines(null);
    }
  }

  const notesByFileKey = new Map<string, (typeof attachedNotes)[number][]>();
  for (const placed of attachedNotes) {
    const existing = notesByFileKey.get(placed.fileKey);
    if (existing) existing.push(placed);
    else notesByFileKey.set(placed.fileKey, [placed]);
  }
  const commentsByFilePath = new Map<string, ReviewCommentContext[]>();
  for (const annotation of comments.annotations) {
    if (annotation.kind !== "comment" || annotation.comment.text.trim() === "") continue;
    const existing = commentsByFilePath.get(annotation.comment.filePath);
    if (existing) existing.push(annotation.comment);
    else commentsByFilePath.set(annotation.comment.filePath, [annotation.comment]);
  }
  const items: CodeViewDiffItem<DiffCommentAnnotationGroup>[] = files.map(
    ({ fileDiff, filePath, fileKey, fileVersion, collapsed }) => {
      const fileNotes = notesByFileKey.get(fileKey);
      const fileComments = commentsByFilePath.get(filePath);
      const fileDraft = draft?.range.fileKey === fileKey ? draft : undefined;
      const imagePath = imagePreviewPath?.(fileDiff) ?? null;
      let annotations: DiffCommentLineAnnotation[];
      if (!fileNotes && !fileComments && !fileDraft && imagePath === null) {
        annotations = EMPTY_ANNOTATIONS;
      } else {
        annotations = [];
        for (const { note, anchor } of fileNotes ?? []) {
          pushAnnotationEntry(
            annotations,
            {
              start: anchor.startLine,
              side: "additions",
              end: anchor.endLine,
              endSide: "additions",
            },
            {
              id: note.id,
              kind: "note",
              rangeLabel: `${anchor.kind}:${anchor.startLine}:${anchor.endLine}`,
              text: JSON.stringify([
                reviewNotes?.answeredIds.has(note.id) ?? false,
                repliesTo(note.id).map((reply) => reply.id),
                (reviewNotes?.conversations.get(note.id) ?? NO_CONVERSATION).map((said) => said.id),
              ]),
            },
          );
        }
        for (const comment of fileComments ?? []) {
          const range = restoreDiffReviewCommentRange(fileDiff, comment);
          if (!range) continue;
          pushAnnotationEntry(annotations, range, {
            id: comment.id,
            kind: "comment",
            rangeLabel: comment.rangeLabel,
            text: comment.text,
          });
        }
        if (fileDraft) {
          pushAnnotationEntry(annotations, fileDraft.range.lines, {
            id: fileDraft.id,
            kind: "draft",
            rangeLabel: fileDraft.rangeLabel,
            text: "",
          });
        }
        if (imagePath !== null) {
          annotations.push({
            side: "additions",
            lineNumber: 0,
            metadata: { entries: [], imagePath },
          });
        }
      }
      let versionInput = `${fileVersion}:${collapsed ? "1" : "0"}:${imagePath ?? ""}:`;
      if (annotations.length > 0) {
        let firstEntry = true;
        for (const annotation of annotations) {
          for (const entry of annotation.metadata.entries) {
            versionInput += `${firstEntry ? "" : ":"}${entry.id}:${entry.rangeLabel}:${entry.text}`;
            firstEntry = false;
          }
        }
      }
      return {
        id: fileKey,
        type: "diff",
        fileDiff,
        annotations,
        collapsed,
        version: fnv1a32(versionInput),
      };
    },
  );

  const beginComment = (range: SelectedLineRange | null, context: DiffSelectionContext) => {
    if (!range) return;
    const item = context.item;
    if (item.type !== "diff") return;
    const file = filesByKey.get(item.id);
    if (!file) return;
    comments.beginComment(
      {
        fileVersion: file.fileVersion,
        fileKey: item.id,
        filePath: resolveFileDiffPath(item.fileDiff),
        previousFilePath: resolveFileDiffPreviousPath(item.fileDiff),
        lines: range,
      },
      selectedTextRef.current,
    );
  };

  return (
    <div
      className="contents"
      onPointerDownCapture={(event) => {
        const selection = document.getSelection();
        selectedTextRef.current =
          selection && composedContains(event.currentTarget, selection.anchorNode)
            ? selection.toString()
            : "";
      }}
    >
      <StyledDiffCodeView<DiffCommentAnnotationGroup>
        key={codeViewKey}
        {...(viewerRef ? { viewerRef } : {})}
        {...(onScroll ? { onScroll } : {})}
        {...(className ? { className } : {})}
        {...(unsafeCSSExtra ? { unsafeCSSExtra } : {})}
        {...(renderHeaderMetadata
          ? {
              renderHeaderMetadata: (item: CodeViewItem<DiffCommentAnnotationGroup>) =>
                item.type === "diff" ? renderHeaderMetadata(item.fileDiff) : null,
            }
          : {})}
        {...(renderCodeViewFooter ? { renderCodeViewFooter } : {})}
        onTokenActivate={onTokenActivate}
        items={items}
        selectedLines={selectedLines}
        onSelectedLinesChange={setSelectedLines}
        options={{
          ...options,
          enableGutterUtility: !boxOpen,
          enableLineSelection: !boxOpen,
          onGutterUtilityClick: beginComment,
          onItemCollapsedChange: (_item, nextItem) =>
            onFileCollapsedChange(nextItem.id, nextItem.collapsed === true),
        }}
        renderHeaderFilenameSuffix={(item) =>
          item.type === "diff" ? renderHeaderFilenameSuffix(item.fileDiff) : null
        }
        renderHeaderPrefix={(item) =>
          item.type === "diff"
            ? renderHeaderPrefix(item.fileDiff, item.id, item.collapsed === true)
            : null
        }
        renderAnnotation={(...[annotation]) => {
          if (annotation.metadata.imagePath !== undefined)
            return renderImagePreview?.(annotation.metadata.imagePath) ?? null;
          const hasDraft = annotation.metadata.entries.some((entry) => entry.kind === "draft");
          return (
            <div
              className={hasDraft ? "py-1" : "divide-y divide-border/30 border-y border-border/30"}
            >
              {annotation.metadata.entries.map((entry) => {
                if (entry.kind === "note") {
                  const placed = attachedNotes.find(({ note }) => note.id === entry.id);
                  if (!placed || !reviewNotes) return null;
                  const { note } = placed;
                  const replies = repliesTo(note.id);
                  return (
                    <ReviewNoteAnnotation
                      key={entry.id}
                      note={note}
                      conversation={reviewNotes.conversations.get(note.id) ?? NO_CONVERSATION}
                      moved={placed.anchor.kind === "moved"}
                      answered={reviewNotes.answeredIds.has(note.id)}
                      replying={boxOpen}
                      onReply={() => noteReplies.beginComment(note, selectedTextRef.current)}
                      onDismiss={() => reviewNotes.onDismiss(note.id)}
                      replies={
                        replies.length > 0 ? (
                          <div className="divide-y divide-border/30 border-t border-border/30">
                            {replies.map((reply) => (
                              <ReviewCommentBox
                                key={reply.id}
                                environmentId={environmentId}
                                projectId={projectId}
                                ownerKey={JSON.stringify([
                                  environmentId,
                                  composerDraftTarget,
                                  codeViewKey,
                                  note.id,
                                  reply.id,
                                ])}
                                annotation={reply}
                                drafts={noteReplies}
                              />
                            ))}
                          </div>
                        ) : null
                      }
                    />
                  );
                }
                const live = comments.annotations.find((candidate) => candidate.id === entry.id);
                return live ? (
                  <ReviewCommentBox
                    key={entry.id}
                    environmentId={environmentId}
                    projectId={projectId}
                    ownerKey={JSON.stringify([
                      environmentId,
                      composerDraftTarget,
                      codeViewKey,
                      entry.id,
                    ])}
                    annotation={live}
                    drafts={comments}
                    onDismiss={() => setSelectedLines(null)}
                  />
                ) : null;
              })}
            </div>
          );
        }}
      />
    </div>
  );
}
