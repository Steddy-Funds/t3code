import {
  mailAgentName,
  mailCrowd,
  mailQueue,
  mailRowTime,
  mailTag,
  type MailboxView,
} from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailProjectIcon, MailSummary } from "@t3tools/contracts";
import { Link, useMatch } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";

import { cn } from "~/lib/utils";
import { mailboxEnvironment, useMailboxState, useStuckMail } from "~/state/mailbox";
import { useEnvironmentQuery } from "~/state/query";

import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { ScrollArea } from "../ui/scroll-area";
import { useSidebarMobile } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { MailListLinks, MailSublist, useEffectiveMailList } from "./MailAnswered";
import { MailIcon } from "./MailIcon";
import { agentClosedInView, isAgentClosed, lateAnswerInView, useChatInView } from "./mailChat";
import { StuckMailNotice } from "./StuckMailNotice";
import { mailQueueRows } from "@t3tools/client-runtime/state/mailBundle";
import { MailBundleRow } from "./bundle/MailBundleRow";

export function useOpenMailId(): string | null {
  const open = useMatch({
    from: "/_chat/mailbox/$mailId",
    shouldThrow: false,
    select: ({ params }) => params.mailId,
  });
  const card = useMatch({
    from: "/_chat/mailbox/$mailId_/$seq/$cardId",
    shouldThrow: false,
    select: ({ params }) => params.mailId,
  });
  return open ?? card ?? null;
}

export function MailQueue() {
  const mailbox = useMailboxState();
  const stuck = useStuckMail();
  const list = useEffectiveMailList(mailbox);
  return (
    <>
      <ScrollArea className="min-h-0 flex-1">
        <div className="@container/mail-queue flex flex-col gap-0.5 px-(--sidebar-content-inset) py-2">
          {mailbox.state === "loading" ? <LoadingRows /> : null}
          {mailbox.state === "ready" ? (
            list !== "queue" ? (
              <MailSublist list={list} environmentId={mailbox.environmentId} view={mailbox.view} />
            ) : (
              <MailRows environmentId={mailbox.environmentId} view={mailbox.view} />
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

const queueTimeOf = ({ queuedAt, sentAt }: MailSummary) => queuedAt ?? sentAt;

function useQueueWhileReading(
  environmentId: EnvironmentId,
  view: MailboxView,
  openMailId: string | null,
): {
  readonly mails: ReadonlyArray<MailSummary>;
  readonly keptIcon?: {
    readonly id: MailSummary["id"];
    readonly icon: MailProjectIcon | undefined;
  };
} {
  const chat = useChatInView(environmentId, openMailId);
  const { data, isPending } = useEnvironmentQuery(
    chat === null
      ? null
      : mailboxEnvironment.mail({ environmentId, input: { mailId: chat.mailId } }),
  );
  const current = chat && view.mails.find(({ id }) => id === chat.mailId);
  const late = data && lateAnswerInView(data, chat);
  if (
    data !== null &&
    late &&
    (!current ||
      ((current.status.state === "held" || current.status.state === "closed") &&
        current.status.outcome === "answered"))
  ) {
    const waitingForSignature =
      late.delivery.reached === "not_yet" && late.delivery.waits?.reason === "signed_only";
    return {
      mails: mailQueue([
        ...view.mails,
        {
          ...(current ?? data),
          status: waitingForSignature
            ? { state: "open" }
            : { state: "open", waitingOnAgent: late.at },
        },
      ]),
      ...(current ? {} : { keptIcon: { id: data.id, icon: data.icon } }),
    };
  }
  const base = mailQueue(view.mails);
  const holdingWaiting =
    isPending &&
    chat?.sawWaiting === true &&
    data !== null &&
    data.status.state === "open" &&
    data.status.waitingOnAgent !== undefined;
  if (
    data !== null &&
    (agentClosedInView(data, chat) || holdingWaiting) &&
    !base.some(({ id }) => id === data.id)
  ) {
    return {
      mails: [...base, current ?? data].sort((left, right) =>
        queueTimeOf(right).localeCompare(queueTimeOf(left)),
      ),
      ...(current ? {} : { keptIcon: { id: data.id, icon: data.icon } }),
    };
  }
  return { mails: base };
}

function MailRows({ environmentId, view }: { environmentId: EnvironmentId; view: MailboxView }) {
  const gt = useGT();
  const openMailId = useOpenMailId();
  const { mails, keptIcon } = useQueueWhileReading(environmentId, view, openMailId);
  const rows = mailQueueRows(mails);
  const crowd = mailCrowd(mails);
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
      {rows.length > 0 ? (
        <ul aria-label={gt`Mail waiting for you`} onKeyDown={moveBetweenRows}>
          {rows.map((row) =>
            row.kind === "bundle" ? (
              <li key={`bundle:${row.bundle.id}`}>
                <MailBundleRow
                  bundle={row.bundle}
                  isOpen={row.bundle.mails.some(({ id }) => id === openMailId)}
                />
              </li>
            ) : (
              <li key={row.mail.id}>
                <MailRow
                  mail={row.mail}
                  icon={
                    row.mail.iconId === undefined
                      ? keptIcon?.id === row.mail.id
                        ? keptIcon.icon
                        : null
                      : view.icons[row.mail.iconId]
                  }
                  isOpen={row.mail.id === openMailId}
                />
              </li>
            ),
          )}
        </ul>
      ) : null}
      <MailListLinks environmentId={environmentId} view={view} hasQueue={rows.length > 0} />
    </>
  );
}

export function MailRow({
  mail,
  icon,
  isOpen,
  time,
  action,
}: {
  mail: MailSummary;
  icon: MailProjectIcon | null | undefined;
  isOpen: boolean;
  time?: ReactNode;
  action?: ReactNode;
}) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const beingWritten = mail.status.state === "incoming" && mail.status.waitsFor === "writer";
  return (
    <div
      className={cn(
        "relative grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] rounded-lg px-2 py-1.5",
        isOpen
          ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-sidebar-row-hover",
      )}
    >
      <Link
        to="/mailbox/$mailId"
        params={{ mailId: mail.id }}
        aria-current={isOpen ? "page" : undefined}
        onClick={() => {
          if (isMobile) setOpenMobile(false);
        }}
        className="col-span-2 col-start-1 row-span-2 row-start-1 grid grid-cols-subgrid grid-rows-subgrid outline-hidden after:absolute after:inset-0 after:rounded-lg after:ring-ring focus-visible:after:ring-2 focus-visible:after:ring-inset"
      >
        <span className="col-span-2 flex h-5 min-w-0 items-center gap-2 text-sm">
          <MailIcon icon={icon} origin={mail.origin} />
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
            {time ??
              (beingWritten ? (
                <T>Writing…</T>
              ) : (
                <RelativeTimeLabel timestamp={mailRowTime(mail)} />
              ))}
          </span>
        </span>
        <span className="flex h-4.5 min-w-0 items-center gap-2 ps-6 text-2xs text-sidebar-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{mailAgentName(mail.origin)}</span>
          {action ? null : <MailRowStatus mail={mail} isOpen={isOpen} />}
        </span>
      </Link>
      {action ? (
        <div className="pointer-events-none relative col-start-2 row-start-2 flex h-4.5 items-center ps-2 text-2xs [&>*]:pointer-events-auto">
          {action}
        </div>
      ) : null}
    </div>
  );
}

function MailRowStatus({ mail, isOpen }: { mail: MailSummary; isOpen: boolean }) {
  if (mail.status.state === "open" && mail.status.waitingOnAgent !== undefined) {
    return (
      <span className="max-w-2/3 shrink-0 truncate">
        {isOpen ? <T>With agent</T> : <T>The agent is on it</T>}
      </span>
    );
  }
  if (isAgentClosed(mail.status)) {
    return (
      <span className="max-w-2/3 shrink-0 truncate">
        <T>Closed by agent</T>
      </span>
    );
  }
  return <MailTagBadge mail={mail} />;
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
