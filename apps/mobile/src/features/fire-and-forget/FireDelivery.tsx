import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { FireDelivery, ScopedThreadRef, ThreadPlace } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Toast } from "../../components/ui/Toast";
import { useAppActive } from "../../lib/appState";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { OpenThread } from "../home/HostPressurePill";
import { dismissFireResult, pendingFireResultsAtom } from "./fireAndForgetRuntime";
import { fireTargetsAtom, moveFire } from "./fireEnvironment";
import {
  awaitingFireDelivery,
  type FireDestination,
  fireDestinations,
  fireMoveRequest,
  fireRoutingStatus,
} from "./firePresentation";

function FireMoveButton({
  origin,
  delivery,
}: {
  readonly origin: ScopedThreadRef;
  readonly delivery: FireDelivery;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(moveFire.permissionAtom(origin.environmentId));
  const connected = useAtomValue(fireTargetsAtom, ({ targets }) =>
    targets.some(
      (target) => target.environmentId === origin.environmentId && target.method === "fire.send",
    ),
  );
  const move = useAtomCommand(moveFire, { reportFailure: false });
  const [moving, setMoving] = useState(false);
  const choose = async (to: ThreadPlace) => {
    if (moving) return;
    setMoving(true);
    const result = await move(fireMoveRequest(origin, delivery, to));
    setMoving(false);
    if (result._tag === "Failure") {
      if (isAtomCommandOutcomeUnknown(result)) {
        Dialog.alert(gt`Could not confirm the move. Check Fire and forget.`);
      } else {
        Dialog.alert(
          gt`Could not move the note`,
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        );
      }
    }
  };

  const { candidates } = delivery;
  if (!allowed || !candidates?.length) return null;
  return (
    <Button
      label={gt`Move to`}
      size="compact"
      disabled={!connected}
      accessibilityHint={connected ? undefined : gt`Reconnect to move this note.`}
      loading={moving}
      onPress={() =>
        void Dialog.choose(
          gt`Move to`,
          candidates.map((candidate) => ({
            text: candidate.title || gt`Untitled thread`,
            onPress: () => void choose(candidate),
          })),
        )
      }
    />
  );
}

export function FireDeliveryRow(props: {
  readonly origin: ScopedThreadRef;
  readonly destination: FireDestination;
  readonly onOpenThread: OpenThread;
  readonly sidebar?: boolean;
}) {
  const gt = useGT();
  const { label, open, movable } = props.destination;
  return (
    <View className="gap-1">
      <AppText
        textRole="footnote"
        className={props.sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted"}
        numberOfLines={2}
      >
        {label}
      </AppText>
      {open || movable ? (
        <View className="flex-row flex-wrap items-center gap-2">
          {open ? (
            <Button
              label={gt`Open`}
              accessibilityLabel={gt`Open ${{ title: open.title }}`}
              size="compact"
              onPress={() =>
                props.onOpenThread({ environmentId: open.environmentId, threadId: open.threadId })
              }
            />
          ) : null}
          {movable ? <FireMoveButton origin={props.origin} delivery={movable} /> : null}
        </View>
      ) : null}
    </View>
  );
}

const nextFireResultAtom = Atom.make((get) => {
  for (const origin of get(pendingFireResultsAtom)) {
    const thread = get(environmentThreadShells.quietThreadShellAtom(origin))?.source;
    if (thread?.fired && (thread.fired.deliveries.length > 0 || !awaitingFireDelivery(thread))) {
      return { origin, thread, deliveries: thread.fired.deliveries };
    }
  }
  return null;
});

export function FireResultToast(props: { readonly onOpen: (deepLink: string) => void }) {
  const gt = useGT();
  const m = useMessages();
  const result = useAtomValue(nextFireResultAtom);
  const active = useAppActive();
  const origin = result?.origin;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- give each result time on screen while the app is in the foreground
  useEffect(() => {
    if (!result || !active) return;
    const timer = setTimeout(() => dismissFireResult(result.origin), 8_000);
    return () => clearTimeout(timer);
  }, [active, result]);
  if (!origin || !result || !active) return null;

  const rows = fireDestinations(result.deliveries, m);
  const onOpenThread: OpenThread = (target) => {
    dismissFireResult(origin);
    props.onOpen(
      `/threads/${encodeURIComponent(target.environmentId)}/${encodeURIComponent(target.threadId)}`,
    );
  };
  const single = rows.length === 1 ? rows[0] : undefined;
  const target = single?.open ?? origin;
  return (
    <Toast
      message={
        single?.label ??
        (rows.length === 0 ? fireRoutingStatus(result.thread, m) : gt`Fire and forget`)
      }
      tone={single?.open || rows.length > 1 ? "default" : "warning"}
      dismissMode="swipe"
      onDismiss={() => dismissFireResult(origin)}
      action={
        rows.length <= 1 ? { label: gt`Open`, onPress: () => onOpenThread(target) } : undefined
      }
      expanded
    >
      {single?.movable ? (
        <FireMoveButton key={single.id} origin={origin} delivery={single.movable} />
      ) : rows.length > 1 ? (
        <ScrollView style={{ maxHeight: 224 }} contentContainerClassName="gap-2">
          {rows.map((destination) => (
            <FireDeliveryRow
              key={destination.id}
              origin={origin}
              destination={destination}
              onOpenThread={onOpenThread}
            />
          ))}
        </ScrollView>
      ) : null}
    </Toast>
  );
}
