import type { CompletionMatch } from "@t3tools/client-runtime/state/code-intel-editing";
import type {
  CodeCompletionKind,
  CodeIntelCompletionItemResult,
  CodeSymbolKind,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import { cn } from "~/lib/utils";

import type { CodePopupAnchor } from "./CodeNavigationPopup";
import { SymbolKindIcon } from "./pickers/SymbolKindIcon";

const LIST_WIDTH = 360;
const DOC_WIDTH = 240;
/** Under this the rows drop their signatures and the list takes the pane's width. */
const NARROW_PANE = 420;
const ROW_HEIGHT = 22;
const VISIBLE_ROWS = 8;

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
  Object.hasOwn(ICON_KIND, kind) ? ICON_KIND[kind as keyof typeof ICON_KIND] : (kind as CodeSymbolKind);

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

/**
 * The completion list at the word being typed. Focus stays in the editor: the keys come from
 * the editor's surface. The selected row's doc sits beside the list when the pane has room,
 * under it otherwise, and keeps its space while it loads so the list never moves.
 */
export function CodeCompletionList(props: {
  readonly anchor: CodePopupAnchor;
  readonly surface: HTMLElement | null;
  readonly matches: ReadonlyArray<CompletionMatch>;
  readonly selected: number;
  /** `undefined` while it loads; `null` when the server has none. */
  readonly detail: CodeIntelCompletionItemResult | null | undefined;
  readonly onPick: (index: number) => void;
  readonly onHover: (index: number) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const listRef = useRef<HTMLDivElement>(null);
  const pane = props.surface?.getBoundingClientRect();
  const anchorLeft = props.anchor.getBoundingClientRect().left;
  const narrow = pane !== undefined && pane.width < NARROW_PANE;
  const beside =
    !narrow && pane !== undefined && pane.right - anchorLeft >= LIST_WIDTH + DOC_WIDTH;
  const width = narrow && pane !== undefined ? pane.width - 16 : LIST_WIDTH;
  const selected = props.matches[props.selected];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the selected row inside the list's scrolled window
  useLayoutEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-index="${props.selected}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [props.selected]);

  const doc = (
    <div
      className={cn(
        "flex min-h-24 flex-col gap-1.5 overflow-auto px-2.5 py-2 text-xs",
        beside ? "border-s" : "border-t",
      )}
      style={beside ? { width: DOC_WIDTH, maxHeight: ROW_HEIGHT * VISIBLE_ROWS + 8 } : { maxHeight: 200 }}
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
        side="bottom"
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
            className="overflow-y-auto py-0.5"
            style={{ width, maxHeight: ROW_HEIGHT * VISIBLE_ROWS + 4 }}
          >
            {props.matches.map((match, index) => (
              <div
                key={`${match.index}`}
                role="option"
                aria-selected={index === props.selected}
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
            ))}
          </div>
          {selected !== undefined ? doc : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
