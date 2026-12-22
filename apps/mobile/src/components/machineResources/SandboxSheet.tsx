import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { computeErrorMessage, computeProviderName } from "@t3tools/client-runtime/state/compute";
import {
  type FleetSandbox,
  fleetSandboxDetails,
  fleetSandboxLabel,
  fleetSandboxStopNote,
  fleetSandboxUse,
} from "@t3tools/client-runtime/state/compute-fleet";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView } from "react-native";

import { selectWorkspaceDetail } from "../../features/layout/workspace/workspace-detail-selection";
import { cn } from "../../lib/cn";
import { computeEnvironment, useSandboxHostName } from "../../state/compute";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import * as Dialog from "../ui/Dialog";
import { Sheet } from "../ui/Sheet";
import { MachineCard, MachineCardTitle } from "./MachineCard";
import {
  machineThreadTitlesAtom,
  openFleetSandboxAtom,
  sandboxFleetAtom,
} from "./machineSheetState";
import { upcomingTime } from "./SandboxCard";

/** What a sandbox's card opens: all of its numbers, its threads, and the way to stop it. */
export function SandboxSheet({ onOpenThread }: { readonly onOpenThread: () => void }) {
  const [openId, setOpenId] = useAtom(openFleetSandboxAtom);
  const sandbox = useAtomValue(sandboxFleetAtom).sandboxes.find(
    ({ source }) => source.id === openId,
  );
  return sandbox === undefined ? null : (
    <Details sandbox={sandbox} onClose={() => setOpenId(null)} onOpenThread={onOpenThread} />
  );
}

function Details({
  sandbox,
  onClose,
  onOpenThread,
}: {
  readonly sandbox: FleetSandbox;
  readonly onClose: () => void;
  readonly onOpenThread: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { target, source, environmentId, threadIds, state } = sandbox;
  const host = useSandboxHostName(environmentId, target.environmentId);
  const titles = useAtomValue(machineThreadTitlesAtom(environmentId));
  const mayStop = useAtomValue(computeEnvironment.stopSandbox.permissionAtom(environmentId));
  const stop = useAtomCommand(computeEnvironment.stopSandbox, { reportFailure: false });
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const threads = threadIds.map((threadId) => ({
    threadId,
    title: titles.get(threadId) ?? gt`Thread ${{ id: threadId.slice(-8) }}`,
  }));
  const send = async () => {
    setStopping(true);
    setError(null);
    const { targetId, generation } = target;
    const result = await stop({ environmentId, input: { target: { targetId, generation } } });
    setStopping(false);
    if (result._tag === "Success") onClose();
    else if (!isAtomCommandInterrupted(result))
      setError(computeErrorMessage(squashAtomCommandFailure(result), m));
  };
  return (
    <Sheet
      title={source.label}
      subtitle={`${computeProviderName(target.provider, m)} · ${fleetSandboxLabel(sandbox, host, m)}`}
      onClose={onClose}
    >
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 12,
          paddingBottom: 24,
          gap: 12,
        }}
      >
        <MachineCard className="gap-1">
          {fleetSandboxDetails(sandbox, upcomingTime, m).map((line) => (
            <Text key={line} className="text-sm tabular-nums text-foreground-muted">
              {line}
            </Text>
          ))}
        </MachineCard>
        <MachineCard className={cn(threadIds.length > 0 && "pb-1")}>
          <MachineCardTitle title={fleetSandboxUse(sandbox, m)} />
          {threads.map(({ threadId, title }, index) => (
            <Pressable
              key={threadId}
              accessibilityRole="button"
              onPress={() => {
                onClose();
                onOpenThread();
                navigation.dispatch(
                  selectWorkspaceDetail({ name: "Thread", params: { environmentId, threadId } }),
                );
              }}
              className={cn(
                "min-h-[44px] flex-row items-center active:opacity-70",
                index > 0 && "border-t border-border",
              )}
            >
              <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                {title}
              </Text>
            </Pressable>
          ))}
        </MachineCard>
        {error === null ? null : (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        )}
        {mayStop && state !== "ended" ? (
          <Button
            tone="danger"
            label={gt`Stop sandbox`}
            loading={stopping}
            onPress={() =>
              void Dialog.confirm({
                title: gt`Stop ${{ sandbox: source.label }}?`,
                message: [
                  ...threads.map(({ title }) => title),
                  fleetSandboxStopNote(sandbox, m),
                ].join("\n"),
                confirmText: gt`Stop sandbox`,
                destructive: true,
                onConfirm: () => void send(),
              })
            }
          />
        ) : null}
      </ScrollView>
    </Sheet>
  );
}
