import { useAtomValue } from "@effect/atom-react";
import { computeErrorMessage, savedAtLabel } from "@t3tools/client-runtime/state/compute";
import { computeSwitchCost, computeSwitchNote } from "@t3tools/client-runtime/state/compute-start";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeBindingStatus,
  ComputeSwitchInput,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { computeEnvironment, computeReturnAtom, computeSwitchAtom } from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

interface SwitchProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
}

function useMachineName(environmentId: EnvironmentId) {
  const m = useMessages();
  return (
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry.target.label ??
    m(msg("This machine"))
  );
}

function useSwitch({ threadRef: { environmentId, threadId }, status: { revision } }: SwitchProps) {
  const m = useMessages();
  const allowed = useAtomValue(computeSwitchAtom(environmentId));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const switchTo = async (
    to: ComputeSwitchInput["to"],
    options: Pick<ComputeSwitchInput, "withChildren"> = {},
  ) => {
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      computeEnvironment.switch,
      { environmentId, input: { threadId, bindingRevision: revision, to, ...options } },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(computeErrorMessage(squashAtomCommandFailure(result), m));
  };
  return { allowed, pending, error, switchTo };
}

function Line({ color, children }: { readonly color: ColorValue; readonly children: string }) {
  return (
    <Text fontSize={12} color={color} numberOfLines={0}>
      {children}
    </Text>
  );
}

/** apps/mobile's SandboxSwitch: a thread on the machine, or changing places, and the way back. */
export function SandboxSwitch({ threadRef, status }: SwitchProps) {
  const theme = useTheme();
  const m = useMessages();
  const machine = useMachineName(threadRef.environmentId);
  const { allowed, pending, error, switchTo } = useSwitch({ threadRef, status });
  const note = computeSwitchNote(status, machine, savedAtLabel, m);
  if (note === null) return null;
  const { switching } = status;
  const held = switching?.problem?.reason === "children";
  return (
    <View layout={{ gap: 2 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon
          name={note.kind === "machine" ? "desktopcomputer" : "server.rack"}
          size={12}
          color={note.kind === "waiting" ? theme.muted : theme.warningForeground}
        />
        <View layout={{ flex: 1, minWidth: 0 }}>
          <Line color={theme.foreground}>{note.title}</Line>
        </View>
      </View>
      <View layout={{ gap: 2, paddingLeft: 20 }}>
        <Line color={theme.muted}>{note.detail}</Line>
        {error ? <Line color={theme.danger}>{error}</Line> : null}
      </View>
      {allowed ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap" }}>
          {switching?.problem ? (
            <Button
              label={held ? m(msg("Switch anyway")) : m(msg("Try again"))}
              tone="text"
              compact
              disabled={pending}
              onPress={() => void switchTo(switching.to, held ? { withChildren: true } : {})}
            />
          ) : null}
          {switching || !status.oneWay ? (
            <Button
              label={
                !switching
                  ? m(msg("Back to a sandbox"))
                  : switching.problem
                    ? m(msg("Dismiss"))
                    : m(msg("Cancel"))
              }
              tone="text"
              compact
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
  const theme = useTheme();
  const m = useMessages();
  const { allowed, pending, error, switchTo } = useSwitch({ threadRef, status });
  const startsAgain = useAtomValue(computeReturnAtom(threadRef.environmentId));
  const asked = status.switching?.to === "sandbox";
  if (!allowed || !startsAgain || status.connection !== "stopped") return null;
  if (!asked && (status.continues || status.cannotContinue)) return null;
  return (
    <View>
      {error ? <Line color={theme.danger}>{error}</Line> : null}
      <View layout={{ flexDirection: "row", marginLeft: -20 }}>
        <Button
          label={asked ? m(msg("Cancel")) : m(msg("Start again"))}
          tone="text"
          compact
          disabled={pending}
          onPress={() => void switchTo(asked ? null : "sandbox")}
        />
      </View>
    </View>
  );
}

/** Takes a thread out of its sandbox with its next message. */
export function SwitchToMachine({ threadRef, status }: SwitchProps) {
  const theme = useTheme();
  const m = useMessages();
  const machine = useMachineName(threadRef.environmentId);
  const { allowed, pending, error, switchTo } = useSwitch({ threadRef, status });
  if (!allowed || status.binding?.state !== "bound" || status.switching) return null;
  return (
    <View layout={{ gap: 2 }}>
      <Line color={theme.muted}>{computeSwitchCost(status, machine, savedAtLabel, m)}</Line>
      {error ? <Line color={theme.danger}>{error}</Line> : null}
      <View layout={{ flexDirection: "row", marginLeft: -20 }}>
        <Button
          label={m(msg`Switch to ${{ machine }}`)}
          tone="text"
          compact
          disabled={pending}
          onPress={() => void switchTo("machine")}
        />
      </View>
    </View>
  );
}
