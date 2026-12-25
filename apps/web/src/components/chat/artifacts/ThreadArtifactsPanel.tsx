import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type ScopedThreadRef,
  ThreadArtifactReadError,
  type ThreadArtifactsOverview,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  FileTextIcon,
  HistoryIcon,
  ScrollTextIcon,
} from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import {
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNotice,
} from "~/components/files/fileSurfaceChrome";
import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { ScrollArea } from "~/components/ui/scroll-area";
import { TooltipProvider } from "~/components/ui/tooltip";
import { useClientSettings } from "~/hooks/useSettings";
import { useEnvironmentQuery, type EnvironmentQueryView } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { formatDateTimeTimestamp } from "~/timestampFormat";

import {
  artifactMarkdown,
  artifactNoteGroups,
  artifactNoteLabel,
  hasArtifacts,
  RENDERED_ARTIFACT_MAX_CHARS,
} from "./threadArtifacts.logic";

const LargeTextViewer = lazy(() => import("~/components/files/LargeTextViewer"));

const ROW_CLASS =
  "flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset pointer-coarse:py-2.5";

interface OpenArtifact {
  readonly note: string | null;
  readonly view: "text" | "history";
  readonly version: { readonly id: string; readonly at: string } | null;
}

const isReadError = Schema.is(ThreadArtifactReadError);

function useReadFailureText() {
  const gt = useGT();
  return (query: Pick<EnvironmentQueryView<unknown>, "error" | "failure">) => {
    if (isReadError(query.failure)) {
      if (query.failure.reason === "notFound") return gt`This artifact is no longer there.`;
      if (query.failure.reason === "preparing")
        return gt`The history is being put together. Try again in a minute.`;
      return gt`The artifact could not be read.`;
    }
    return query.error ?? gt`The artifact could not be read.`;
  };
}

export function ThreadArtifactsPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  return (
    <TooltipProvider>
      <ArtifactsBrowser key={scopedThreadKey(threadRef)} threadRef={threadRef} />
    </TooltipProvider>
  );
}

function ArtifactsBrowser({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const failureText = useReadFailureText();
  const [open, setOpen] = useState<OpenArtifact | null>(null);
  const { environmentId, threadId } = threadRef;
  const query = useEnvironmentQuery(
    serverEnvironment.threadArtifacts({ environmentId, input: { threadId } }),
  );
  if (open !== null)
    return (
      <ArtifactView
        threadRef={threadRef}
        open={open}
        updatedAt={query.data?.updatedAt ?? null}
        onOpen={setOpen}
      />
    );
  if (query.data === null)
    return query.error === null ? (
      <FileSurfaceLoading />
    ) : (
      <FileSurfaceFailure message={failureText(query)} onRetry={query.refresh} />
    );
  return (
    <ArtifactList
      overview={query.data}
      onOpen={(note) => setOpen({ note, view: "text", version: null })}
    />
  );
}

function ArtifactRow(props: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail?: string;
  readonly onClick: () => void;
}) {
  return (
    <button type="button" className={ROW_CLASS} onClick={props.onClick}>
      {props.icon}
      <span className="min-w-0 flex-1 truncate">{props.label}</span>
      {props.detail ? (
        <span className="shrink-0 text-xs text-muted-foreground">{props.detail}</span>
      ) : null}
      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

function ArtifactGroup(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="space-y-0.5" aria-label={props.title}>
      <h3 className="px-2 pb-1 text-xs font-medium text-muted-foreground">{props.title}</h3>
      {props.children}
    </section>
  );
}

function ArtifactList(props: {
  readonly overview: ThreadArtifactsOverview;
  readonly onOpen: (note: string | null) => void;
}) {
  const gt = useGT();
  const { overview, onOpen } = props;
  if (!hasArtifacts(overview))
    return (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ScrollTextIcon aria-hidden />
          </EmptyMedia>
          <EmptyTitle>
            <T>No artifacts yet</T>
          </EmptyTitle>
          <EmptyDescription>
            {overview.enabled
              ? gt`This thread's record starts with your second message, or your first when it is long. Designs and checklists that agents save show up here too.`
              : gt`Turn on Keep a record of each thread in Settings → Threads.`}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  const { saved, kept } = artifactNoteGroups(overview.notes);
  const { record } = overview;
  const noteRow = (name: string) => (
    <ArtifactRow
      key={name}
      icon={<FileTextIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
      label={artifactNoteLabel(name)}
      onClick={() => onOpen(name)}
    />
  );
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="space-y-5 p-3">
        <div className="space-y-1">
          {record === null ? null : (
            <ArtifactRow
              icon={
                <ScrollTextIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              }
              label={gt`Record`}
              detail={
                record.asks === 0
                  ? ""
                  : record.unfinishedAsks === 0
                    ? gt`All done`
                    : gt`${{ open: record.unfinishedAsks }} of ${{ asks: record.asks }} not done`
              }
              onClick={() => onOpen(null)}
            />
          )}
          <ArtifactStatus overview={overview} />
        </div>
        {saved.length > 0 ? (
          <ArtifactGroup title={gt`Notes`}>{saved.map(noteRow)}</ArtifactGroup>
        ) : null}
        {kept.length > 0 ? (
          <ArtifactGroup title={gt`Files from the sandbox`}>{kept.map(noteRow)}</ArtifactGroup>
        ) : null}
      </div>
    </ScrollArea>
  );
}

function ArtifactStatus({ overview }: { readonly overview: ThreadArtifactsOverview }) {
  return (
    <p className="px-2 text-xs text-muted-foreground">
      {overview.updatedAt === null ? null : (
        <T>
          Changed <RelativeTime timestamp={overview.updatedAt} />
        </T>
      )}
      {overview.behind ? (
        <>
          {" · "}
          <T>update on its way</T>
        </>
      ) : null}
      {overview.cloudflare === "failing" ? (
        <>
          {" · "}
          <span className="text-destructive">
            <T>not saved to Cloudflare, T3 Code tries again</T>
          </span>
        </>
      ) : null}
    </p>
  );
}

function ArtifactView(props: {
  readonly threadRef: ScopedThreadRef;
  readonly open: OpenArtifact;
  readonly updatedAt: string | null;
  readonly onOpen: (open: OpenArtifact | null) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { open, onOpen } = props;
  const { note, version, view } = open;
  const name = note === null ? gt`Record` : artifactNoteLabel(note);
  const latest: OpenArtifact = { note, view: "text", version: null };
  const inHistory = view === "history";
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className={FILE_SURFACE_SUBHEADER_CLASS}>
        <FileSurfaceAction label={gt`All artifacts`} onPress={() => onOpen(null)}>
          <ChevronLeftIcon className="size-4" />
        </FileSurfaceAction>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
        <FileSurfaceAction
          label={gt`Earlier versions`}
          pressed={inHistory}
          onPress={() => onOpen(inHistory ? latest : { ...latest, view: "history" })}
        >
          <HistoryIcon className="size-4" />
        </FileSurfaceAction>
      </div>
      {version === null ? null : (
        <FileSurfaceNotice>
          <div className="flex items-center justify-between gap-2">
            <span>{gt`Version of ${{ time: formatDateTimeTimestamp(version.at, timestampFormat) }}`}</span>
            <Button size="xs" variant="outline" onClick={() => onOpen(latest)}>
              <T>Show the latest</T>
            </Button>
          </div>
        </FileSurfaceNotice>
      )}
      {inHistory ? (
        <ArtifactHistory
          threadRef={props.threadRef}
          note={note}
          onOpen={(chosen) => onOpen({ note, view: "text", version: chosen })}
        />
      ) : (
        <ArtifactText
          key={`${note ?? ""}:${version?.id ?? props.updatedAt ?? ""}`}
          threadRef={props.threadRef}
          note={note}
          version={version?.id ?? null}
        />
      )}
    </div>
  );
}

function ArtifactText(props: {
  readonly threadRef: ScopedThreadRef;
  readonly note: string | null;
  readonly version: string | null;
}) {
  const failureText = useReadFailureText();
  const { threadRef, note, version } = props;
  const { environmentId, threadId } = threadRef;
  const query = useEnvironmentQuery(
    serverEnvironment.threadArtifact({
      environmentId,
      input: {
        threadId,
        ...(note === null ? {} : { note }),
        ...(version === null ? {} : { version }),
      },
    }),
  );
  if (query.data === null)
    return query.error === null ? (
      <FileSurfaceLoading />
    ) : (
      <FileSurfaceFailure message={failureText(query)} onRetry={query.refresh} />
    );
  const { text } = query.data;
  if (text.length > RENDERED_ARTIFACT_MAX_CHARS)
    return (
      <Suspense fallback={<FileSurfaceLoading />}>
        <LargeTextViewer name={note ?? "record.md"} text={text} delimiter={null} />
      </Suspense>
    );
  return (
    <ScrollArea className="min-h-0 flex-1">
      <ChatMarkdown
        text={artifactMarkdown(note, text)}
        cwd={undefined}
        threadRef={threadRef}
        className="mx-auto max-w-4xl px-6 py-5"
      />
    </ScrollArea>
  );
}

function ArtifactHistory(props: {
  readonly threadRef: ScopedThreadRef;
  readonly note: string | null;
  readonly onOpen: (version: { readonly id: string; readonly at: string }) => void;
}) {
  const [cursors, setCursors] = useState<ReadonlyArray<number>>([0]);
  return (
    <ScrollArea className="min-h-0 flex-1">
      <ol className="space-y-0.5 p-3">
        {cursors.map((cursor, index) => (
          <ArtifactHistoryPage
            key={cursor}
            threadRef={props.threadRef}
            note={props.note}
            cursor={cursor}
            isLast={index === cursors.length - 1}
            onMore={(next) => setCursors((current) => [...current, next])}
            onOpen={props.onOpen}
          />
        ))}
      </ol>
    </ScrollArea>
  );
}

function ArtifactHistoryPage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly note: string | null;
  readonly cursor: number;
  readonly isLast: boolean;
  readonly onMore: (cursor: number) => void;
  readonly onOpen: (version: { readonly id: string; readonly at: string }) => void;
}) {
  const gt = useGT();
  const failureText = useReadFailureText();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { environmentId, threadId } = props.threadRef;
  const query = useEnvironmentQuery(
    serverEnvironment.threadArtifactHistory({
      environmentId,
      input: {
        threadId,
        ...(props.note === null ? {} : { note: props.note }),
        ...(props.cursor === 0 ? {} : { cursor: props.cursor }),
      },
    }),
  );
  if (query.data === null)
    return (
      <li className="flex min-h-24">
        {query.error === null ? (
          <FileSurfaceLoading />
        ) : (
          <FileSurfaceFailure message={failureText(query)} onRetry={query.refresh} />
        )}
      </li>
    );
  const { changes, nextCursor } = query.data;
  return (
    <>
      {changes.map(({ version, at, summary }) => (
        <li key={version}>
          <button
            type="button"
            className={ROW_CLASS}
            onClick={() => props.onOpen({ id: version, at })}
          >
            <span className="min-w-0 flex-1">
              <span className="line-clamp-2">{summary}</span>
              <span className="block text-xs text-muted-foreground">
                {formatDateTimeTimestamp(at, timestampFormat)}
              </span>
            </span>
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        </li>
      ))}
      {props.isLast && nextCursor !== null ? (
        <li className="flex justify-center pt-2">
          <Button size="sm" variant="outline" onClick={() => props.onMore(nextCursor)}>
            {gt`Show older versions`}
          </Button>
        </li>
      ) : null}
    </>
  );
}
