import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import {
  blockPlainText,
  computeDocDiffView,
  docEntryKey,
  docRenderItemFingerprint,
  isWorkspaceRelativeDocPath,
  keyedDocItems,
  parseDocFenceMeta,
  renderDocCleanHtml,
  resolveThreadDocBase,
  splitDocFenceBody,
  tokensToText,
  type DocBlock,
  type DocDiffInlineLabelKind,
  type DocDiffListItem,
  type DocDiffMode,
  type DocDiffRenderItem,
  type DocDiffSection,
  type DocDiffTableCell,
  type DocDiffUnit,
  type DocFactToken,
  type DocInlineSegment,
  type DocToken,
} from "@t3tools/shared/docDiff";
import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  FileTextIcon,
  ReplyIcon,
} from "lucide-react";
import {
  Fragment,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { findRevealRef, MarkdownFindContext } from "./markdownFindContext";
import { CurrentMessageIdContext, ThreadDocContext } from "./threadDocContext";

const DOC_DIFF_MODES: ReadonlyArray<DocDiffMode> = ["changes", "redline", "clean"];

async function writeDocClipboard(text: string, html: string): Promise<boolean> {
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof ClipboardItem !== "undefined" &&
      window.isSecureContext
    ) {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          ...(html ? { "text/html": new Blob([html], { type: "text/html" }) } : {}),
        }),
      ]);
      return true;
    }
  } catch {
    // Fall back to plain-text copy helper below.
  }
  return writeTextToClipboard(text);
}

function isElementVisible(element: HTMLElement): boolean {
  return Boolean(
    element.offsetWidth || element.offsetHeight || element.getClientRects().length > 0,
  );
}

function clampPopoverPosition(
  anchor: HTMLElement,
  popover: HTMLElement,
): { left: number; top: number } {
  const rects = anchor.getClientRects();
  const firstRect = rects.length > 0 ? rects[0]! : anchor.getBoundingClientRect();
  const lastRect = rects.length > 0 ? rects[rects.length - 1]! : firstRect;
  const width = popover.offsetWidth;
  const height = popover.offsetHeight;
  const margin = 8;
  const maxLeft = Math.max(margin, window.innerWidth - width - margin);
  const left = Math.min(Math.max(firstRect.left - 10, margin), maxLeft);
  let top = lastRect.bottom + 6;
  if (top + height > window.innerHeight - 72) {
    top = firstRect.top - height - 6;
  }
  return {
    left: Math.max(left, margin),
    top: Math.max(top, margin),
  };
}

function wrapTokenMarks(content: ReactNode, marks: DocToken["marks"], key: string): ReactNode {
  let node = content;
  if (marks.code) node = <code>{node}</code>;
  if (marks.strike) node = <s>{node}</s>;
  if (marks.italic) node = <em>{node}</em>;
  if (marks.bold) node = <strong>{node}</strong>;
  if (marks.href) {
    node = (
      <a href={marks.href} target="_blank" rel="noopener noreferrer">
        {node}
      </a>
    );
  }
  return <Fragment key={key}>{node}</Fragment>;
}

function renderDocTokens(tokens: ReadonlyArray<DocToken>, skipLead = false): ReactNode {
  const nodes: ReactNode[] = [];
  let i = 0;
  while (i < tokens.length) {
    const startIndex = i;
    const first = tokens[i]!;
    const markKey = first.markKey;
    const marks = first.marks;
    const lead = startIndex === 0 && skipLead ? "" : first.lead;
    let text = "";
    while (i < tokens.length && tokens[i]!.markKey === markKey) {
      text += (i === startIndex ? "" : tokens[i]!.lead) + tokens[i]!.text;
      i += 1;
    }
    if (lead) {
      nodes.push(<Fragment key={`lead-${startIndex}`}>{lead}</Fragment>);
    }
    nodes.push(wrapTokenMarks(text, marks, `tok-${startIndex}`));
  }
  return nodes;
}

function renderFactTokens(tokens: ReadonlyArray<DocFactToken>, factClassName: string): ReactNode {
  const keyed = keyedDocItems(tokens, (entry) => `${entry.isFact ? "f" : "t"}:${entry.token.text}`);
  return keyed.map(({ key, item: entry }, index) => {
    const inner = wrapTokenMarks(entry.token.text, entry.token.marks, `ft-${key}`);
    return (
      <Fragment key={key}>
        {index > 0 ? entry.token.lead : ""}
        {entry.isFact ? <span className={factClassName}>{inner}</span> : inner}
      </Fragment>
    );
  });
}

function DocHeading({ level, children }: { level: 1 | 2 | 3 | 4 | 5 | 6; children: ReactNode }) {
  switch (level) {
    case 1:
      return <h1>{children}</h1>;
    case 2:
      return <h2>{children}</h2>;
    case 3:
      return <h3>{children}</h3>;
    default:
      return <h4>{children}</h4>;
  }
}

interface PopoverState {
  readonly unitId: number;
  readonly anchor: HTMLElement;
  readonly pinned: boolean;
}

interface UnitInteractions {
  readonly focusedUnitId: number | null;
  readonly openStubs: ReadonlySet<string>;
  readonly onUnitClick: (unitId: number, element: HTMLElement) => void;
  readonly onUnitPointerEnter: (unitId: number, element: HTMLElement, pointerType: string) => void;
  readonly onUnitPointerLeave: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onUnitKeyDown: (unitId: number, event: ReactKeyboardEvent<HTMLElement>) => void;
  readonly onToggleStub: (stubKey: string, unitId: number) => void;
  readonly removedTextLabel: string;
  readonly removedStubTip: string;
  readonly originalStubTip: string;
}

function DocInlineSegments({
  segments,
  mode,
  interactions,
}: {
  segments: ReadonlyArray<DocInlineSegment>;
  mode: DocDiffMode;
  interactions: UnitInteractions;
}) {
  const keyedSegments = keyedDocItems(segments, (seg) =>
    seg.kind === "eq" ? `eq:${tokensToText(seg.tokens)}` : `u:${seg.unitId}`,
  );
  return (
    <>
      {keyedSegments.map(({ key, item: seg }) => {
        if (seg.kind === "eq") {
          return <Fragment key={key}>{renderDocTokens(seg.tokens, seg.skipLead)}</Fragment>;
        }
        const focused = interactions.focusedUnitId === seg.unitId;
        const hasRuns = seg.runs.length > 0;
        const keyedRuns = keyedDocItems(
          seg.runs,
          (run) => `${run.kind}:${tokensToText(run.tokens)}`,
        );
        const unitEvents = {
          onClick: (event: ReactMouseEvent<HTMLSpanElement>) => {
            // Let genuine text drags finish without popping the inspector.
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed) return;
            event.stopPropagation();
            interactions.onUnitClick(seg.unitId, event.currentTarget);
          },
          onPointerEnter: (event: ReactPointerEvent<HTMLSpanElement>) => {
            interactions.onUnitPointerEnter(seg.unitId, event.currentTarget, event.pointerType);
          },
          onPointerLeave: interactions.onUnitPointerLeave,
          onKeyDown: (event: ReactKeyboardEvent<HTMLSpanElement>) => {
            interactions.onUnitKeyDown(seg.unitId, event);
          },
        };

        if (mode === "redline") {
          return (
            <Fragment key={key}>
              {seg.lead}
              <span
                className={cn("doc-diff-u", focused && "doc-diff-focus")}
                data-doc-unit={seg.unitId}
                tabIndex={0}
                {...unitEvents}
              >
                {seg.deleted.length > 0 ? (
                  <del className="doc-diff-del" data-citation-exclude="true">
                    {!seg.lead ? seg.delLead : ""}
                    {renderDocTokens(seg.deleted, true)}
                  </del>
                ) : null}
                {keyedRuns.map(({ key: runKey, item: run }) => (
                  <Fragment key={runKey}>
                    {run.lead}
                    <span className={run.kind === "ins" ? "doc-diff-ins" : "doc-diff-fmt"}>
                      {renderDocTokens(run.tokens, true)}
                    </span>
                  </Fragment>
                ))}
              </span>
            </Fragment>
          );
        }

        if (!hasRuns) {
          return (
            <Fragment key={key}>
              <span
                className={cn("doc-diff-u doc-diff-delmark", focused && "doc-diff-focus")}
                data-doc-unit={seg.unitId}
                data-citation-exclude="true"
                tabIndex={0}
                aria-label={interactions.removedTextLabel}
                {...unitEvents}
              />
            </Fragment>
          );
        }

        return (
          <Fragment key={key}>
            {seg.lead}
            <span
              className={cn("doc-diff-u", focused && "doc-diff-focus")}
              data-doc-unit={seg.unitId}
              tabIndex={0}
              {...unitEvents}
            >
              {keyedRuns.map(({ key: runKey, item: run }) => (
                <Fragment key={runKey}>
                  {run.lead}
                  <span className={run.kind === "ins" ? "doc-diff-ins" : "doc-diff-fmt"}>
                    {renderDocTokens(run.tokens, true)}
                  </span>
                </Fragment>
              ))}
            </span>
          </Fragment>
        );
      })}
    </>
  );
}

function DocPlainTable({
  header,
  rows,
  showCaret,
  narrow,
  highlight,
}: {
  header: ReadonlyArray<{ readonly inline: ReadonlyArray<DocToken> }>;
  rows: ReadonlyArray<ReadonlyArray<{ readonly inline: ReadonlyArray<DocToken> }>>;
  showCaret: boolean;
  narrow: boolean;
  highlight?: "ins" | "del" | undefined;
}) {
  const keyedHeader = keyedDocItems(header, (cell) => tokensToText(cell.inline));
  const keyedRows = keyedDocItems(rows, (row) =>
    row.map((cell) => tokensToText(cell.inline)).join("|"),
  );
  const content = (
    <>
      <div className="doc-diff-tbl-wrap" data-citation-exclude={narrow ? "true" : undefined}>
        <table>
          <thead>
            <tr>
              {keyedHeader.map(({ key, item: cell }) => (
                <th key={key}>
                  {wrapHighlightedContent(renderDocTokens(cell.inline, true), highlight)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {keyedRows.map(({ key: rowKey, item: row }, rowIndex) => {
              const isLastRow = rowIndex === rows.length - 1;
              const keyedCells = keyedDocItems(row, (cell) => tokensToText(cell.inline));
              return (
                <tr key={rowKey}>
                  {keyedCells.map(({ key: cellKey, item: cell }, colIndex) => (
                    <td key={cellKey}>
                      {wrapHighlightedContent(renderDocTokens(cell.inline, true), highlight)}
                      {showCaret && isLastRow && colIndex === row.length - 1 ? (
                        <span
                          aria-hidden="true"
                          data-citation-exclude="true"
                          className="doc-diff-caret"
                        />
                      ) : null}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="doc-diff-tbl-stack" data-citation-exclude={narrow ? undefined : "true"}>
        {keyedRows.map(({ key: rowKey, item: row }) => {
          const tailCells = keyedDocItems(row.slice(1), (cell) => tokensToText(cell.inline));
          return (
            <div key={rowKey} className="doc-diff-srow">
              <div className="doc-diff-srow-h">
                {row[0]
                  ? wrapHighlightedContent(renderDocTokens(row[0].inline, true), highlight)
                  : null}
              </div>
              {tailCells.map(({ key: cellKey, item: cell }, colOffset) => (
                <div key={cellKey} className="doc-diff-kv">
                  <span className="doc-diff-k" data-citation-exclude="true">
                    {header[colOffset + 1]
                      ? renderDocTokens(header[colOffset + 1]!.inline, true)
                      : ""}
                  </span>
                  <span className="doc-diff-v">
                    {wrapHighlightedContent(renderDocTokens(cell.inline, true), highlight)}
                  </span>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </>
  );

  if (highlight === "del") {
    return (
      <div className="doc-diff-del-tbl" data-citation-exclude="true">
        {content}
      </div>
    );
  }
  return content;
}

function wrapHighlightedContent(content: ReactNode, highlight?: "ins" | "del"): ReactNode {
  if (highlight === "ins") {
    return <span className="doc-diff-ins">{content}</span>;
  }
  if (highlight === "del") {
    return (
      <del className="doc-diff-del" data-citation-exclude="true">
        {content}
      </del>
    );
  }
  return content;
}

function DocPlainBlockContent({
  block,
  showCaret,
  highlight,
  narrow = false,
}: {
  block: DocBlock;
  showCaret?: boolean;
  highlight?: "ins" | "del";
  narrow?: boolean;
}) {
  const caret = showCaret ? (
    <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-caret" />
  ) : null;

  switch (block.type) {
    case "heading":
      return (
        <DocHeading level={block.level}>
          {wrapHighlightedContent(renderDocTokens(block.inline, true), highlight)}
          {caret}
        </DocHeading>
      );
    case "para":
      return (
        <p>
          {wrapHighlightedContent(renderDocTokens(block.inline, true), highlight)}
          {caret}
        </p>
      );
    case "quote":
      return (
        <blockquote>
          <p>
            {wrapHighlightedContent(renderDocTokens(block.inline, true), highlight)}
            {caret}
          </p>
        </blockquote>
      );
    case "list": {
      const keyedItems = keyedDocItems(block.items, (item) => tokensToText(item.inline));
      const items = keyedItems.map(({ key, item }, index) => (
        <li
          key={key}
          data-citation-exclude={highlight === "del" ? "true" : undefined}
          data-doc-diff-reply-text={highlight === "del" ? tokensToText(item.inline) : undefined}
        >
          {wrapHighlightedContent(renderDocTokens(item.inline, true), highlight)}
          {index === block.items.length - 1 ? caret : null}
        </li>
      ));
      return block.ordered ? (
        <ol start={block.start !== 1 ? block.start : undefined}>{items}</ol>
      ) : (
        <ul>{items}</ul>
      );
    }
    case "table":
      return (
        <DocPlainTable
          header={block.header}
          rows={block.rows}
          showCaret={Boolean(showCaret)}
          narrow={narrow}
          highlight={highlight}
        />
      );
    case "code":
      return (
        <pre className="doc-diff-code">
          <code>
            {wrapHighlightedContent(block.code, highlight)}
            {caret}
          </code>
        </pre>
      );
  }
}

function DocDiffCellContent({
  cell,
  mode,
  interactions,
}: {
  cell: DocDiffTableCell;
  mode: DocDiffMode;
  interactions: UnitInteractions;
}) {
  if (cell.deleted) {
    return (
      <del className="doc-diff-del" data-citation-exclude="true">
        {renderDocTokens(cell.tokens, true)}
      </del>
    );
  }
  if (cell.inserted) {
    return <span className="doc-diff-ins">{renderDocTokens(cell.tokens, true)}</span>;
  }
  if (cell.changed && cell.segments) {
    return <DocInlineSegments segments={cell.segments} mode={mode} interactions={interactions} />;
  }
  return <>{renderDocTokens(cell.tokens, true)}</>;
}

function hasFocusedSegment(
  segments: ReadonlyArray<DocInlineSegment>,
  focusedUnitId: number | null,
): boolean {
  return (
    focusedUnitId !== null &&
    segments.some((seg) => seg.kind === "unit" && seg.unitId === focusedUnitId)
  );
}

function DocDiffListItemRow({
  item,
  mode,
  interactions,
  orderedValue,
}: {
  item: DocDiffListItem;
  mode: DocDiffMode;
  interactions: UnitInteractions;
  orderedValue?: number | undefined;
}) {
  if (item.kind === "eq") {
    return <li value={orderedValue}>{renderDocTokens(item.tokens, true)}</li>;
  }
  if (item.kind === "mod") {
    const focused = hasFocusedSegment(item.segments, interactions.focusedUnitId);
    return (
      <li value={orderedValue} className={cn("doc-diff-chg", focused && "doc-diff-focus")}>
        <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
        <DocInlineSegments segments={item.segments} mode={mode} interactions={interactions} />
      </li>
    );
  }
  if (item.kind === "ins") {
    const focused = interactions.focusedUnitId === item.unitId;
    return (
      <li
        value={orderedValue}
        className={cn("doc-diff-chg doc-diff-add", focused && "doc-diff-focus")}
        data-doc-unit={item.unitId}
      >
        <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
        <span className="doc-diff-ins">{renderDocTokens(item.tokens, true)}</span>
      </li>
    );
  }
  const focused = interactions.focusedUnitId === item.unitId;
  if (mode === "redline") {
    return (
      <li
        className={cn("doc-diff-chg doc-diff-rm", focused && "doc-diff-focus")}
        data-doc-unit={item.unitId}
        data-citation-exclude="true"
        data-doc-diff-reply-text={item.text}
      >
        <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
        <del className="doc-diff-del" data-citation-exclude="true">
          {renderDocTokens(item.tokens, true)}
        </del>
      </li>
    );
  }
  const open = interactions.openStubs.has(item.stubKey);
  return (
    <SharedTooltipTrigger
      label={interactions.removedStubTip}
      render={
        <li
          className={cn(
            "doc-diff-chg doc-diff-stub",
            open && "doc-diff-open",
            focused && "doc-diff-focus",
          )}
          data-doc-unit={item.unitId}
          data-citation-exclude="true"
          data-doc-diff-reply-text={item.text}
          onClick={() => interactions.onToggleStub(item.stubKey, item.unitId)}
        >
          <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
          <span className="doc-diff-stub-text" data-citation-exclude="true">
            {item.text}
          </span>
        </li>
      }
    />
  );
}

function DocDiffItemView({
  item,
  mode,
  interactions,
  narrow,
}: {
  item: DocDiffRenderItem;
  mode: DocDiffMode;
  interactions: UnitInteractions;
  narrow: boolean;
}) {
  switch (item.kind) {
    case "eq":
      return (
        <div
          className={cn("doc-diff-blk", item.block.type === "heading" && "doc-diff-hd")}
          data-doc-diff-block="true"
        >
          <DocPlainBlockContent block={item.block} narrow={narrow} />
        </div>
      );
    case "ins": {
      const focused = interactions.focusedUnitId === item.unitId;
      return (
        <div
          className={cn(
            "doc-diff-blk doc-diff-chg doc-diff-add",
            item.block.type === "heading" && "doc-diff-hd",
            focused && "doc-diff-focus",
          )}
          data-doc-diff-block="true"
          data-doc-unit={item.unitId}
        >
          <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
          <DocPlainBlockContent block={item.block} highlight="ins" narrow={narrow} />
        </div>
      );
    }
    case "del": {
      const focused = interactions.focusedUnitId === item.unitId;
      if (mode === "redline") {
        return (
          <div
            className={cn(
              "doc-diff-blk doc-diff-chg doc-diff-rm",
              item.block.type === "heading" && "doc-diff-hd",
              focused && "doc-diff-focus",
            )}
            data-doc-diff-block="true"
            data-doc-unit={item.unitId}
            data-doc-diff-reply-text={item.text}
          >
            <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
            <DocPlainBlockContent block={item.block} highlight="del" narrow={narrow} />
          </div>
        );
      }
      const open = interactions.openStubs.has(item.stubKey);
      return (
        <SharedTooltipTrigger
          label={interactions.removedStubTip}
          render={
            <div
              className={cn(
                "doc-diff-blk doc-diff-chg doc-diff-stub",
                item.block.type === "heading" && "doc-diff-hd",
                open && "doc-diff-open",
                focused && "doc-diff-focus",
              )}
              data-doc-diff-block="true"
              data-doc-unit={item.unitId}
              data-doc-diff-reply-text={item.text}
              onClick={() => interactions.onToggleStub(item.stubKey, item.unitId)}
            >
              <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
              <span className="doc-diff-stub-text" data-citation-exclude="true">
                {item.text}
              </span>
            </div>
          }
        />
      );
    }
    case "mod-heading": {
      const focused = hasFocusedSegment(item.segments, interactions.focusedUnitId);
      return (
        <div
          className={cn("doc-diff-blk doc-diff-hd doc-diff-chg", focused && "doc-diff-focus")}
          data-doc-diff-block="true"
        >
          <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
          <DocHeading level={item.level}>
            <DocInlineSegments segments={item.segments} mode={mode} interactions={interactions} />
          </DocHeading>
        </div>
      );
    }
    case "mod-para": {
      const focused = hasFocusedSegment(item.segments, interactions.focusedUnitId);
      return (
        <div
          className={cn("doc-diff-blk doc-diff-chg", focused && "doc-diff-focus")}
          data-doc-diff-block="true"
        >
          <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
          <p>
            <DocInlineSegments segments={item.segments} mode={mode} interactions={interactions} />
          </p>
        </div>
      );
    }
    case "mod-quote": {
      const focused = hasFocusedSegment(item.segments, interactions.focusedUnitId);
      return (
        <div
          className={cn("doc-diff-blk doc-diff-chg", focused && "doc-diff-focus")}
          data-doc-diff-block="true"
        >
          <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
          <blockquote>
            <p>
              <DocInlineSegments segments={item.segments} mode={mode} interactions={interactions} />
            </p>
          </blockquote>
        </div>
      );
    }
    case "rewrite": {
      const focused = interactions.focusedUnitId === item.unitId;
      if (mode === "redline") {
        return (
          <>
            <div
              className={cn("doc-diff-blk doc-diff-chg doc-diff-rm", focused && "doc-diff-focus")}
              data-doc-diff-block="true"
              data-doc-unit={item.unitId}
              data-doc-diff-reply-text={item.oldText}
            >
              <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
              <p>
                <del className="doc-diff-del" data-citation-exclude="true">
                  {renderFactTokens(item.oldFactTokens, "doc-diff-fact-del")}
                </del>
              </p>
            </div>
            <div
              className={cn("doc-diff-blk doc-diff-chg doc-diff-add", focused && "doc-diff-focus")}
              data-doc-diff-block="true"
              data-doc-unit={item.unitId}
            >
              <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
              <p>{renderFactTokens(item.newFactTokens, "doc-diff-fact")}</p>
            </div>
          </>
        );
      }
      const open = interactions.openStubs.has(item.stubKey);
      return (
        <div
          className={cn("doc-diff-blk doc-diff-chg doc-diff-rw", focused && "doc-diff-focus")}
          data-doc-unit={item.unitId}
        >
          <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
          <SharedTooltipTrigger
            label={interactions.originalStubTip}
            render={
              <div
                className={cn("doc-diff-stub", open && "doc-diff-open")}
                data-doc-diff-block="true"
                data-citation-exclude="true"
                data-doc-diff-reply-text={item.oldText}
                onClick={() => interactions.onToggleStub(item.stubKey, item.unitId)}
              >
                <span className="doc-diff-stub-text">{item.oldText}</span>
              </div>
            }
          />
          <p data-doc-diff-block="true">{renderFactTokens(item.newFactTokens, "doc-diff-fact")}</p>
        </div>
      );
    }
    case "mod-list": {
      const keyedListItems = keyedDocItems(item.items, (listItem) => {
        switch (listItem.kind) {
          case "eq":
            return `eq:${tokensToText(listItem.tokens)}`;
          case "ins":
            return `ins:${listItem.unitId}:${tokensToText(listItem.tokens)}`;
          case "del":
            return `del:${listItem.stubKey}`;
          case "mod":
            return `mod:${listItem.segments.map((s) => (s.kind === "unit" ? s.unitId : tokensToText(s.tokens))).join("|")}`;
        }
      });
      const rows: ReactNode[] = [];
      let liveNumber = item.start;
      for (const { key, item: listItem } of keyedListItems) {
        const orderedValue = item.ordered && listItem.kind !== "del" ? liveNumber++ : undefined;
        rows.push(
          <DocDiffListItemRow
            key={key}
            item={listItem}
            mode={mode}
            interactions={interactions}
            orderedValue={orderedValue}
          />,
        );
      }
      return (
        <div className="doc-diff-blk" data-doc-diff-block="true">
          {item.ordered ? (
            <ol start={item.start !== 1 ? item.start : undefined}>{rows}</ol>
          ) : (
            <ul>{rows}</ul>
          )}
        </div>
      );
    }
    case "mod-table": {
      const visibleColIndices: number[] = [];
      item.header.forEach((cell, colIndex) => {
        if (mode === "redline" || !cell.deleted) visibleColIndices.push(colIndex);
      });
      const visibleHeader = visibleColIndices.map((colIndex) => item.header[colIndex]!);
      const keyedHeader = keyedDocItems(visibleHeader, (cell) => tokensToText(cell.tokens));
      const keyedRows = keyedDocItems(item.rows, (row) =>
        row.kind === "del"
          ? `del:${row.stubKey}`
          : `row:${row.cells.map((cell) => tokensToText(cell.tokens)).join("|")}`,
      );
      const focused =
        interactions.focusedUnitId !== null &&
        (item.header.some(
          (cell) =>
            cell.unitId === interactions.focusedUnitId ||
            (cell.segments && hasFocusedSegment(cell.segments, interactions.focusedUnitId)),
        ) ||
          item.rows.some((row) =>
            row.kind === "del"
              ? row.unitId === interactions.focusedUnitId
              : row.unitId === interactions.focusedUnitId ||
                row.cells.some(
                  (cell) =>
                    cell.segments && hasFocusedSegment(cell.segments, interactions.focusedUnitId),
                ),
          ));
      return (
        <div
          className={cn("doc-diff-blk doc-diff-chg", focused && "doc-diff-focus")}
          data-doc-diff-block="true"
        >
          <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-bar" />
          <div className="doc-diff-tbl-wrap" data-citation-exclude={narrow ? "true" : undefined}>
            <table>
              <thead>
                <tr>
                  {keyedHeader.map(({ key, item: cell }) => (
                    <th
                      key={key}
                      data-doc-unit={cell.unitId}
                      data-citation-exclude={cell.deleted ? "true" : undefined}
                    >
                      <DocDiffCellContent cell={cell} mode={mode} interactions={interactions} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {keyedRows.map(({ key: rowKey, item: row }) => {
                  if (row.kind === "del") {
                    const rowFocused = interactions.focusedUnitId === row.unitId;
                    if (mode === "redline") {
                      const delCells = visibleColIndices.map((idx) => row.cells[idx] ?? []);
                      return (
                        <tr
                          key={rowKey}
                          className={cn("doc-diff-rm-row", rowFocused && "doc-diff-focus")}
                          data-doc-unit={row.unitId}
                          data-citation-exclude="true"
                          data-doc-diff-reply-text={row.text}
                        >
                          {keyedDocItems(delCells, (tokens) => tokensToText(tokens)).map(
                            ({ key: cellKey, item: tokens }) => (
                              <td key={cellKey}>
                                <del className="doc-diff-del" data-citation-exclude="true">
                                  {renderDocTokens(tokens, true)}
                                </del>
                              </td>
                            ),
                          )}
                        </tr>
                      );
                    }
                    const open = interactions.openStubs.has(row.stubKey);
                    return (
                      <tr
                        key={rowKey}
                        className={cn(
                          "doc-diff-rm-row doc-diff-stub",
                          open && "doc-diff-open",
                          rowFocused && "doc-diff-focus",
                        )}
                        data-doc-unit={row.unitId}
                        data-citation-exclude="true"
                        data-doc-diff-reply-text={row.text}
                        onClick={() => interactions.onToggleStub(row.stubKey, row.unitId)}
                      >
                        <td colSpan={Math.max(1, visibleHeader.length)}>
                          <span className="doc-diff-stub-text">{row.text}</span>
                        </td>
                      </tr>
                    );
                  }
                  const rowFocused =
                    row.unitId !== undefined && interactions.focusedUnitId === row.unitId;
                  const visibleCells = visibleColIndices
                    .map((idx) => row.cells[idx])
                    .filter((cell): cell is DocDiffTableCell => cell !== undefined);
                  return (
                    <tr
                      key={rowKey}
                      className={cn(rowFocused && "doc-diff-focus")}
                      data-doc-unit={row.unitId}
                    >
                      {keyedDocItems(visibleCells, (cell) => tokensToText(cell.tokens)).map(
                        ({ key: cellKey, item: cell }) => (
                          <td
                            key={cellKey}
                            data-citation-exclude={cell.deleted ? "true" : undefined}
                          >
                            <DocDiffCellContent
                              cell={cell}
                              mode={mode}
                              interactions={interactions}
                            />
                          </td>
                        ),
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="doc-diff-tbl-stack" data-citation-exclude={narrow ? undefined : "true"}>
            {keyedRows.map(({ key: rowKey, item: row }) => {
              if (row.kind === "del") {
                const rowFocused = interactions.focusedUnitId === row.unitId;
                if (mode === "redline") {
                  const delCells = visibleColIndices.map((idx) => row.cells[idx] ?? []);
                  return (
                    <div
                      key={rowKey}
                      className={cn(
                        "doc-diff-srow doc-diff-rm-row",
                        rowFocused && "doc-diff-focus",
                      )}
                      data-doc-unit={row.unitId}
                      data-citation-exclude="true"
                      data-doc-diff-reply-text={row.text}
                    >
                      <div className="doc-diff-srow-h">
                        <del className="doc-diff-del">
                          {delCells[0] ? renderDocTokens(delCells[0], true) : null}
                        </del>
                      </div>
                      {keyedDocItems(delCells.slice(1), (tokens) => tokensToText(tokens)).map(
                        ({ key: cellKey, item: tokens }, colOffset) => (
                          <div key={cellKey} className="doc-diff-kv">
                            <span className="doc-diff-k" data-citation-exclude="true">
                              {visibleHeader[colOffset + 1]
                                ? renderDocTokens(visibleHeader[colOffset + 1]!.tokens, true)
                                : ""}
                            </span>
                            <span className="doc-diff-v">
                              <del className="doc-diff-del">{renderDocTokens(tokens, true)}</del>
                            </span>
                          </div>
                        ),
                      )}
                    </div>
                  );
                }
                const open = interactions.openStubs.has(row.stubKey);
                return (
                  <div
                    key={rowKey}
                    className={cn(
                      "doc-diff-srow doc-diff-rm-row doc-diff-stub",
                      open && "doc-diff-open",
                      rowFocused && "doc-diff-focus",
                    )}
                    data-doc-unit={row.unitId}
                    data-citation-exclude="true"
                    data-doc-diff-reply-text={row.text}
                    onClick={() => interactions.onToggleStub(row.stubKey, row.unitId)}
                  >
                    <span className="doc-diff-stub-text">{row.text}</span>
                  </div>
                );
              }
              const rowFocused =
                row.unitId !== undefined && interactions.focusedUnitId === row.unitId;
              const visibleCells = visibleColIndices
                .map((idx) => row.cells[idx])
                .filter((cell): cell is DocDiffTableCell => cell !== undefined);
              return (
                <div
                  key={rowKey}
                  className={cn("doc-diff-srow", rowFocused && "doc-diff-focus")}
                  data-doc-unit={row.unitId}
                >
                  <div className="doc-diff-srow-h">
                    {visibleCells[0] ? (
                      <DocDiffCellContent
                        cell={visibleCells[0]}
                        mode={mode}
                        interactions={interactions}
                      />
                    ) : null}
                  </div>
                  {keyedDocItems(visibleCells.slice(1), (cell) => tokensToText(cell.tokens)).map(
                    ({ key: cellKey, item: cell }, colOffset) => (
                      <div key={cellKey} className="doc-diff-kv">
                        <span className="doc-diff-k" data-citation-exclude="true">
                          {visibleHeader[colOffset + 1]
                            ? renderDocTokens(visibleHeader[colOffset + 1]!.tokens, true)
                            : ""}
                        </span>
                        <span
                          className="doc-diff-v"
                          data-citation-exclude={cell.deleted ? "true" : undefined}
                        >
                          <DocDiffCellContent cell={cell} mode={mode} interactions={interactions} />
                        </span>
                      </div>
                    ),
                  )}
                </div>
              );
            })}
          </div>
        </div>
      );
    }
    case "pending-blocks": {
      const keyedBlocks = keyedDocItems(item.blocks, (block) => block.key);
      return (
        <>
          {keyedBlocks.map(({ key, item: block }, index) => (
            <div
              key={key}
              className={cn("doc-diff-blk", block.type === "heading" && "doc-diff-hd")}
              data-doc-diff-block="true"
            >
              <DocPlainBlockContent
                block={block}
                showCaret={item.showCaret && index === item.blocks.length - 1}
                narrow={narrow}
              />
            </div>
          ))}
        </>
      );
    }
    case "pending-caret":
      return (
        <div className="doc-diff-blk doc-diff-pend" data-citation-exclude="true">
          <span aria-hidden="true" className="doc-diff-caret" />
        </div>
      );
  }
}

function FoldedSectionView({
  section,
  open,
  searching,
  mode,
  interactions,
  narrow,
  unchangedLabel,
  onToggle,
  onReveal,
}: {
  section: DocDiffSection;
  open: boolean;
  searching: boolean;
  mode: DocDiffMode;
  interactions: UnitInteractions;
  narrow: boolean;
  unchangedLabel: string;
  onToggle: () => void;
  onReveal: () => void;
}) {
  const revealRef = findRevealRef(onReveal);
  const heading = section.heading!;
  const headingText = tokensToText(heading.inline);
  const bodyItems = section.items.slice(1);
  const headingLevelClass = `doc-diff-fold-l${Math.min(heading.level, 4)}`;

  const trigger = (
    <div
      className={cn("doc-diff-fold", open && "doc-diff-open")}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onToggle();
        }
      }}
    >
      <span aria-hidden="true" data-citation-exclude="true" className="doc-diff-chev">
        {open ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
      </span>
      <span className={cn("doc-diff-fold-t", headingLevelClass)}>
        {renderDocTokens(heading.inline, true)}
      </span>
    </div>
  );

  return (
    <>
      <div
        className="doc-diff-blk doc-diff-hd"
        data-doc-diff-block="true"
        data-doc-diff-reply-text={headingText}
      >
        {open ? trigger : <SharedTooltipTrigger render={trigger} label={unchangedLabel} />}
      </div>
      {open ? (
        keyedDocItems(bodyItems, docRenderItemFingerprint).map(({ key, item }) => (
          <DocDiffItemView
            key={key}
            item={item}
            mode={mode}
            interactions={interactions}
            narrow={narrow}
          />
        ))
      ) : searching && bodyItems.length > 0 ? (
        <div ref={revealRef} hidden aria-hidden="true" data-citation-exclude="true">
          {keyedDocItems(bodyItems, docRenderItemFingerprint).map(({ key, item }) =>
            item.kind === "eq" ? <span key={key}>{blockPlainText(item.block)}</span> : null,
          )}
        </div>
      ) : null}
    </>
  );
}

function inlineUnitLabel(kind: DocDiffInlineLabelKind, gt: ReturnType<typeof useGT>): string {
  switch (kind) {
    case "was":
      return gt("Was", { $context: "label above replaced original text" });
    case "added":
      return gt("Added", { $context: "label for newly added prose" });
    case "removed":
      return gt("Removed", { $context: "label for removed prose" });
    case "bold-added":
      return gt("Bold added");
    case "bold-removed":
      return gt("Bold removed");
    case "italic-added":
      return gt("Italic added");
    case "italic-removed":
      return gt("Italic removed");
    case "code-added":
      return gt("Code added");
    case "code-removed":
      return gt("Code removed");
    case "link-added":
      return gt("Link added");
    case "link-removed":
      return gt("Link removed");
    case "strike-added":
      return gt("Strikethrough added");
    case "strike-removed":
      return gt("Strikethrough removed");
    case "formatting":
      return gt("Formatting", { $context: "label for formatting-only prose change" });
  }
}

function DocDiffPopover({
  unit,
  anchor,
  canReply,
  onCopyOriginal,
  onReply,
  onPointerEnter,
  onPointerLeave,
}: {
  unit: Extract<DocDiffUnit, { scope: "inline" }>;
  anchor: HTMLElement;
  canReply: boolean;
  onCopyOriginal: () => Promise<boolean>;
  onReply: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const gt = useGT();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [copiedState, setCopiedState] = useState<"idle" | "copied" | "failed">("idle");
  const copiedTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures and clamps the floating popover against the viewport and follows scroll/resize
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (!popover || !anchor.isConnected) return;
    const place = () => {
      if (!anchor.isConnected) return;
      const pos = clampPopoverPosition(anchor, popover);
      popover.style.left = `${pos.left}px`;
      popover.style.top = `${pos.top}px`;
    };
    place();
    window.addEventListener("scroll", place, { passive: true, capture: true });
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, { capture: true });
      window.removeEventListener("resize", place);
    };
  }, [anchor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears transient clipboard feedback timer on unmount
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  const label = inlineUnitLabel(unit.kind, gt);
  const showCopyOriginal = unit.oldText.length > 0 && unit.kind !== "added";
  const copyTip =
    copiedState === "copied"
      ? gt("Copied")
      : copiedState === "failed"
        ? gt("Copy failed")
        : gt("Copy original");

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={label}
      data-doc-diff-popover="true"
      data-citation-exclude="true"
      data-thread-find-ignore=""
      className="doc-diff-pop"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="doc-diff-pop-h">
        <span className="doc-diff-pop-l">{label}</span>
        <span className="doc-diff-pop-a">
          {showCopyOriginal ? (
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={gt("Copy original")}
                  onClick={() => {
                    void onCopyOriginal().then((ok) => {
                      setCopiedState(ok ? "copied" : "failed");
                      if (copiedTimerRef.current !== null) {
                        window.clearTimeout(copiedTimerRef.current);
                      }
                      copiedTimerRef.current = window.setTimeout(() => {
                        setCopiedState("idle");
                      }, 1400);
                    });
                  }}
                />
              }
              label={copyTip}
            >
              {copiedState === "copied" ? (
                <CheckIcon className="size-3.5" />
              ) : (
                <CopyIcon className="size-3.5" />
              )}
            </SharedTooltipTrigger>
          ) : null}
          {canReply ? (
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={gt("Reply about this change")}
                  onClick={onReply}
                />
              }
              label={gt("Reply", { $context: "verb, reply to this change" })}
            >
              <ReplyIcon className="size-3.5" />
            </SharedTooltipTrigger>
          ) : null}
        </span>
      </div>
      {unit.oldTokens.length > 0 ? (
        <div className="doc-diff-pop-old">{renderDocTokens(unit.oldTokens, true)}</div>
      ) : null}
    </div>,
    document.body,
  );
}

export function MarkdownDocBlock({
  code,
  rawMeta,
  fenceIndex,
  isStreaming,
  cwd,
  environmentId,
}: {
  code: string;
  rawMeta: string | undefined;
  fenceIndex: number;
  isStreaming: boolean;
  cwd: string | undefined;
  environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const searching = use(MarkdownFindContext);
  const threadDocCtx = use(ThreadDocContext);
  const currentMessageId = use(CurrentMessageIdContext);
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);

  const rootRef = useRef<HTMLElement>(null);
  const [mode, setMode] = useState<DocDiffMode>("changes");
  const [cursor, setCursor] = useState<number | null>(null);
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(() => new Set());
  const [openStubs, setOpenStubs] = useState<ReadonlySet<string>>(() => new Set());
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [narrow, setNarrow] = useState(false);

  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const navPopTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the <=540px container query so hidden wide/stacked table variants stay excluded from citations
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const sync = (width: number) => {
      if (width > 0) setNarrow(width <= 540);
    };
    sync(root.getBoundingClientRect().width);
    return observeResize(root, (entries) => {
      const entry = entries[0];
      if (entry) sync(entry.contentRect.width);
    });
  }, []);

  const meta = parseDocFenceMeta(rawMeta);
  const split = splitDocFenceBody(code);
  const after = split.after;

  const threadBase =
    split.inlineBefore === null && threadDocCtx
      ? resolveThreadDocBase({
          entries: threadDocCtx.entries,
          currentMessageId,
          currentFenceIndex: fenceIndex,
          meta,
          currentBody: after,
        })
      : null;

  const shouldReadFileBase =
    split.inlineBefore === null &&
    threadBase === null &&
    meta.base.kind === "file" &&
    isWorkspaceRelativeDocPath(meta.base.path) &&
    canReadFilesystem &&
    environmentId !== null &&
    cwd !== undefined;

  const fileBaseQuery = shouldReadFileBase
    ? projectEnvironment.readFile({
        environmentId,
        input: { cwd, relativePath: meta.base.path, allowMissing: true },
      })
    : null;
  const fileBaseResult = useEnvironmentQuery(fileBaseQuery);
  const fileBaseText =
    fileBaseResult.data && fileBaseResult.data.exists !== false && !fileBaseResult.data.truncated
      ? fileBaseResult.data.contents
      : null;

  const before = split.inlineBefore ?? threadBase?.before ?? fileBaseText ?? null;
  const view = computeDocDiffView({
    before,
    after,
    mode,
    streaming: isStreaming,
    beforeComplete: split.beforeComplete,
  });

  const activeCursor = cursor !== null && cursor < view.units.length ? cursor : null;
  const activePopoverUnit =
    popover && popover.unitId < view.units.length ? view.units[popover.unitId] : null;
  const resolvedPopover =
    popover &&
    activePopoverUnit?.scope === "inline" &&
    popover.anchor.isConnected &&
    mode !== "clean"
      ? { state: popover, unit: activePopoverUnit }
      : null;

  const clearTimers = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (navPopTimerRef.current !== null) {
      window.clearTimeout(navPopTimerRef.current);
      navPopTimerRef.current = null;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses pinned popover and focus cursor on outside clicks or Escape
  useEffect(() => {
    if (popover === null && activeCursor === null) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (rootRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-doc-diff-popover]")) return;
      setPopover(null);
      setCursor(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPopover(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popover, activeCursor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up pending hover and copy timers on unmount
  useEffect(
    () => () => {
      if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      if (navPopTimerRef.current !== null) window.clearTimeout(navPopTimerRef.current);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const visibleUnitElements = (unitId: number): HTMLElement[] => {
    const root = rootRef.current;
    if (!root) return [];
    return [...root.querySelectorAll<HTMLElement>(`[data-doc-unit="${unitId}"]`)].filter(
      isElementVisible,
    );
  };

  const handleModeChange = (nextMode: DocDiffMode) => {
    if (nextMode === mode) return;
    clearTimers();
    setMode(nextMode);
    setCursor(null);
    setPopover(null);
  };

  const navigateChange = (direction: -1 | 1) => {
    const count = view.units.length;
    if (count === 0) return;
    clearTimers();
    const switchingFromClean = mode === "clean";
    if (switchingFromClean) {
      setMode("changes");
    }
    const nextIdx =
      activeCursor === null
        ? direction === 1
          ? 0
          : count - 1
        : (activeCursor + direction + count) % count;
    setCursor(nextIdx);
    const unit = view.units[nextIdx];
    const focusAfterFrame = () => {
      const target = visibleUnitElements(nextIdx)[0];
      if (!target) {
        setPopover(null);
        return;
      }
      target.scrollIntoView({ block: "center", behavior: "smooth" });
      if (unit?.scope === "inline") {
        navPopTimerRef.current = window.setTimeout(() => {
          if (target.isConnected) {
            setPopover({ unitId: nextIdx, anchor: target, pinned: true });
          }
        }, 220);
      } else {
        setPopover(null);
      }
    };
    if (switchingFromClean) {
      requestAnimationFrame(focusAfterFrame);
    } else {
      focusAfterFrame();
    }
  };

  const handleCopyDoc = () => {
    if (isStreaming) return;
    void writeDocClipboard(after, renderDocCleanHtml(after)).then((ok) => {
      setCopyState(ok ? "copied" : "failed");
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), 1400);
    });
  };

  const modeLabel = (m: DocDiffMode) => {
    switch (m) {
      case "changes":
        return gt("Changes", { $context: "document diff view showing changes" });
      case "redline":
        return gt("Redline", { $context: "document diff view showing inline deletions" });
      case "clean":
        return gt("Clean", { $context: "document diff view showing final text" });
    }
  };

  const interactions: UnitInteractions = {
    focusedUnitId: activeCursor,
    openStubs,
    removedTextLabel: gt("Removed text"),
    removedStubTip: gt("Removed", { $context: "tooltip for removed line" }),
    originalStubTip: gt("Original", { $context: "tooltip for replaced original line" }),
    onUnitClick: (unitId, element) => {
      clearTimers();
      if (popover?.pinned && popover.unitId === unitId) {
        setPopover(null);
        return;
      }
      setCursor(unitId);
      setPopover({ unitId, anchor: element, pinned: true });
    },
    onUnitPointerEnter: (unitId, element, pointerType) => {
      if (pointerType === "touch") return;
      if (popover?.pinned) return;
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
      openTimerRef.current = window.setTimeout(() => {
        setPopover({ unitId, anchor: element, pinned: false });
      }, 120);
    },
    onUnitPointerLeave: (event) => {
      if (openTimerRef.current !== null) {
        window.clearTimeout(openTimerRef.current);
        openTimerRef.current = null;
      }
      if (popover?.pinned) return;
      const related = event.relatedTarget;
      if (related instanceof Element && related.closest("[data-doc-diff-popover]")) return;
      closeTimerRef.current = window.setTimeout(() => {
        setPopover((current) => (current && !current.pinned ? null : current));
      }, 160);
    },
    onUnitKeyDown: (unitId, event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        clearTimers();
        if (popover?.pinned && popover.unitId === unitId) {
          setPopover(null);
          return;
        }
        setCursor(unitId);
        setPopover({ unitId, anchor: event.currentTarget, pinned: true });
      }
    },
    onToggleStub: (stubKey, unitId) => {
      setOpenStubs((prev) => {
        const next = new Set(prev);
        if (next.has(stubKey)) next.delete(stubKey);
        else next.add(stubKey);
        return next;
      });
      setCursor(unitId);
      setPopover(null);
    },
  };

  const title = meta.title;
  const docKey = currentMessageId ? docEntryKey(currentMessageId, fenceIndex) : undefined;
  const baseVersionLabel =
    threadBase?.baseVersion ?? (meta.base.kind === "file" ? meta.base.path : null);
  const canJumpToBase = threadBase !== null && threadDocCtx !== null;
  const countLabel =
    activeCursor !== null
      ? gt("{current} of {total}", { current: activeCursor + 1, total: view.units.length })
      : gt("{count, plural, one {{count} change} other {{count} changes}}", {
          count: view.units.length,
        });

  const copyTooltipLabel = isStreaming
    ? gt("Available when the reply finishes")
    : copyState === "copied"
      ? gt("Copied")
      : copyState === "failed"
        ? gt("Copy failed")
        : gt("Copy revised text");

  return (
    <section
      ref={rootRef}
      dir={textDirection(after || title || "")}
      data-doc-diff="true"
      data-doc-key={docKey}
      data-doc-mode={mode}
      data-markdown-copy={after ? `${after.trimEnd()}\n\n` : undefined}
      className={cn("doc-diff", !title && "doc-diff-no-title", !view.hasDiff && "doc-diff-plain")}
    >
      <header className="doc-diff-h" data-citation-exclude="true" data-thread-find-ignore="">
        {title ? (
          <div className="doc-diff-title">
            <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="doc-diff-title-text">{title}</span>
            {meta.version ? (
              <span className="doc-diff-ver">
                {baseVersionLabel ? (
                  <>
                    {canJumpToBase ? (
                      <SharedTooltipTrigger
                        render={
                          <button
                            type="button"
                            className="doc-diff-ver-btn"
                            onClick={() =>
                              threadDocCtx.onJumpToDoc(
                                threadBase.sourceMessageId,
                                threadBase.sourceDocKey,
                              )
                            }
                          />
                        }
                        label={gt("Jump to {version}", { version: baseVersionLabel })}
                      >
                        {baseVersionLabel}
                      </SharedTooltipTrigger>
                    ) : (
                      <span>{baseVersionLabel}</span>
                    )}
                    <span aria-hidden="true">→</span>
                    <span>{meta.version}</span>
                  </>
                ) : (
                  meta.version
                )}
              </span>
            ) : null}
          </div>
        ) : null}

        {view.hasDiff ? (
          <div className="doc-diff-nav">
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  disabled={view.units.length === 0}
                  aria-label={gt("Previous change")}
                  onClick={() => navigateChange(-1)}
                />
              }
              label={gt("Previous change")}
            >
              <ChevronLeftIcon className="size-3.5" />
            </SharedTooltipTrigger>
            <span className="doc-diff-cnt">{countLabel}</span>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  disabled={view.units.length === 0}
                  aria-label={gt("Next change")}
                  onClick={() => navigateChange(1)}
                />
              }
              label={gt("Next change")}
            >
              <ChevronRightIcon className="size-3.5" />
            </SharedTooltipTrigger>
          </div>
        ) : null}

        {view.hasDiff ? (
          <>
            <div className="doc-diff-seg" role="group" aria-label={gt("Document diff view")}>
              {DOC_DIFF_MODES.map((candidate) => (
                <button
                  key={candidate}
                  type="button"
                  aria-pressed={mode === candidate}
                  onClick={() => handleModeChange(candidate)}
                >
                  {modeLabel(candidate)}
                </button>
              ))}
            </div>
            <div className="doc-diff-dd">
              <Menu>
                <MenuTrigger
                  render={
                    <button
                      type="button"
                      className="doc-diff-dd-btn"
                      aria-label={gt("Document diff view")}
                    />
                  }
                >
                  <span>{modeLabel(mode)}</span>
                  <ChevronDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                </MenuTrigger>
                <MenuPopup align="end" width="content">
                  <MenuRadioGroup
                    value={mode}
                    onValueChange={(value) => {
                      if (value === "changes" || value === "redline" || value === "clean") {
                        handleModeChange(value);
                      }
                    }}
                  >
                    {DOC_DIFF_MODES.map((candidate) => (
                      <MenuRadioItem key={candidate} value={candidate}>
                        <span className="flex items-center justify-between gap-4">
                          <span>{modeLabel(candidate)}</span>
                          <MenuRadioItemIndicator />
                        </span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuPopup>
              </Menu>
            </div>
          </>
        ) : null}

        <div className="doc-diff-copy">
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                disabled={isStreaming}
                aria-label={copyTooltipLabel}
                onClick={handleCopyDoc}
              />
            }
            label={copyTooltipLabel}
          >
            {copyState === "copied" ? (
              <CheckIcon className="size-3.5" />
            ) : (
              <CopyIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        </div>
      </header>

      <div className={cn("doc-diff-body", `doc-diff-m-${mode}`)}>
        {view.awaitingBefore ? (
          <div className="doc-diff-blk doc-diff-pend" data-citation-exclude="true">
            <span className="text-xs text-muted-foreground">{gt("Preparing diff…")}</span>
            <span aria-hidden="true" className="doc-diff-caret" />
          </div>
        ) : (
          view.sections.map((section) =>
            section.foldable && section.heading ? (
              <FoldedSectionView
                key={section.key}
                section={section}
                open={openFolds.has(section.key)}
                searching={searching}
                mode={mode}
                interactions={interactions}
                narrow={narrow}
                unchangedLabel={gt("Unchanged")}
                onToggle={() => {
                  setOpenFolds((prev) => {
                    const next = new Set(prev);
                    if (next.has(section.key)) next.delete(section.key);
                    else next.add(section.key);
                    return next;
                  });
                }}
                onReveal={() => {
                  setOpenFolds((prev) => {
                    if (prev.has(section.key)) return prev;
                    const next = new Set(prev);
                    next.add(section.key);
                    return next;
                  });
                }}
              />
            ) : (
              <Fragment key={section.key}>
                {keyedDocItems(section.items, docRenderItemFingerprint).map(
                  ({ key: itemKey, item }) => (
                    <DocDiffItemView
                      key={`${section.key}:${itemKey}`}
                      item={item}
                      mode={mode}
                      interactions={interactions}
                      narrow={narrow}
                    />
                  ),
                )}
              </Fragment>
            ),
          )
        )}
      </div>

      {resolvedPopover ? (
        <DocDiffPopover
          key={resolvedPopover.unit.id}
          unit={resolvedPopover.unit}
          anchor={resolvedPopover.state.anchor}
          canReply={Boolean(threadDocCtx?.onReplyToDocUnit)}
          onCopyOriginal={() =>
            writeDocClipboard(
              resolvedPopover.unit.oldText,
              renderDocCleanHtml(resolvedPopover.unit.oldText),
            )
          }
          onReply={() => {
            threadDocCtx?.onReplyToDocUnit?.({
              messageId: currentMessageId,
              docTitle: title,
              unitElement: resolvedPopover.state.anchor,
              newText: resolvedPopover.unit.newText,
              oldText: resolvedPopover.unit.oldText,
            });
            setPopover(null);
          }}
          onPointerEnter={() => {
            if (closeTimerRef.current !== null) {
              window.clearTimeout(closeTimerRef.current);
              closeTimerRef.current = null;
            }
          }}
          onPointerLeave={() => {
            if (resolvedPopover.state.pinned) return;
            closeTimerRef.current = window.setTimeout(() => {
              setPopover((current) => (current && !current.pinned ? null : current));
            }, 160);
          }}
        />
      ) : null}
    </section>
  );
}
