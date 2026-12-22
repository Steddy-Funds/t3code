import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  computeErrorMessage,
  computeTargetProvider,
  computeUnsavedOf,
  type ComputeUnsavedWork,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import {
  type FleetSandbox,
  fleetSandboxDetails,
  fleetSandboxLabel,
  fleetSandboxStopNote,
  fleetSandboxUse,
  fleetUnsavedLoss,
  fleetUnsavedNote,
} from "@t3tools/client-runtime/state/compute-fleet";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";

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
  const stopAt = sandbox.stopAt ?? sandbox;
  const mayStop = useAtomValue(computeEnvironment.stopSandbox.permissionAtom(stopAt.environmentId));
  const stop = useAtomCommand(computeEnvironment.stopSandbox, { reportFailure: false });
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsaved, setUnsaved] = useState<ComputeUnsavedWork | null>(null);
  const titleOf = (threadId: ThreadId) =>
    titles.get(threadId) ?? gt`Thread ${{ id: threadId.slice(-8) }}`;
  const threads = threadIds.map((threadId) => ({ threadId, title: titleOf(threadId) }));
  const send = async (choice: { readonly withoutSaving?: readonly ThreadId[] }) => {
    setStopping(true);
    setError(null);
    setUnsaved(null);
    const { targetId, generation } = stopAt.target;
    const result = await stop({
      environmentId: stopAt.environmentId,
      input: { target: { targetId, generation }, ...choice },
    });
    setStopping(false);
    if (result._tag === "Success") return onClose();
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    const left = computeUnsavedOf(failure);
    setUnsaved(left);
    if (left === null) setError(computeErrorMessage(failure, m));
  };
  const stops = mayStop && state !== "ended";
  const losses = unsaved && [
    fleetUnsavedNote(unsaved, m),
    ...unsaved.threads.map(
      (thread) => `${titleOf(thread.threadId)}: ${fleetUnsavedLoss(thread, savedAtLabel, m)}`,
    ),
  ];
  return (
    <Sheet
      title={source.label}
      subtitle={`${computeTargetProvider(target, m)} · ${fleetSandboxLabel(sandbox, host, m)}`}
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
        {stops && losses ? (
          <MachineCard className="gap-2">
            <View accessibilityRole="alert" className="gap-1">
              {losses.map((line, index) => (
                <Text key={line} className={cn("text-sm", index > 0 && "text-foreground-muted")}>
                  {line}
                </Text>
              ))}
            </View>
            <Button
              tone="danger"
              label={gt`Stop without saving`}
              onPress={() =>
                void Dialog.confirm({
                  title: gt`Stop without saving?`,
                  message: losses.join("\n"),
                  confirmText: gt`Stop without saving`,
                  destructive: true,
                  onConfirm: () =>
                    void send({ withoutSaving: unsaved.threads.map((thread) => thread.threadId) }),
                })
              }
            />
          </MachineCard>
        ) : null}
        {stops ? (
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
                onConfirm: () => void send({}),
              })
            }
          />
        ) : null}
      </ScrollView>
    </Sheet>
  );
}
