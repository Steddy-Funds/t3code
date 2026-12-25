import {
  type EnvironmentId,
  type MailboxSettings,
  type MailboxSnapshot,
  type MailOrigin,
  type MailProjectIcon,
  type MailStuck,
  type MailSummary,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import { createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";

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

export const mailAgentName = ({
  claimed: { thread, client, model, machine },
}: MailOrigin): string => thread?.title ?? client ?? model ?? machine;

export const mailQueueTime = ({ queuedAt, sentAt }: MailSummary): string => queuedAt ?? sentAt;

export const isMailWaiting = ({ status }: MailSummary): boolean =>
  status.state === "open" || status.state === "incoming";

export const mailQueue = (mails: ReadonlyArray<MailSummary>): ReadonlyArray<MailSummary> =>
  mails
    .filter(isMailWaiting)
    .sort((left, right) => mailQueueTime(right).localeCompare(mailQueueTime(left)));

export type MailTag =
  | { readonly kind: "amount"; readonly amount: string }
  | { readonly kind: "external" }
  | { readonly kind: "pictures"; readonly count: number }
  | { readonly kind: "questions"; readonly count: number };

export function mailTag(mail: MailSummary): MailTag | null {
  if (mail.amount !== undefined) return { kind: "amount", amount: mail.amount };
  if (mail.origin.claimed.origin === "external") return { kind: "external" };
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
  return {
    mailbox,
    stuckAcross: (environmentIds: ReadonlyArray<EnvironmentId>) =>
      stuckAcross(JSON.stringify(environmentIds)),
  };
}
