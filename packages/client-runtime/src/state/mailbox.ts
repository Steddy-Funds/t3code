import {
  type EnvironmentId,
  mailAgentName,
  type MailboxSettings,
  type MailboxSnapshot,
  type MailClosedPage,
  type MailDetail,
  type MailId,
  mailNeedsAttention,
  type MailOrigin,
  type MailProjectIcon,
  type MailStuck,
  type MailSummary,
  type MailThreadRef,
  type MailWaitingReply,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { signMailReplyBatch } from "../operations/mailSigning.ts";
import { subscribe } from "../rpc/client.ts";
import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

export type MailIcons = Readonly<Record<string, MailProjectIcon | null>>;

export interface MailboxView extends Omit<MailboxSnapshot, "newIcons" | "closedWithWaitingReply"> {
  readonly icons: MailIcons;
}

export const nextMailboxView = (
  known: MailIcons,
  { newIcons, closedWithWaitingReply, ...snapshot }: MailboxSnapshot,
): MailboxView => ({
  ...snapshot,
  mails: closedWithWaitingReply?.length
    ? [...snapshot.mails, ...closedWithWaitingReply]
    : snapshot.mails,
  icons: Object.keys(newIcons).length === 0 ? known : { ...known, ...newIcons },
});

export type MailboxAwayKind = "reconnecting" | "offline";

export const MAILBOX_AWAY_GRACE_MS = 2_000;

export function mailboxReadyAway(
  phase: EnvironmentConnectionPhase,
): { readonly away: MailboxAwayKind | null } | null {
  if (phase === "connected") return { away: null };
  if (phase === "connecting" || phase === "reconnecting") return { away: "reconnecting" };
  if (phase === "offline") return { away: "offline" };
  return null;
}

export interface MailboxAwayTarget {
  readonly environmentId: EnvironmentId;
  readonly away: MailboxAwayKind;
}

export function mailboxAwayTarget(mailbox: {
  readonly state: string;
  readonly environmentId?: EnvironmentId | undefined;
  readonly away?: MailboxAwayKind | null | undefined;
}): MailboxAwayTarget | null {
  return mailbox.state === "ready" &&
    mailbox.environmentId !== undefined &&
    mailbox.away !== undefined &&
    mailbox.away !== null
    ? { environmentId: mailbox.environmentId, away: mailbox.away }
    : null;
}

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

export { mailAgentName };

export const mailMachine = ({ arrivedOver }: MailOrigin): string =>
  arrivedOver.via === "link" ? arrivedOver.linkName : arrivedOver.machine;

export function mailThreads({
  origin: { claimed },
  about,
  userAskedIn,
}: Pick<MailDetail, "origin" | "about" | "userAskedIn">): ReadonlyArray<MailThreadRef> {
  const sender = claimed.thread
    ? [{ ...claimed.thread, environmentId: claimed.environmentId }]
    : [];
  const threads = new Map<string, MailThreadRef>();
  for (const thread of [...sender, ...about, ...(userAskedIn ? [userAskedIn] : [])]) {
    const key = JSON.stringify([thread.environmentId, thread.threadId]);
    const known = threads.get(key);
    if (known?.title === undefined) threads.set(key, thread);
  }
  return [...threads.values()];
}

const mailQueueTime = ({ queuedAt, sentAt }: MailSummary): string => queuedAt ?? sentAt;

const compareInstants = (left: string, right: string): number => {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (!Number.isNaN(leftMs) && !Number.isNaN(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  return left.localeCompare(right);
};

export const replyBringingMailBack = ({ status, waitingReply }: MailSummary) =>
  status.state === "closed" || status.state === "held" ? waitingReply : undefined;

export const mailRowTime = (mail: MailSummary): string => {
  if (mail.status.state === "delayed") return mail.status.until;
  if (mail.status.state === "open" && mail.status.waitingOnAgent !== undefined)
    return mail.status.waitingOnAgent;
  const reply = replyBringingMailBack(mail);
  if (reply) return reply.deliverAt;
  if (mail.status.state === "closed") return mail.status.closedAt;
  return mailQueueTime(mail);
};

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

export type DelayedMailSummary = MailSummary &
  (
    | { readonly status: Extract<MailSummary["status"], { readonly state: "delayed" }> }
    | {
        readonly status: Extract<MailSummary["status"], { readonly state: "held" | "closed" }>;
        readonly waitingReply: MailWaitingReply;
      }
  );

export const isMailDelayed = (mail: MailSummary): mail is DelayedMailSummary =>
  mail.status.state === "delayed" || replyBringingMailBack(mail) !== undefined;

export const mailDelayed = (mails: ReadonlyArray<MailSummary>): ReadonlyArray<DelayedMailSummary> =>
  mails
    .filter(isMailDelayed)
    .sort(
      (left, right) =>
        compareInstants(mailRowTime(left), mailRowTime(right)) ||
        mailQueueTime(right).localeCompare(mailQueueTime(left)) ||
        left.id.localeCompare(right.id),
    );

export const mailDelayedCount = (mails: ReadonlyArray<MailSummary>): number =>
  mails.reduce((count, mail) => count + (isMailDelayed(mail) ? 1 : 0), 0);

export const isMailWaiting = ({ status }: Pick<MailSummary, "status">): boolean =>
  status.state === "open" || status.state === "incoming";

export const isMailWorking = ({ status }: Pick<MailSummary, "status">): boolean =>
  status.state === "open" && status.waitingOnAgent !== undefined;

export const isMailWaitingForUser = ({ status }: Pick<MailSummary, "status">): boolean =>
  status.state === "incoming" || mailNeedsAttention({ status });

export const mailQueue = (mails: ReadonlyArray<MailSummary>): ReadonlyArray<MailSummary> =>
  mails
    .filter(isMailWaitingForUser)
    .sort((left, right) => mailQueueTime(right).localeCompare(mailQueueTime(left)));

export const compareWorkingMails = (
  left: MailSummary,
  right: MailSummary,
  timeOf: (mail: MailSummary) => string = mailRowTime,
): number =>
  compareInstants(timeOf(right), timeOf(left)) ||
  mailQueueTime(right).localeCompare(mailQueueTime(left)) ||
  left.id.localeCompare(right.id);

export const mailWorking = (mails: ReadonlyArray<MailSummary>): ReadonlyArray<MailSummary> =>
  mails.filter(isMailWorking).sort((left, right) => compareWorkingMails(left, right));

export function mailToOpenNext(
  queue: ReadonlyArray<MailSummary>,
  from: MailSummary,
): MailSummary | null {
  const others = queue.filter(
    (mail) => mail.id !== from.id && (mail.status.state === "incoming" || mailNeedsAttention(mail)),
  );
  const older = others.find((mail) => mailQueueTime(mail) < mailQueueTime(from));
  return older ?? others.at(-1) ?? null;
}

export function mailToOpenNextFrom(
  mails: ReadonlyArray<MailSummary>,
  from: MailSummary,
): MailSummary | null {
  if (from.status.state === "closed") return null;
  if (isMailDelayed(from)) {
    const ordered = mailDelayed([...mails.filter(({ id }) => id !== from.id), from]);
    const index = ordered.findIndex(({ id }) => id === from.id);
    return ordered[index + 1] ?? ordered[index - 1] ?? null;
  }
  return mailToOpenNext(mailQueue(mails), from);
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
  const counted = queue.filter(mailNeedsAttention);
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
        onSome: ({ mails, closedRevision }) => {
          const revision = mails.find(({ id }) => id === mailId)?.revision;
          return revision === undefined ? `closed:${closedRevision}` : `open:${revision}`;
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
    logo: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mailbox:logo",
      tag: WS_METHODS.mailboxLogo,
    }),
    signReplies: createEnvironmentCommand(runtime, {
      label: "environment-command:mailbox:sign-replies",
      execute: signMailReplyBatch,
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
    draftVerdict: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:draft-verdict",
      tag: WS_METHODS.mailboxDraftVerdict,
    }),
    delay: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mailbox:delay",
      tag: WS_METHODS.mailboxDelay,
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
