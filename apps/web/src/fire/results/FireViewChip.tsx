import { readView, type ComposerContextRecord } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, MonitorIcon } from "lucide-react";
import { useId, useState } from "react";

import { ContextChip, ContextChipLabel } from "~/components/ContextChip";

interface ViewChip {
  label: string;
  payload?: unknown;
  content?: string | undefined;
}

export function FireViewChip({ view, copyMarkdown }: { view: ViewChip; copyMarkdown?: string }) {
  const gt = useGT();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const details = readView(view.payload);
  const { thread, mail, side, terminal } = details;
  const label = view.label || thread?.title || mail?.title || gt`View`;
  const rows = [
    [gt`Thread`, thread?.title === label ? undefined : thread?.title],
    [gt`In view`, thread?.startsWith],
    [gt`Mail`, mail?.title === label ? undefined : mail?.title],
    [gt`From`, mail?.from?.title],
    [gt`Page`, details.page],
    [gt`Side panel`, side?.showing],
    [gt`Terminal`, terminal?.focused ? gt`In focus` : null],
    [
      gt`Other threads`,
      details.threadsInView
        ?.filter(
          (item) =>
            item.threadId !== thread?.threadId || item.environmentId !== thread.environmentId,
        )
        .map((item) => item.title)
        .join(", "),
    ],
    [gt`Last link`, details.lastLink?.url],
    [gt`Left out`, details.leftOut?.join(", ")],
  ].filter(([, value]) => value);
  return (
    <span
      className="inline-flex min-w-0 max-w-full flex-col items-start gap-1 align-middle"
      data-markdown-copy={copyMarkdown}
    >
      <ContextChip
        kind="thread"
        render={
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? id : undefined}
            onClick={() => setExpanded(!expanded)}
          />
        }
      >
        <MonitorIcon aria-hidden />
        <ContextChipLabel>{label}</ContextChipLabel>
        {expanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
      </ContextChip>
      {expanded ? (
        <span
          id={id}
          className="flex max-h-60 w-full min-w-0 flex-col gap-1.5 overflow-auto rounded-lg border border-border bg-background p-2.5 text-left text-xs leading-relaxed wrap-anywhere text-foreground"
        >
          {rows.length
            ? rows.map(([name, value]) => (
                <span key={name} className="grid grid-cols-[minmax(4rem,30%)_1fr] gap-2">
                  <span className="text-muted-foreground">{name}</span>
                  <span className="min-w-0 whitespace-pre-wrap">{value}</span>
                </span>
              ))
            : view.content || gt`No view details available`}
        </span>
      ) : null}
    </span>
  );
}

export function FiredView({
  records,
  summaries,
}: {
  records: readonly ComposerContextRecord[] | undefined;
  summaries: readonly (ViewChip & { kind: string })[] | undefined;
}) {
  const record = records?.find((item) => item.kind === "view" && "payload" in item);
  const view =
    record?.kind === "view" && "payload" in record
      ? record
      : summaries?.find((item) => item.kind === "view");
  if (!view) return null;
  return (
    <div className="flex max-w-[80%] justify-end rounded-md bg-muted/60 px-2 py-1 text-xs">
      <FireViewChip view={view} />
    </div>
  );
}
