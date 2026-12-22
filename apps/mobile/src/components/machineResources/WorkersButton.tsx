import { useAtomSet, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import {
  currentReplies,
  nodePowerCopy,
  type WorkerHub,
  workerRepliesAtom,
  workersSummary,
} from "@t3tools/client-runtime/state/machineResources";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, ScrollView, View } from "react-native";

import { Button } from "../ui/Button";
import { Sheet } from "../ui/Sheet";
import { workerHubsAtom } from "./machineSheetState";
import { WorkerPower } from "./WorkerPower";

/**
 * The AWS workers behind one button. It turns red and says why while they are closed; a sheet's own
 * header has no room for that on Android, so the button leads the list instead.
 */
export function WorkersButton() {
  const gt = useGT();
  const m = useMessages();
  const hubs = useAtomValue(workerHubsAtom);
  const setReplies = useAtomSet(workerRepliesAtom);
  useAtomSubscribe(workerHubsAtom, (now) => setReplies((replies) => currentReplies(replies, now)));
  const { awake, spent, trouble, details } = workersSummary(
    hubs,
    useAtomValue(workerRepliesAtom),
    m,
  );
  const [open, setOpen] = useState(false);
  const failing = trouble.length > 0;
  const label = [
    gt({ context: "button that opens the AWS workers" })`AWS`,
    gt({ context: "AWS workers" })`${{ awake }} awake`,
    ...trouble,
    spent,
  ].join(" · ");
  return (
    <>
      {hubs.length === 0 ? null : (
        <View className="items-end">
          <Button
            size="compact"
            icon={failing ? "exclamationmark.triangle" : "cloud"}
            tone={failing ? "danger" : "secondary"}
            label={label}
            accessibilityLabel={[label, ...details].join(". ")}
            onPress={() => setOpen(true)}
          />
        </View>
      )}
      {/* Stays while a hub drops for a moment: only the user closes an open confirm. */}
      {open ? <WorkersSheet hubs={hubs} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function WorkersSheet(props: {
  readonly hubs: ReadonlyArray<WorkerHub>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const only = props.hubs.length === 1 ? props.hubs[0]!.status : null;
  const budget = only !== null && "nodes" in only ? nodePowerCopy(only, m).budget : null;
  return (
    <Sheet
      title={gt`AWS workers`}
      {...(budget === null ? {} : { subtitle: budget })}
      onClose={props.onClose}
    >
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 12,
          paddingBottom: 24,
          gap: 20,
        }}
      >
        {props.hubs.map(({ environmentId, status }) => (
          <WorkerPower
            key={environmentId}
            environmentId={environmentId}
            status={status}
            showBudget={props.hubs.length > 1}
          />
        ))}
      </ScrollView>
    </Sheet>
  );
}
