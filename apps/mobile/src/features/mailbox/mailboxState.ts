import { useAtomValue } from "@effect/atom-react";
import {
  chosenMailbox,
  createMailboxEnvironmentAtoms,
  type MailboxAwayKind,
  type MailboxMachine,
  mailboxReadyAway,
  type MailboxView,
  type StuckMail,
} from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";

export const mailboxEnvironment = createMailboxEnvironmentAtoms(connectionAtomRuntime);

export interface ConnectedMailboxMachine extends MailboxMachine {
  readonly connected: boolean;
}

export const mailboxMachinesAtom = Atom.make((get): ReadonlyArray<ConnectedMailboxMachine> =>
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
).pipe(Atom.withLabel("mobile-mailbox:machines"));

const primaryMailboxCandidateAtom = Atom.make((get): EnvironmentId | null => {
  const machines = get(mailboxMachinesAtom);
  return (
    machines.find((machine) => machine.connected)?.environmentId ??
    machines[0]?.environmentId ??
    null
  );
}).pipe(Atom.withLabel("mobile-mailbox:primary-candidate"));

const mailboxEnvironmentIdAtom = Atom.make((get) =>
  chosenMailbox(get(mailboxMachinesAtom), get(primaryMailboxCandidateAtom)),
).pipe(Atom.withLabel("mobile-mailbox:environment-id"));

const NOTHING_STUCK: ReadonlyArray<StuckMail> = [];

const stuckMailAtom = Atom.make((get) => {
  const connected = get(mailboxMachinesAtom).filter((machine) => machine.connected);
  return connected.length === 0
    ? NOTHING_STUCK
    : get(mailboxEnvironment.stuckAcross(connected.map(({ environmentId }) => environmentId)));
}).pipe(Atom.withLabel("mobile-mailbox:stuck"));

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
      readonly away: MailboxAwayKind | null;
      readonly view: MailboxView;
    };

export const mailboxStateAtom = Atom.make((get): MailboxState => {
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
  const ready = view !== null ? mailboxReadyAway(phase) : null;
  if (view !== null && ready !== null) {
    return { state: "ready", environmentId, name, away: ready.away, view };
  }
  if (phase === "connected" && AsyncResult.isFailure(live) && !live.waiting) {
    return { state: "failed", environmentId, name };
  }
  return phase === "connected" || phase === "connecting"
    ? { state: "loading" }
    : { state: "unreachable", environmentId, name, inThisApp: true };
}).pipe(Atom.withLabel("mobile-mailbox:state"));

export const waitingMailCountAtom = Atom.make((get) => {
  const mailbox = get(mailboxStateAtom);
  return mailbox.state === "ready" ? mailbox.view.counts.open : 0;
}).pipe(Atom.withLabel("mobile-mailbox:waiting-count"));

export const mailboxSupportsDelayAtom = Atom.make((get) => {
  const mailbox = get(mailboxStateAtom);
  if (mailbox.state !== "ready") return false;
  return (
    get(serverEnvironment.configValueAtom(mailbox.environmentId))?.environment.capabilities
      .mailboxDelay === true
  );
}).pipe(Atom.withLabel("mobile-mailbox:supports-delay"));

export const useMailboxState = () => useAtomValue(mailboxStateAtom);

export const useMailboxSupportsDelay = () => useAtomValue(mailboxSupportsDelayAtom);

export const useWaitingMailCount = () => useAtomValue(waitingMailCountAtom);

export const useStuckMail = () => useAtomValue(stuckMailAtom);

export const useMailboxEnvironmentId = () => useAtomValue(mailboxEnvironmentIdAtom);
