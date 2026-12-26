import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  chosenMailbox,
  createMailboxEnvironmentAtoms,
  type MailboxMachine,
  type MailboxView,
  type RootThreadMailboxSummary,
  rootThreadsWithPendingMail,
  type StuckMail,
  threadMailQueue,
  threadMailsOf,
  threadWaitingMailCount,
} from "@t3tools/client-runtime/state/mailbox";
import {
  type EnvironmentId,
  type MailSummary,
  resolveMailboxRootFromLookup,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentThreadShells } from "./threads";

export const mailboxEnvironment = createMailboxEnvironmentAtoms(connectionAtomRuntime);

export interface ConnectedMailboxMachine extends MailboxMachine {
  readonly connected: boolean;
}

const mailboxMachinesAtom = Atom.make((get): ReadonlyArray<ConnectedMailboxMachine> =>
  [...get(environmentPresentations.presentationsAtom)].flatMap(
    ([environmentId, { entry, connection, serverConfig }]) =>
      serverConfig?.environment.capabilities.mailbox === true
        ? [
            {
              environmentId,
              label: entry.target.label,
              settings: serverConfig.settings.mailbox,
              connected: connection.phase === "connected",
            },
          ]
        : [],
  ),
).pipe(Atom.withLabel("web-mailbox:machines"));

const mailboxEnvironmentIdAtom = Atom.make((get) =>
  chosenMailbox(get(mailboxMachinesAtom), get(primaryEnvironmentIdAtom)),
).pipe(Atom.withLabel("web-mailbox:environment-id"));

const NOTHING_STUCK: ReadonlyArray<StuckMail> = [];

const stuckMailAtom = Atom.make((get) => {
  const connected = get(mailboxMachinesAtom).filter((machine) => machine.connected);
  return connected.length === 0
    ? NOTHING_STUCK
    : get(mailboxEnvironment.stuckAcross(connected.map(({ environmentId }) => environmentId)));
}).pipe(Atom.withLabel("web-mailbox:stuck"));

export type MailboxState =
  | { readonly state: "loading" }
  | { readonly state: "too_old"; readonly name: string | null }
  | { readonly state: "failed"; readonly environmentId: EnvironmentId; readonly name: string }
  | {
      readonly state: "unreachable";
      readonly environmentId: EnvironmentId;
      readonly name: string | null;
      readonly inThisApp: boolean;
    }
  | {
      readonly state: "ready";
      readonly environmentId: EnvironmentId;
      readonly name: string;
      readonly away: "reconnecting" | "offline" | null;
      readonly view: MailboxView;
    };

const mailboxStateAtom = Atom.make((get): MailboxState => {
  if (!get(environmentCatalog.catalogValueAtom).isReady) return { state: "loading" };
  const presentations = get(environmentPresentations.presentationsAtom);
  const environmentId = get(mailboxEnvironmentIdAtom);
  if (environmentId === null) {
    const settling = [...presentations.values()].some(
      ({ connection, serverConfig }) =>
        connection.phase === "connecting" ||
        (connection.phase === "connected" && serverConfig === null),
    );
    return settling ? { state: "loading" } : { state: "too_old", name: null };
  }
  const machine = presentations.get(environmentId);
  if (machine === undefined) {
    const stuck = get(stuckMailAtom).find(({ mailbox }) => mailbox === environmentId);
    return {
      state: "unreachable",
      environmentId,
      name: stuck?.mailboxName ?? null,
      inThisApp: false,
    };
  }
  const { entry, connection, serverConfig } = machine;
  const name = entry.target.label;
  if (serverConfig !== null && serverConfig.environment.capabilities.mailbox !== true) {
    return { state: "too_old", name };
  }
  const { phase } = connection;
  const live = get(mailboxEnvironment.mailbox(environmentId));
  const view = Option.getOrNull(AsyncResult.value(live));
  if (view !== null) {
    if (phase === "connected") return { state: "ready", environmentId, name, away: null, view };
    if (phase === "connecting" || phase === "reconnecting") {
      return { state: "ready", environmentId, name, away: "reconnecting", view };
    }
    if (phase === "offline") {
      return { state: "ready", environmentId, name, away: "offline", view };
    }
  }
  if (phase === "connected" && AsyncResult.isFailure(live) && !live.waiting) {
    return { state: "failed", environmentId, name };
  }
  return phase === "connected" || phase === "connecting"
    ? { state: "loading" }
    : { state: "unreachable", environmentId, name, inThisApp: true };
}).pipe(Atom.withLabel("web-mailbox:state"));

const waitingMailCountAtom = Atom.make((get) => {
  const mailbox = get(mailboxStateAtom);
  return mailbox.state === "ready" ? mailbox.view.counts.open : 0;
}).pipe(Atom.withLabel("web-mailbox:waiting-count"));

const NO_THREAD_MAILS: ReadonlyArray<MailSummary> = [];
const NO_ROOT_THREADS_WITH_MAIL: ReadonlyArray<RootThreadMailboxSummary> = [];

const threadMailQueueAtomFamily = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return Atom.make((get): ReadonlyArray<MailSummary> => {
    const mailbox = get(mailboxStateAtom);
    if (mailbox.state !== "ready" || ref === null) return NO_THREAD_MAILS;
    return threadMailQueue(threadMailsOf(mailbox.view), ref);
  }).pipe(Atom.withLabel(`web-mailbox:thread-queue:${threadKey}`));
});

const EMPTY_THREAD_QUEUE_ATOM = Atom.make<ReadonlyArray<MailSummary>>(NO_THREAD_MAILS).pipe(
  Atom.withLabel("web-mailbox:thread-queue:empty"),
);

const threadWaitingMailCountAtomFamily = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return Atom.make((get): number => {
    const mailbox = get(mailboxStateAtom);
    if (mailbox.state !== "ready" || ref === null) return 0;
    return threadWaitingMailCount(threadMailsOf(mailbox.view), ref);
  }).pipe(Atom.withLabel(`web-mailbox:thread-waiting-count:${threadKey}`));
});

const ZERO_COUNT_ATOM = Atom.make<number>(0).pipe(
  Atom.withLabel("web-mailbox:thread-waiting:zero"),
);

const mailboxRootThreadRefAtomFamily = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return Atom.make((get): ScopedThreadRef | null => {
    if (ref === null) return null;
    const resolved = resolveMailboxRootFromLookup(ref.threadId, (id) =>
      get(environmentThreadShells.quietThreadShellAtom(scopeThreadRef(ref.environmentId, id))),
    );
    return scopeThreadRef(ref.environmentId, resolved?.id ?? ref.threadId);
  }).pipe(
    Atom.withEquality<ScopedThreadRef | null>(
      (left, right) =>
        left?.environmentId === right?.environmentId && left?.threadId === right?.threadId,
    ),
    Atom.withLabel(`web-mailbox:root-thread-ref:${threadKey}`),
  );
});

const rootThreadsWithPendingMailAtom = Atom.make((get): ReadonlyArray<RootThreadMailboxSummary> => {
  const mailbox = get(mailboxStateAtom);
  if (mailbox.state !== "ready") return NO_ROOT_THREADS_WITH_MAIL;
  return rootThreadsWithPendingMail(threadMailsOf(mailbox.view));
}).pipe(Atom.withLabel("web-mailbox:root-threads-with-mail"));

export const useMailboxState = () => useAtomValue(mailboxStateAtom);

export const useMailboxRootThreadRef = (threadRef: ScopedThreadRef): ScopedThreadRef =>
  useAtomValue(mailboxRootThreadRefAtomFamily(scopedThreadKey(threadRef))) ?? threadRef;

export const useWaitingMailCount = () => useAtomValue(waitingMailCountAtom);

export const useThreadMailQueue = (rootThread: ScopedThreadRef | null) =>
  useAtomValue(
    rootThread === null
      ? EMPTY_THREAD_QUEUE_ATOM
      : threadMailQueueAtomFamily(scopedThreadKey(rootThread)),
  );

export const useThreadWaitingMailCount = (rootThread: ScopedThreadRef | null) =>
  useAtomValue(
    rootThread === null
      ? ZERO_COUNT_ATOM
      : threadWaitingMailCountAtomFamily(scopedThreadKey(rootThread)),
  );

export const useRootThreadsWithPendingMail = () => useAtomValue(rootThreadsWithPendingMailAtom);

export const useMailboxMachines = () => useAtomValue(mailboxMachinesAtom);

const canChooseMailboxAtom = Atom.make((get) => {
  const machines = get(mailboxMachinesAtom);
  const chosen = get(mailboxEnvironmentIdAtom);
  return machines.some(({ environmentId }) => environmentId !== chosen);
}).pipe(Atom.withLabel("web-mailbox:can-choose"));

export const useCanChooseMailbox = () => useAtomValue(canChooseMailboxAtom);

export const useMailboxEnvironmentId = () => useAtomValue(mailboxEnvironmentIdAtom);

export const useStuckMail = () => useAtomValue(stuckMailAtom);
