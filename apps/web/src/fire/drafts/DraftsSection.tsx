import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { part, plural, useGT, useMessages } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import { RelativeTimeLabel } from "~/components/sidebar/SidebarThreadRow";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { openFireBox } from "../box";
import { fireEntries, useFireEntries, type FireEntry } from "../outbox";
import {
  canFireDraft,
  draftHistoryPartitions,
  draftPictureSummaryInfo,
  isPictureOnlyDraft,
} from "./model";

async function runSafe(
  action: () => Promise<unknown>,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try {
    await action();
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

function formatPictureSummary(
  count: number,
  apps: readonly string[],
  gt: ReturnType<typeof useGT>,
): string {
  const pictures = gt`${plural(
    { count },
    { one: part`${{ count }} picture`, other: part`${{ count }} pictures` },
  )}`;
  return apps.length > 0 ? `${pictures} · ${apps.join(", ")}` : pictures;
}

export function useDraftHistoryItems() {
  const entries = useFireEntries();
  const now = useNowMinuteMs();
  const records = new Map(fireEntries.records().map((row) => [row.entry.id, row] as const));
  return draftHistoryPartitions(entries, records, now);
}

function ActiveDraftRow({
  entry,
  close,
}: {
  readonly entry: FireEntry;
  readonly close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const words = entry.input.text.trim();
  const pictureOnly = isPictureOnlyDraft(entry);
  const canFire = canFireDraft(entry);
  const { count, apps } = draftPictureSummaryInfo(entry, { includeHiddenFallback: true });
  const pictureSummary = count > 0 ? formatPictureSummary(count, apps, gt) : null;
  const title =
    words ||
    (pictureOnly && pictureSummary) ||
    (entry.state === "transcribing" || entry.state === "untranscribed"
      ? gt`Voice message`
      : pictureSummary || gt`Fire and forget`);
  const showPictureMeta = Boolean(words && pictureSummary);
  const transcriptionFailed = entry.state === "untranscribed";

  const report = (reason: unknown) => {
    toastManager.add({
      type: "error",
      title: thrownErrorMessage(reason, m) ?? gt`Could not update the draft.`,
    });
  };

  const handleOpen = () => {
    if (busy) return;
    close();
    openFireBox({ entryId: entry.id });
  };

  const handleAction = (action: "fire" | "remove" | "retry") => {
    if (busy) return;
    setBusy(true);
    void runSafe(() => fireEntries[action](entry.id)).then((result) => {
      setBusy(false);
      if (!result.ok) report(result.error);
    });
  };

  return (
    <li className="flex min-w-0 flex-col gap-2 py-2">
      <div className="flex min-w-0 flex-col gap-2 @[26rem]:flex-row @[26rem]:items-start @[26rem]:gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="line-clamp-2 min-w-0 flex-1 text-sm wrap-anywhere">{title}</span>
            <time
              dateTime={entry.updatedAt}
              className="shrink-0 text-xs text-muted-foreground tabular-nums"
            >
              <RelativeTimeLabel timestamp={entry.updatedAt} />
            </time>
          </div>
          {showPictureMeta ? (
            <p className="truncate text-xs text-muted-foreground">{pictureSummary}</p>
          ) : null}
          {entry.state === "transcribing" ? (
            <p className="text-xs text-muted-foreground">{gt`Transcribing…`}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center justify-end gap-1">
          {canFire ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={busy}
              onClick={() => handleAction("fire")}
            >
              {gt({ context: "verb, sends a fired message" })`Fire`}
            </Button>
          ) : null}
          <Button size="xs" variant="outline" disabled={busy} onClick={handleOpen}>
            {gt({ context: "verb, opens a draft" })`Open`}
          </Button>
          <SharedTooltipTrigger
            label={gt`Delete draft`}
            render={
              <Button
                size="icon-xs"
                variant="ghost-destructive"
                disabled={busy}
                aria-label={gt`Delete draft`}
                onClick={() => handleAction("remove")}
              />
            }
          >
            <Trash2Icon aria-hidden />
          </SharedTooltipTrigger>
        </div>
      </div>
      {transcriptionFailed ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-destructive/20 bg-destructive/5 p-2">
          <p className="min-w-0 flex-auto text-xs wrap-anywhere text-destructive-foreground">
            {entry.transcriptionError || gt`Couldn't transcribe the recording`}
          </p>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => handleAction("retry")}>
            {gt`Retry`}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function DeletedDraftRow({
  entry,
  close,
}: {
  readonly entry: FireEntry;
  readonly close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const words = entry.input.text.trim();
  const { count, apps } = draftPictureSummaryInfo(entry, { includeHiddenFallback: true });
  const pictureSummary = count > 0 ? formatPictureSummary(count, apps, gt) : null;
  const title =
    words ||
    pictureSummary ||
    (entry.recording || entry.state === "untranscribed" ? gt`Voice message` : gt`Fire and forget`);

  const handleRestore = () => {
    if (busy) return;
    setBusy(true);
    void runSafe(async () => {
      const restored = await fireEntries.restore(entry.id);
      if (!restored) throw new Error(gt`Could not restore the draft.`);
      close();
      openFireBox({ entryId: entry.id });
    }).then((result) => {
      setBusy(false);
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: thrownErrorMessage(result.error, m) ?? gt`Could not restore the draft.`,
        });
      }
    });
  };

  return (
    <li className="flex min-w-0 flex-col gap-2 py-2 @[26rem]:flex-row @[26rem]:items-center @[26rem]:gap-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="line-clamp-2 min-w-0 flex-1 text-sm text-muted-foreground wrap-anywhere">
            {title}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <Badge variant="secondary" size="sm">
              {gt({ context: "deleted draft status" })`Deleted`}
            </Badge>
            {entry.deletedAt ? (
              <time
                dateTime={entry.deletedAt}
                className="shrink-0 text-xs text-muted-foreground tabular-nums"
              >
                <RelativeTimeLabel timestamp={entry.deletedAt} />
              </time>
            ) : null}
          </span>
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-end">
        <Button size="xs" variant="outline" disabled={busy} onClick={handleRestore}>
          {gt({ context: "verb, restores a deleted draft" })`Restore`}
        </Button>
      </div>
    </li>
  );
}

export function DraftsSection({
  active,
  deleted,
  close,
}: {
  readonly active: readonly FireEntry[];
  readonly deleted: readonly FireEntry[];
  readonly close: () => void;
}) {
  const gt = useGT();
  if (!active.length && !deleted.length) return null;
  return (
    <section className="@container space-y-1">
      <h3 className="text-xs font-medium text-muted-foreground">{gt`Drafts`}</h3>
      <ul className="divide-y divide-border/60">
        {active.map((entry) => (
          <ActiveDraftRow key={entry.id} entry={entry} close={close} />
        ))}
        {deleted.map((entry) => (
          <DeletedDraftRow key={entry.id} entry={entry} close={close} />
        ))}
      </ul>
    </section>
  );
}
