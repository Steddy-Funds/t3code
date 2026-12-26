import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";

const mailAndSettleArmsAtom = Atom.make<Readonly<Record<string, number>>>({}).pipe(Atom.keepAlive);

export function armMailAndSettle(threadKey: string): void {
  appAtomRegistry.set(mailAndSettleArmsAtom, {
    ...appAtomRegistry.get(mailAndSettleArmsAtom),
    [threadKey]: Date.now(),
  });
}

export function disarmMailAndSettle(threadKey: string, arm?: number): void {
  const current = appAtomRegistry.get(mailAndSettleArmsAtom);
  if (current[threadKey] === undefined || (arm !== undefined && current[threadKey] !== arm)) return;
  const { [threadKey]: _removed, ...rest } = current;
  appAtomRegistry.set(mailAndSettleArmsAtom, rest);
}

export function toggleMailAndSettle(threadKey: string): boolean {
  if (readMailAndSettleArm(threadKey) !== undefined) {
    disarmMailAndSettle(threadKey);
    return false;
  }
  armMailAndSettle(threadKey);
  return true;
}

export function readMailAndSettleArm(threadKey: string): number | undefined {
  return appAtomRegistry.get(mailAndSettleArmsAtom)[threadKey];
}

export function useMailAndSettleArmed(threadKey: string | null): boolean {
  const arms = useAtomValue(mailAndSettleArmsAtom);
  return threadKey !== null && arms[threadKey] !== undefined;
}
