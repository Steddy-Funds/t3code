import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import {
  type FleetSandbox,
  fleetSandboxDetails,
  fleetSandboxLabel,
  fleetSandboxUse,
} from "@t3tools/client-runtime/state/compute-fleet";
import { useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, ScrollView } from "react-native";

import { selectWorkspaceDetail } from "../../features/layout/workspace/workspace-detail-selection";
import { cn } from "../../lib/cn";
import { useSandboxHostName } from "../../state/compute";
import { AppText as Text } from "../ui/AppText";
import { Sheet } from "../ui/Sheet";
import { MachineCard, MachineCardTitle } from "./MachineCard";
import {
  machineThreadTitlesAtom,
  openFleetSandboxAtom,
  sandboxFleetAtom,
} from "./machineSheetState";
import { upcomingTime } from "./SandboxCard";

/** What a sandbox's card opens: all of its numbers and its threads. */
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
  const { target, source, environmentId, threadIds } = sandbox;
  const host = useSandboxHostName(environmentId, target.environmentId);
  const titles = useAtomValue(machineThreadTitlesAtom(environmentId));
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
          {threadIds.map((threadId, index) => (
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
                {titles.get(threadId) ?? gt`Thread ${{ id: threadId.slice(-8) }}`}
              </Text>
            </Pressable>
          ))}
        </MachineCard>
      </ScrollView>
    </Sheet>
  );
}
