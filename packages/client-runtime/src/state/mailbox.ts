import {
  type EnvironmentId,
  type MailboxSettings,
  type MailboxSnapshot,
  type MailClosedPage,
  type MailDetail,
  type MailId,
  type MailOrigin,
  type MailProjectIcon,
  type MailScope,
  type MailStuck,
  type MailSummary,
  type MailThreadRef,
  type ScopedThreadRef,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

export type MailIcons = Readonly<Record<string, MailProjectIcon | null>>;

export interface MailboxView extends Omit<MailboxSnapshot, "newIcons"> {
  readonly icons: MailIcons;
}

export const nextMailboxView = (
  known: MailIcons,
  { newIcons, ...snapshot }: MailboxSnapshot,
): MailboxView => ({
  ...snapshot,
  icons: Object.keys(newIcons).length === 0 ? known : { ...known, ...newIcons },
});

export interface MailboxMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: MailboxSettings;
}

const mailboxOf = ({ environmentId, settings }: MailboxMachine) =>
  settings.environmentId ?? environmentId;

export function chosenMailbox(
  machines: ReadonlyArray<MailboxMachine>,
  primaryEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  const primary = machines.find(({ environmentId }) => environmentId === primaryEnvironmentId);
  const named = [...(primary ? [primary] : []), ...machines].find(
    ({ settings }) => settings.environmentId !== null,
  );
  const holder = named ?? primary ?? machines[0];
  return holder === undefined ? null : mailboxOf(holder);
}

export const machinesWithAnotherMailbox = (
  machines: ReadonlyArray<MailboxMachine>,
  mailbox: EnvironmentId,
): ReadonlyArray<MailboxMachine> => machines.filter((machine) => mailboxOf(machine) !== mailbox);

export const machinesToTell = (
  machines: ReadonlyArray<MailboxMachine>,
  mailbox: EnvironmentId,
): ReadonlyArray<MailboxMachine> =>
  machines.filter(({ settings }) => settings.environmentId !== mailbox);

export const mailAgentName = ({
  claimed: { thread, client, model, machine },
}: MailOrigin): string => thread?.title ?? client ?? model ?? machine;

export const mailMachine = ({ arrivedOver }: MailOrigin): string =>
  arrivedOver.via === "link" ? arrivedOver.linkName : arrivedOver.machine;

export function mailThreads({
  origin: { claimed },
  about,
  userAskedIn,
  rootThread,
}: Pick<
  MailDetail,
  "origin" | "about" | "userAskedIn" | "rootThread"
>): ReadonlyArray<MailThreadRef> {
  const sender = claimed.thread
    ? [{ ...claimed.thread, environmentId: claimed.environmentId }]
    : [];
  const threads = new Map<string, MailThreadRef>();
  for (const thread of [
    ...sender,
    ...(rootThread ? [rootThread] : []),
    ...about,
    ...(userAskedIn ? [userAskedIn] : []),
  ]) {
    const key = JSON.stringify([thread.environmentId, thread.threadId]);
    const known = threads.get(key);
    if (known?.title === undefined) threads.set(key, thread);
  }
  return [...threads.values()];
}

const mailQueueTime = ({ queuedAt, sentAt }: MailSummary): string => queuedAt ?? sentAt;

export const mailRowTime = (mail: MailSummary): string =>
  mail.status.state === "closed" ? mail.status.closedAt : mailQueueTime(mail);

export interface ClosedMailList {
  readonly mails: ReadonlyArray<MailSummary>;
  readonly icons: MailIcons;
  readonly nextCursor: string | null;
}

export function mergeClosedMailPages(pages: ReadonlyArray<MailClosedPage>): ClosedMailList {
  const seen = new Set<MailId>();
  const mails: Array<MailSummary> = [];
  const icons: Record<string, MailProjectIcon | null> = {};
  for (const page of pages) {
    Object.assign(icons, page.icons);
    for (const mail of page.mails) {
      if (seen.has(mail.id)) continue;
      seen.add(mail.id);
      mails.push(mail);
    }
  }
  return {
    mails,
    icons,
    nextCursor: pages.at(-1)?.nextCursor ?? null,
  };
}

const mailScopeOf = (mail: Pick<MailSummary, "scope">): MailScope => mail.scope ?? "global";

export const isEscalatedMail = (mail: Pick<MailSummary, "scope" | "escalation">): boolean =>
  mailScopeOf(mail) === "global" && mail.escalation !== undefined;

export const mailRootThread = (
  mail: Pick<MailSummary, "rootThread" | "origin">,
): MailThreadRef | null =>
  mail.rootThread ??
  (mail.origin.claimed.origin === "internal" && mail.origin.claimed.thread !== undefined
    ? { environmentId: mail.origin.claimed.environmentId, ...mail.origin.claimed.thread }
    : null);

export const threadMailsOf = (
  view: Pick<MailboxSnapshot, "threadMails">,
): ReadonlyArray<MailSummary> => view.threadMails ?? [];

export const isMailWaiting = ({ status }: MailSummary): boolean =>
  status.state === "open" || status.state === "incoming";

export const mailQueue = (mails: ReadonlyArray<MailSummary>): ReadonlyArray<MailSummary> =>
  mails
    .filter((mail) => isMailWaiting(mail) && mailScopeOf(mail) === "global")
    .sort((left, right) => mailQueueTime(right).localeCompare(mailQueueTime(left)));

export const threadMailQueue = (
  threadMails: ReadonlyArray<MailSummary>,
  rootThread: ScopedThreadRef,
): ReadonlyArray<MailSummary> =>
  threadMails
    .filter(
      (mail) =>
        isMailWaiting(mail) &&
        mailScopeOf(mail) === "thread" &&
        mail.rootThread?.environmentId === rootThread.environmentId &&
        mail.rootThread.threadId === rootThread.threadId,
    )
    .sort((left, right) => mailQueueTime(right).localeCompare(mailQueueTime(left)));

export const threadWaitingMailCount = (
  threadMails: ReadonlyArray<MailSummary>,
  rootThread: ScopedThreadRef,
): number =>
  threadMailQueue(threadMails, rootThread).filter(({ status }) => status.state === "open").length;

export interface RootThreadMailboxSummary {
  readonly rootThread: MailThreadRef;
  readonly openCount: number;
  readonly incomingCount: number;
  readonly latestAt: string;
  readonly latestMailId: MailId;
}

export function rootThreadsWithPendingMail(
  threadMails: ReadonlyArray<MailSummary>,
): ReadonlyArray<RootThreadMailboxSummary> {
  const groups = new Map<
    string,
    {
      rootThread: MailThreadRef;
      openCount: number;
      incomingCount: number;
      latestAt: string;
      latestMailId: MailId;
    }
  >();
  for (const mail of threadMails) {
    if (!isMailWaiting(mail) || mailScopeOf(mail) !== "thread" || mail.rootThread === undefined) {
      continue;
    }
    const key = JSON.stringify([mail.rootThread.environmentId, mail.rootThread.threadId]);
    const time = mailQueueTime(mail);
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, {
        rootThread: mail.rootThread,
        openCount: mail.status.state === "open" ? 1 : 0,
        incomingCount: mail.status.state === "incoming" ? 1 : 0,
        latestAt: time,
        latestMailId: mail.id,
      });
      continue;
    }
    if (existing.rootThread.title === undefined && mail.rootThread.title !== undefined) {
      existing.rootThread = mail.rootThread;
    }
    if (mail.status.state === "open") existing.openCount += 1;
    else existing.incomingCount += 1;
    if (time.localeCompare(existing.latestAt) > 0) {
      existing.latestAt = time;
      existing.latestMailId = mail.id;
    }
  }
  return [...groups.values()].sort((left, right) => right.latestAt.localeCompare(left.latestAt));
}

export function mailToOpenNext(
  queue: ReadonlyArray<MailSummary>,
  from: MailSummary,
): MailSummary | null {
  const others = queue.filter(({ id }) => id !== from.id);
  const older = others.find((mail) => mailQueueTime(mail) < mailQueueTime(from));
  return older ?? others.at(-1) ?? null;
}

export type MailTag =
  | { readonly kind: "amount"; readonly amount: string }
  | { readonly kind: "external" }
  | { readonly kind: "fix" }
  | { readonly kind: "pictures"; readonly count: number }
  | { readonly kind: "questions"; readonly count: number };

export function mailTag(mail: MailSummary): MailTag | null {
  if (mail.amount !== undefined) return { kind: "amount", amount: mail.amount };
  if (mail.origin.claimed.origin === "external") return { kind: "external" };
  if (mail.kind === "went_wrong") return { kind: "fix" };
  if (mail.kind === "gallery" && mail.fileCount > 0) {
    return { kind: "pictures", count: mail.fileCount };
  }
  return mail.questionCount > 1 ? { kind: "questions", count: mail.questionCount } : null;
}

const CROWDED_QUEUE = 20;

export interface MailCrowd {
  readonly waiting: number;
  readonly busiest: { readonly name: string; readonly count: number } | null;
}

export function mailCrowd(queue: ReadonlyArray<MailSummary>): MailCrowd | null {
  const counted = queue.filter(({ status }) => status.state === "open");
  if (counted.length < CROWDED_QUEUE) return null;
  const byAgent = new Map<string, number>();
  for (const { origin } of counted) {
    const name = mailAgentName(origin);
    byAgent.set(name, (byAgent.get(name) ?? 0) + 1);
  }
  const [name, count] = [...byAgent].reduce((most, next) => (next[1] > most[1] ? next : most));
  return {
    waiting: counted.length,
    busiest: count * 4 >= counted.length ? { name, count } : null,
  };
}

export interface StuckMail extends MailStuck {
  readonly environmentId: EnvironmentId;
}

export function createMailboxEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const live = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:mailbox:live",
    subscribe: (_: Record<string, never>) =>
      subscribe(WS_METHODS.mailboxSubscribe, {}).pipe(
        Stream.mapAccum(
          (): MailIcons => ({}),
          (icons, snapshot) => {
            const view = nextMailboxView(icons, snapshot);
            return [view.icons, [view]] as const;
          },
        ),
      ),
  });
  const mailbox = (environmentId: EnvironmentId) => live({ environmentId, input: {} });
  const stuckAcross = Atom.family((environmentIdsKey: string) => {
    const environmentIds = JSON.parse(environmentIdsKey) as ReadonlyArray<EnvironmentId>;
    return Atom.make((get): ReadonlyArray<StuckMail> =>
      environmentIds.flatMap((environmentId) =>
        Option.match(AsyncResult.value(get(mailbox(environmentId))), {
          onNone: () => [],
          onSome: ({ stuck }) => stuck.map((entry) => ({ ...entry, environmentId })),
        }),
      ),
    ).pipe(Atom.withLabel(`environment-data:mailbox:stuck:${environmentIdsKey}`));
  });
  const revisionOf = Atom.family((key: string) => {
    const [environmentId, mailId] = JSON.parse(key) as [EnvironmentId, MailId];
    return Atom.make((get) =>
      Option.match(AsyncResult.value(get(mailbox(environmentId))), {
        onNone: () => null,
        onSome: ({ mails, threadMails, closedRevision }) => {
          const all = [...mails, ...(threadMails ?? [])];
          const match = all.find(({ id }) => id === mailId);
          return match === undefined
            ? `closed:${closedRevision}`
            : `open:${match.scope ?? "global"}:${match.revision}`;
        },
      }),
    ).pipe(Atom.withLabel(`environment-data:mailbox:revision:${key}`));
  });
  const closedRevisionOf = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.match(AsyncResult.value(get(mailbox(environmentId))), {
        onNone: () => null,
        onSome: ({ closedRevision }) => closedRevision,
      }),
    ).pipe(Atom.withLabel(`environment-data:mailbox:closed-revision:${environmentId}`)),
  );
  return {
    mailbox,
    closed: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mailbox:closed",
      tag: WS_METHODS.mailboxClosed,
      refreshTrigger: ({ environmentId }) => closedRevisionOf(environmentId),
    }),
    forThread: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mailbox:for-thread",
      tag: WS_METHODS.mailboxForThread,
    }),
    setScope: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:set-scope",
      tag: WS_METHODS.mailboxSetScope,
    }),
    mail: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mailbox:mail",
      tag: WS_METHODS.mailboxGet,
      refreshTrigger: ({ environmentId, input }) =>
        revisionOf(JSON.stringify([environmentId, input.mailId])),
    }),
    readMail: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:read-mail",
      tag: WS_METHODS.mailboxGet,
    }),
    guidelines: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mailbox:guidelines",
      tag: WS_METHODS.mailboxGuidelines,
    }),
    reply: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:reply",
      tag: WS_METHODS.mailboxReply,
    }),
    done: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:done",
      tag: WS_METHODS.mailboxDone,
    }),
    undo: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:undo",
      tag: WS_METHODS.mailboxUndo,
    }),
    saveDraft: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:save-draft",
      tag: WS_METHODS.mailboxSaveDraft,
    }),
    addFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:add-file",
      tag: WS_METHODS.mailboxAddFile,
    }),
    opened: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:opened",
      tag: WS_METHODS.mailboxOpened,
    }),
    left: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:left",
      tag: WS_METHODS.mailboxLeft,
    }),
    stuckAcross: (environmentIds: ReadonlyArray<EnvironmentId>) =>
      stuckAcross(JSON.stringify(environmentIds)),
  };
}
