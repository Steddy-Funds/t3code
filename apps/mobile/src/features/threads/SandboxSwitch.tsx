import { useAtomValue } from "@effect/atom-react";
import { computeErrorMessage, savedAtLabel } from "@t3tools/client-runtime/state/compute";
import { computeSwitchCost, computeSwitchNote } from "@t3tools/client-runtime/state/compute-start";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeBindingStatus,
  ComputeSwitchInput,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { computeEnvironment, computeReturnAtom, computeSwitchAtom } from "../../state/compute";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";

interface SwitchProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
}

function useMachineName(environmentId: EnvironmentId) {
  const gt = useGT();
  return (
    useAtomValue(environmentIdentitiesAtom).find((known) => known.environmentId === environmentId)
      ?.label ?? gt`This machine`
  );
}

function useSwitch({ threadRef: { environmentId, threadId }, status: { revision } }: SwitchProps) {
  const m = useMessages();
  const allowed = useAtomValue(computeSwitchAtom(environmentId));
  const change = useAtomCommand(computeEnvironment.switch, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const switchTo = async (
    to: ComputeSwitchInput["to"],
    options: Pick<ComputeSwitchInput, "withChildren"> = {},
  ) => {
    setPending(true);
    setError(null);
    const result = await change({
      environmentId,
      input: { threadId, bindingRevision: revision, to, ...options },
    });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(computeErrorMessage(squashAtomCommandFailure(result), m));
  };
  return { allowed, pending, error, switchTo };
}

/**
 * A thread that works on the machine, not in its sandbox, or that changes between them, and the way
 * back. Nothing on any other thread.
 */
export function SandboxSwitch({ threadRef, status }: SwitchProps) {
  const gt = useGT();
  const m = useMessages();
  const machine = useMachineName(threadRef.environmentId);
  const { allowed, pending, error, switchTo } = useSwitch({ threadRef, status });
  const note = computeSwitchNote(status, machine, savedAtLabel, m);
  if (note === null) return null;
  const { switching } = status;
  const held = switching?.problem?.reason === "children";
  return (
    <View accessibilityLiveRegion="polite" className="gap-0.5 pb-1">
      <View className="flex-row items-center gap-2">
        <SymbolView
          name={note.kind === "machine" ? "desktopcomputer" : "server.rack"}
          size={12}
          tintColorClassName={
            note.kind === "waiting" ? "accent-foreground-muted" : "accent-warning-foreground"
          }
        />
        <Text className="min-w-0 flex-1 text-xs text-foreground">{note.title}</Text>
      </View>
      <Text className="pl-5 text-xs text-foreground-muted">{note.detail}</Text>
      {error ? <Text className="pl-5 text-xs text-danger-foreground">{error}</Text> : null}
      {allowed ? (
        <View className="flex-row flex-wrap">
          {switching?.problem ? (
            <Button
              label={held ? gt`Switch anyway` : gt`Try again`}
              tone="text"
              size="compact"
              disabled={pending}
              onPress={() => void switchTo(switching.to, held ? { withChildren: true } : {})}
            />
          ) : null}
          {switching || !status.oneWay ? (
            <Button
              label={
                !switching ? gt`Back to a sandbox` : switching.problem ? gt`Dismiss` : gt`Cancel`
              }
              tone="text"
              size="compact"
              disabled={pending}
              onPress={() => void switchTo(switching ? null : "sandbox")}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** For a sandbox that ended and that T3 Code doesn’t replace by itself, since a person made it. */
export function StartSandboxAgain({ threadRef, status }: SwitchProps) {
  const gt = useGT();
  const { allowed, pending, error, switchTo } = useSwitch({ threadRef, status });
  const startsAgain = useAtomValue(computeReturnAtom(threadRef.environmentId));
  const asked = status.switching?.to === "sandbox";
  if (!allowed || !startsAgain || status.connection !== "stopped") return null;
  if (!asked && (status.continues || status.cannotContinue)) return null;
  return (
    <View className="gap-0.5">
      {error ? <Text className="text-xs text-danger-foreground">{error}</Text> : null}
      <View className="-ml-5 flex-row">
        <Button
          label={asked ? gt`Cancel` : gt`Start again`}
          tone="text"
          size="compact"
          disabled={pending}
          onPress={() => void switchTo(asked ? null : "sandbox")}
        />
      </View>
    </View>
  );
}

/** Takes a thread out of its sandbox with its next message. */
export function SwitchToMachine({ threadRef, status }: SwitchProps) {
  const gt = useGT();
  const m = useMessages();
  const machine = useMachineName(threadRef.environmentId);
  const { allowed, pending, error, switchTo } = useSwitch({ threadRef, status });
  if (!allowed || status.binding?.state !== "bound" || status.switching) return null;
  return (
    <View className="gap-0.5">
      <Text className="text-xs text-foreground-muted">
        {computeSwitchCost(status, machine, savedAtLabel, m)}
      </Text>
      {error ? <Text className="text-xs text-danger-foreground">{error}</Text> : null}
      <View className="-ml-5 flex-row">
        <Button
          label={gt`Switch to ${{ machine }}`}
          tone="text"
          size="compact"
          disabled={pending}
          onPress={() => void switchTo("machine")}
        />
      </View>
    </View>
  );
}
