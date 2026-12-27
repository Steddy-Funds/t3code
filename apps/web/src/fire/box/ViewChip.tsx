import { readView, type FireView, type ViewContextRecord } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  LinkIcon,
  MailIcon,
  MessageSquareIcon,
  PanelRightIcon,
  PlusIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { useId } from "react";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { otherThreads, viewPieces } from "../view/pieces";

interface ViewProps {
  readonly record: ViewContextRecord;
  readonly leftOut: readonly string[];
  readonly expanded: boolean;
  readonly dimmed?: boolean;
  readonly onExpand: (open: boolean) => void;
  readonly onChange: (pieces: readonly string[]) => void;
}

function linkName(url: string) {
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

function useViewRows(view: FireView) {
  const gt = useGT();
  const labels: Record<string, string> = {
    thread: gt`Thread`,
    scroll: gt`Scrolled to`,
    side: gt`Side workspace`,
    threadsInView: gt`Also in view`,
    terminal: gt`Terminal`,
    lastLink: gt`Last link`,
    mail: gt`Mail`,
    app: "T3 Code",
  };
  const where = {
    window: gt`in its own window`,
    main: gt`in the main window`,
    sidebar: gt`in the sidebar`,
    side: gt`in the side workspace`,
  };
  function detail(key: string) {
    switch (key) {
      case "mail":
        return [view.mail?.title, view.mail?.from?.title].filter(Boolean).join(" · ");
      case "thread":
        return view.thread?.title;
      case "scroll":
        return view.thread?.atEnd
          ? gt`Latest message`
          : view.thread?.startsWith
            ? gt`“${{ words: view.thread.startsWith }}”`
            : gt`Earlier messages`;
      case "side":
        return [
          view.side?.showing,
          view.side?.fullScreen ? gt`full screen` : gt`open beside the thread`,
          view.side?.focused ? gt`in focus` : undefined,
        ]
          .filter(Boolean)
          .join(", ");
      case "threadsInView":
        return otherThreads(view).map((thread) => (
          <span key={thread.where + thread.environmentId + thread.threadId} className="block">
            {gt`${{ name: thread.title || thread.threadId }}, ${{ place: where[thread.where] }}`}
          </span>
        ));
      case "terminal":
        return view.terminal?.focused ? gt`Open, in focus` : gt`Open`;
      case "lastLink":
        return linkName(view.lastLink?.url ?? "");
      case "app":
        return view.inFront === undefined
          ? view.page
          : view.inFront
            ? gt`In front`
            : gt`Behind another app`;
    }
  }
  return viewPieces(view).map((key) => ({ key, label: labels[key]!, value: detail(key) }));
}

export function ViewChip({ record, leftOut, expanded, dimmed, onExpand, onChange }: ViewProps) {
  const view = readView(record.payload);
  const omitted = new Set(leftOut);
  const left = viewPieces(view).every((piece) => omitted.has(piece));
  const title =
    (view.thread && omitted.has("thread")) || (view.mail && omitted.has("mail"))
      ? "T3 Code"
      : record.label;
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-9 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-muted/60 px-2.5 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring aria-expanded:bg-accent sm:h-8",
        dimmed && "opacity-55",
      )}
      aria-expanded={left ? undefined : expanded}
      onClick={() => {
        if (left) onChange([]);
        else onExpand(!expanded);
      }}
    >
      {left ? (
        <>
          <T>View left out</T>
          <PlusIcon className="size-3.5 shrink-0" />
        </>
      ) : (
        <>
          {view.mail ? (
            <MailIcon className="size-3.5 shrink-0" />
          ) : (
            <MessageSquareIcon className="size-3.5 shrink-0" />
          )}
          <span className="max-w-44 truncate">{title}</span>
          {view.side && !omitted.has("side") ? (
            <PanelRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : null}
          {view.terminal && !omitted.has("terminal") ? (
            <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : null}
          {view.lastLink && !omitted.has("lastLink") ? (
            <LinkIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : null}
          <ChevronDownIcon
            className={cn("size-3.5 shrink-0 text-muted-foreground", expanded && "rotate-180")}
          />
        </>
      )}
    </button>
  );
}

export function ViewDetails({ record, leftOut, onExpand, onChange }: ViewProps) {
  const gt = useGT();
  const rowId = useId();
  const view = readView(record.payload);
  const rows = useViewRows(view);
  function toggle(key: string) {
    const next = new Set(leftOut);
    if (next.has(key)) {
      next.delete(key);
      if (key === "scroll") next.delete("thread");
    } else {
      next.add(key);
      if (key === "thread") next.add("scroll");
    }
    if (rows.every((row) => next.has(row.key))) onExpand(false);
    onChange([...next]);
  }
  return (
    <dl className="grid max-h-72 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 overflow-y-auto border-t border-border/70 px-4 py-2 text-xs">
      {rows.map(({ key, label, value }) => {
        const removed = leftOut.includes(key);
        return (
          <div
            key={key}
            className={cn(
              "col-span-3 grid grid-cols-subgrid items-start gap-y-1 py-0.5",
              removed && "text-muted-foreground",
            )}
          >
            <dt
              className={cn(
                "py-1 leading-5 whitespace-nowrap text-muted-foreground",
                removed && "line-through",
              )}
            >
              {label}
            </dt>
            <dd
              id={rowId + key}
              className={cn("min-w-0 py-1 leading-5 wrap-anywhere", removed && "line-through")}
            >
              {value}
            </dd>
            <dd className="pt-0.5 sm:pt-1">
              <Button
                type="button"
                size="icon-xs-pill"
                variant="ghost-muted"
                aria-describedby={rowId + key}
                aria-label={
                  removed ? gt`Restore ${{ piece: label }}` : gt`Leave out ${{ piece: label }}`
                }
                onClick={() => toggle(key)}
              >
                {removed ? <PlusIcon /> : <XIcon />}
              </Button>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
