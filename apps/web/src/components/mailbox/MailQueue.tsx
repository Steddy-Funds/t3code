import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  mailAgentName,
  mailCrowd,
  mailQueue,
  mailRowTime,
  mailTag,
  type MailboxView,
  type RootThreadMailboxSummary,
} from "@t3tools/client-runtime/state/mailbox";
import type { MailProjectIcon, MailSummary } from "@t3tools/contracts";
import { Link, useMatch, useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import { CircleAlertIcon, InboxIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useMailboxState, useRootThreadsWithPendingMail, useStuckMail } from "~/state/mailbox";
import { buildThreadRouteParams } from "~/threadRoutes";

import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { ScrollArea } from "../ui/scroll-area";
import { useSidebarMobile } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import {
  AnsweredLine,
  closeAnsweredMail,
  MailAnsweredList,
  openAnsweredMail,
  useShowingAnsweredMail,
} from "./MailAnswered";
import { MailIcon } from "./MailIcon";
import { MailProvenanceChip } from "./MailProvenanceChip";
import { useMailThread } from "./MailThreadLink";
import { StuckMailNotice } from "./StuckMailNotice";

export function useOpenMailId(): string | null {
  return (
    useMatch({
      from: "/_chat/mailbox/$mailId",
      shouldThrow: false,
      select: ({ params }) => params.mailId,
    }) ?? null
  );
}

export function MailQueue() {
  const mailbox = useMailboxState();
  const stuck = useStuckMail();
  const showingAnswered = useShowingAnsweredMail();
  return (
    <>
      <ScrollArea className="min-h-0 flex-1">
        <div className="@container/mail-queue flex flex-col gap-0.5 px-(--sidebar-content-inset) py-2">
          {mailbox.state === "loading" ? <LoadingRows /> : null}
          {mailbox.state === "ready" ? (
            showingAnswered ? (
              <MailAnsweredList
                environmentId={mailbox.environmentId}
                view={mailbox.view}
                onBack={closeAnsweredMail}
              />
            ) : (
              <MailRows view={mailbox.view} />
            )
          ) : null}
        </div>
      </ScrollArea>
      {stuck.length > 0 ? (
        <div className="flex shrink-0 flex-col gap-1.5 px-(--sidebar-content-inset) pb-2">
          {stuck.map((entry) => (
            <StuckMailNotice
              key={`${entry.environmentId}:${entry.mailbox}:${entry.reason}`}
              stuck={entry}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

export function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("a")];
  const focused = rows.indexOf(event.target as HTMLElement);
  const next = rows[focused + (event.key === "ArrowDown" ? 1 : -1)];
  if (focused === -1 || next === undefined) return;
  event.preventDefault();
  next.focus();
}

function MailRows({ view }: { view: MailboxView }) {
  const gt = useGT();
  const openMailId = useOpenMailId();
  const mails = mailQueue(view.mails);
  const crowd = mailCrowd(mails);
  const rootThreads = useRootThreadsWithPendingMail();
  return (
    <>
      {crowd ? (
        <p
          role="status"
          className="mb-1.5 flex items-center gap-2 rounded-lg border border-sidebar-border px-2 py-1.5 text-2xs text-sidebar-muted-foreground"
        >
          <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            <T>
              <strong className="font-medium text-sidebar-foreground">
                <Var>{crowd.waiting}</Var> waiting
              </strong>
            </T>
            {crowd.busiest
              ? ` · ${gt`${{ count: crowd.busiest.count }} from ${{ agent: crowd.busiest.name }}`}`
              : null}
          </span>
        </p>
      ) : null}
      {mails.length > 0 ? (
        <ul aria-label={gt`Mail waiting for you`} onKeyDown={moveBetweenRows}>
          {mails.map((mail) => (
            <li key={mail.id}>
              <MailRow
                mail={mail}
                icon={mail.iconId === undefined ? null : view.icons[mail.iconId]}
                isOpen={mail.id === openMailId}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {rootThreads.length > 0 ? (
        <ThreadMailboxesSection entries={rootThreads} hasGlobalQueue={mails.length > 0} />
      ) : null}
      <AnsweredLine
        hasQueue={mails.length > 0 || rootThreads.length > 0}
        onOpen={openAnsweredMail}
      />
    </>
  );
}

function ThreadMailboxesSection({
  entries,
  hasGlobalQueue,
}: {
  entries: ReadonlyArray<RootThreadMailboxSummary>;
  hasGlobalQueue: boolean;
}) {
  const gt = useGT();
  return (
    <section
      aria-label={gt`Thread mailboxes`}
      data-thread-mailboxes-section=""
      className={cn(hasGlobalQueue && "mt-1.5 border-t border-sidebar-border/60 pt-1.5")}
    >
      <div className="px-2 py-1 text-2xs font-medium text-sidebar-muted-foreground">
        <T>Thread mailboxes</T>
      </div>
      <ul>
        {entries.map((entry) => (
          <li key={`${entry.rootThread.environmentId}:${entry.rootThread.threadId}`}>
            <ThreadMailboxJumpRow entry={entry} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function ThreadMailboxJumpRow({ entry }: { entry: RootThreadMailboxSummary }) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { title, isLiveThread } = useMailThread(entry.rootThread);
  const count = entry.openCount + entry.incomingCount;
  const rootRef = scopeThreadRef(entry.rootThread.environmentId, entry.rootThread.threadId);
  return (
    <button
      type="button"
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        if (isLiveThread) {
          useRightPanelStore.getState().open(rootRef, "mailbox");
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(rootRef),
          });
          return;
        }
        void navigate({
          to: "/mailbox/$mailId",
          params: { mailId: entry.latestMailId },
        });
      }}
      className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset"
    >
      <InboxIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-sm text-sidebar-foreground/90">{title}</span>
      <span className="shrink-0 rounded-full bg-sidebar-foreground/10 px-1.5 py-0.5 text-2xs leading-none tabular-nums text-sidebar-muted-foreground">
        {count}
      </span>
    </button>
  );
}

export function MailRow({
  mail,
  icon,
  isOpen,
  onSelect,
}: {
  mail: MailSummary;
  icon: MailProjectIcon | null | undefined;
  isOpen: boolean;
  onSelect?: (() => void) | undefined;
}) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const beingWritten = mail.status.state === "incoming" && mail.status.waitsFor === "writer";
  const rowClassName = cn(
    "flex w-full min-w-0 gap-2 rounded-lg px-2 py-1.5 text-left outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
    isOpen
      ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
      : "hover:bg-sidebar-row-hover",
  );
  const content = (
    <>
      <span className="flex h-5 shrink-0 items-center">
        <MailIcon icon={icon} origin={mail.origin} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-5 min-w-0 items-center gap-2 text-sm">
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              beingWritten
                ? "text-sidebar-muted-foreground"
                : mail.opened
                  ? "text-sidebar-foreground/80"
                  : "font-medium text-sidebar-foreground",
            )}
          >
            {mail.title}
          </span>
          <span className="shrink-0 text-2xs tabular-nums text-sidebar-muted-foreground">
            {beingWritten ? <T>Writing…</T> : <RelativeTimeLabel timestamp={mailRowTime(mail)} />}
          </span>
        </span>
        <span className="flex h-4.5 min-w-0 items-center gap-1.5 text-2xs text-sidebar-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{mailAgentName(mail.origin)}</span>
          <MailProvenanceChip mail={mail} className="max-w-32 @max-[14rem]/mail-queue:hidden" />
          <MailTagBadge mail={mail} />
        </span>
      </span>
    </>
  );
  if (onSelect !== undefined) {
    return (
      <button
        type="button"
        aria-current={isOpen ? "true" : undefined}
        onClick={onSelect}
        className={cn(rowClassName, "cursor-pointer")}
      >
        {content}
      </button>
    );
  }
  return (
    <Link
      to="/mailbox/$mailId"
      params={{ mailId: mail.id }}
      aria-current={isOpen ? "page" : undefined}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
      }}
      className={rowClassName}
    >
      {content}
    </Link>
  );
}

function MailTagBadge({ mail }: { mail: MailSummary }) {
  const gt = useGT();
  const tag = mailTag(mail);
  if (tag === null) return null;
  const label =
    tag.kind === "amount"
      ? tag.amount
      : tag.kind === "external"
        ? gt({ context: "mail from an agent outside this app" })`External`
        : tag.kind === "pictures"
          ? gt`${plural(
              { count: tag.count },
              { "=1": "1 shot", other: part`${{ count: tag.count }} shots` },
            )}`
          : tag.kind === "fix"
            ? gt({ context: "mail about something that went wrong" })`Fix`
            : gt`${{ count: tag.count }} asks`;
  return (
    <span className="max-w-1/2 shrink-0 truncate rounded-sm bg-sidebar-foreground/7 px-1.5 leading-4.5 @max-[12.5rem]/mail-queue:hidden">
      {label}
    </span>
  );
}

const ROW_WIDTHS = ["w-4/5", "w-3/5", "w-2/3", "w-1/2"];

export function LoadingRows() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt`Loading mail`}>
      {ROW_WIDTHS.map((width) => (
        <div key={width} className="flex gap-2 px-2 py-1.5">
          <Skeleton className="mt-0.5 size-4" />
          <div className="flex flex-1 flex-col">
            <div className={cn("flex h-5 items-center", width)}>
              <Skeleton className="h-3 w-full" />
            </div>
            <div className="flex h-4.5 items-center">
              <Skeleton className="h-2.5 w-1/3" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
