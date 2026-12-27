import { useAtomValue } from "@effect/atom-react";
import {
  chosenMailbox,
  createMailboxEnvironmentAtoms,
  type MailboxMachine,
  type MailboxView,
  type StuckMail,
} from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { canShowMailPushSetting } from "../mailboxPush";
import { environmentPresentations, useEnvironmentPresentation } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";

export const mailboxEnvironment = createMailboxEnvironmentAtoms(connectionAtomRuntime);

export interface ConnectedMailboxMachine extends MailboxMachine {
  readonly connected: boolean;
  readonly canScreen: boolean;
  readonly canPush: boolean;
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
              canScreen: serverConfig.environment.capabilities.mailboxScreening === true,
              canPush: serverConfig.environment.capabilities.mailboxPush === true,
            },
          ]
        : [],
  ),
).pipe(Atom.withLabel("web-mailbox:machines"));

export const mailboxEnvironmentIdAtom = Atom.make((get) =>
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

export const useMailboxState = () => useAtomValue(mailboxStateAtom);

export const useWaitingMailCount = () => useAtomValue(waitingMailCountAtom);

export const useMailboxMachines = () => useAtomValue(mailboxMachinesAtom);

const canChooseMailboxAtom = Atom.make((get) => {
  const machines = get(mailboxMachinesAtom);
  const chosen = get(mailboxEnvironmentIdAtom);
  return machines.some(({ environmentId }) => environmentId !== chosen);
}).pipe(Atom.withLabel("web-mailbox:can-choose"));

export const useCanChooseMailbox = () => useAtomValue(canChooseMailboxAtom);

const canScreenMailboxAtom = Atom.make((get) => {
  const chosen = get(mailboxEnvironmentIdAtom);
  return (
    chosen !== null &&
    get(mailboxMachinesAtom).some(
      ({ environmentId, canScreen }) => environmentId === chosen && canScreen,
    )
  );
}).pipe(Atom.withLabel("web-mailbox:can-screen"));

export const useCanScreenMailbox = () => useAtomValue(canScreenMailboxAtom);

const canPushMailboxAtom = Atom.make((get) => {
  const state = get(mailboxStateAtom);
  if (state.state === "ready" && state.view.notifications?.devices.some((device) => device.enabled))
    return false;
  const chosen = get(mailboxEnvironmentIdAtom);
  return (
    chosen !== null &&
    get(mailboxMachinesAtom).some(
      ({ environmentId, canPush }) => environmentId === chosen && canPush,
    )
  );
}).pipe(Atom.withLabel("web-mailbox:can-push"));

export const useCanNotifyMailbox = () =>
  useAtomValue(canPushMailboxAtom) && canShowMailPushSetting();

export const useMailboxEnvironmentId = () => useAtomValue(mailboxEnvironmentIdAtom);

export const useStuckMail = () => useAtomValue(stuckMailAtom);

export const useMailboxSupportsDelay = (environmentId: EnvironmentId | null): boolean =>
  useEnvironmentPresentation(environmentId).presentation?.serverConfig?.environment.capabilities
    .mailboxDelay === true;

export const useCanDelayMail = (environmentId: EnvironmentId): boolean => {
  const supportsDelay = useMailboxSupportsDelay(environmentId);
  const hasPermission = useAtomValue(mailboxEnvironment.delay.permissionAtom(environmentId));
  return supportsDelay && hasPermission;
};
