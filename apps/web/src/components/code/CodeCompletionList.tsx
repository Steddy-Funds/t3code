import type { CompletionMatch } from "@t3tools/client-runtime/state/code-intel-editing";
import type {
  CodeCompletionKind,
  CodeIntelCompletionItemResult,
  CodeSymbolKind,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import { cn } from "~/lib/utils";

import type { CodePopupAnchor } from "./CodeNavigationPopup";
import { SymbolKindIcon } from "./pickers/SymbolKindIcon";

const LIST_WIDTH = 360;
const DOC_WIDTH = 240;
/** A window narrower than this drops the rows' signatures and the list takes its width. */
const NARROW_WINDOW = 420;
const WINDOW_MARGIN = 16;
const ROW_HEIGHT = 22;
const VISIBLE_ROWS = 8;
const OVERSCAN = 2;

// Completion kinds the symbol icons have no shape of their own for.
const ICON_KIND: Record<Exclude<CodeCompletionKind, CodeSymbolKind>, CodeSymbolKind> = {
  keyword: "other",
  snippet: "other",
  text: "other",
  value: "constant",
  folder: "module",
  operator: "other",
};

const iconKind = (kind: CodeCompletionKind): CodeSymbolKind =>
  Object.hasOwn(ICON_KIND, kind)
    ? ICON_KIND[kind as keyof typeof ICON_KIND]
    : (kind as CodeSymbolKind);

function MatchedLabel(props: { readonly label: string; readonly matched: ReadonlyArray<number> }) {
  if (props.matched.length === 0) return props.label;
  const bold = new Set(props.matched);
  const parts: Array<ReactNode> = [];
  let run = "";
  let runBold = false;
  const flush = (key: number) => {
    if (run.length === 0) return;
    parts.push(
      runBold ? (
        <strong key={key} className="font-semibold">
          {run}
        </strong>
      ) : (
        run
      ),
    );
    run = "";
  };
  [...props.label].forEach((character, index) => {
    const isBold = bold.has(index);
    if (isBold !== runBold) {
      flush(index);
      runBold = isBold;
    }
    run += character;
  });
  flush(props.label.length);
  return parts;
}

// Focus stays in the editor. Reserve space for documentation while it loads so the list
// can extend beyond the editor pane without moving when the selected item's details arrive.
export function CodeCompletionList(props: {
  readonly anchor: CodePopupAnchor;
  readonly matches: ReadonlyArray<CompletionMatch>;
  readonly selected: number;
  /** `undefined` while it loads; `null` when the server has none. */
  readonly detail: CodeIntelCompletionItemResult | null | undefined;
  readonly onPick: (index: number) => void;
  readonly onHover: (index: number) => void;
  readonly onClose: () => void;
  readonly side?: "top" | "bottom";
}) {
  const gt = useGT();
  const listRef = useRef<HTMLDivElement>(null);
  const [firstVisible, setFirstVisible] = useState(0);
  const first = Math.min(firstVisible, Math.max(0, props.matches.length - VISIBLE_ROWS));
  const start = Math.max(0, first - OVERSCAN);
  const end = Math.min(props.matches.length, first + VISIBLE_ROWS + OVERSCAN);
  const windowWidth = window.innerWidth;
  const anchorLeft = props.anchor.getBoundingClientRect().left;
  const narrow = windowWidth < NARROW_WINDOW;
  const beside = !narrow && windowWidth - WINDOW_MARGIN - anchorLeft >= LIST_WIDTH + DOC_WIDTH;
  const width = narrow ? windowWidth - WINDOW_MARGIN : LIST_WIDTH;
  const selected = props.matches[props.selected];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the selected row inside the list's scrolled window
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null || props.matches.length === 0) return;
    const top = props.selected * ROW_HEIGHT;
    const bottom = top - (VISIBLE_ROWS - 1) * ROW_HEIGHT;
    const next = Math.max(bottom, Math.min(top, list.scrollTop));
    if (next !== list.scrollTop) list.scrollTop = next;
    // Shrinking the results may have already clamped scrollTop before the scroll event.
    setFirstVisible(Math.floor(next / ROW_HEIGHT));
  }, [props.selected, props.matches.length]);

  const doc = (
    <div
      className={cn(
        "flex min-h-24 flex-col gap-1.5 overflow-auto px-2.5 py-2 text-xs",
        beside ? "border-s" : "border-t",
      )}
      style={
        beside ? { width: DOC_WIDTH, maxHeight: ROW_HEIGHT * VISIBLE_ROWS + 8 } : { maxHeight: 200 }
      }
    >
      {selected?.item.detail || props.detail?.detail ? (
        <code className="whitespace-pre-wrap break-words font-mono text-2xs">
          {props.detail?.detail ?? selected?.item.detail}
        </code>
      ) : null}
      {props.detail?.documentation ? (
        <div className="text-muted-foreground">
          <ChatMarkdown text={props.detail.documentation} cwd="" />
        </div>
      ) : null}
    </div>
  );

  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <PopoverPopup
        data-code-completion=""
        anchor={props.anchor}
        side={props.side ?? "bottom"}
        align="start"
        padding="none"
        initialFocus={false}
        finalFocus={false}
      >
        <div className={cn("flex", beside ? "flex-row" : "flex-col")}>
          <div
            ref={listRef}
            role="listbox"
            aria-label={gt("Completions")}
            className="overflow-y-auto py-0.5 [overflow-anchor:none]"
            onScroll={(event) =>
              setFirstVisible(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT))
            }
            style={{ width, maxHeight: ROW_HEIGHT * VISIBLE_ROWS + 4 }}
          >
            <div aria-hidden style={{ height: start * ROW_HEIGHT }} />
            {props.matches.slice(start, end).map((match, offset) => {
              const index = start + offset;
              return (
                <div
                  key={`${match.index}`}
                  role="option"
                  aria-selected={index === props.selected}
                  aria-posinset={index + 1}
                  aria-setsize={props.matches.length}
                  data-index={index}
                  className={cn(
                    "mx-0.5 flex cursor-default items-center gap-1.5 rounded-sm px-1.5 font-mono text-xs",
                    index === props.selected ? "bg-accent text-accent-foreground" : "",
                    match.item.deprecated ? "line-through opacity-70" : "",
                  )}
                  style={{ height: ROW_HEIGHT }}
                  // The editor keeps focus: a press on a row never takes it.
                  onPointerDown={(event) => event.preventDefault()}
                  onPointerMove={() => props.onHover(index)}
                  onClick={() => props.onPick(index)}
                >
                  <SymbolKindIcon kind={iconKind(match.item.kind)} />
                  <span className="shrink-0 truncate">
                    <MatchedLabel label={match.item.label} matched={match.matched} />
                  </span>
                  {!narrow && match.item.detail ? (
                    <span className="min-w-0 flex-1 truncate text-end text-muted-foreground">
                      {match.item.detail}
                    </span>
                  ) : null}
                </div>
              );
            })}
            <div aria-hidden style={{ height: (props.matches.length - end) * ROW_HEIGHT }} />
          </div>
          {selected !== undefined ? doc : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
