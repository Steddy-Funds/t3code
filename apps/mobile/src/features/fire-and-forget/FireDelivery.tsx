import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { FireDelivery, ScopedThreadRef, ThreadPlace } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Toast } from "../../components/ui/Toast";
import { useAppActive } from "../../lib/appState";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import type { OpenThread } from "../home/HostPressurePill";
import { linkedThreadRouteParams } from "../threads/linkedThreadRoute";
import { dismissFireResult, pendingFireResultsAtom } from "./fireAndForgetRuntime";
import { fireTargetsAtom, moveFire } from "./fireEnvironment";
import {
  awaitingFireDelivery,
  type FireDestination,
  fireDestinations,
  fireMoveRequest,
  fireRoutingStatus,
} from "@t3tools/client-runtime/fire/presentation";

function FireMoveButton({
  origin,
  delivery,
  onMovingChange,
}: {
  readonly origin: ScopedThreadRef;
  readonly delivery: FireDelivery;
  readonly onMovingChange?: (moving: boolean) => void;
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
  const finish = () => onMovingChange?.(false);
  const choose = async (to: ThreadPlace) => {
    if (moving) return;
    setMoving(true);
    const result = await move(fireMoveRequest(origin, delivery, to));
    setMoving(false);
    finish();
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
      onPress={() => {
        onMovingChange?.(true);
        Dialog.alert(
          gt`Move to`,
          undefined,
          [
            ...candidates.map((candidate) => ({
              text: candidate.title || gt`Untitled thread`,
              onPress: () => void choose(candidate),
            })),
            { text: gt`Cancel`, style: "cancel", onPress: finish },
          ],
          { cancelable: true, onDismiss: finish },
        );
      }}
    />
  );
}

function useOpenFireDestination(
  origin: ScopedThreadRef | undefined,
  target: ThreadPlace | null | undefined,
  openThread: OpenThread,
  onDismiss?: () => void,
) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const via =
    origin && target && origin.environmentId !== target.environmentId ? origin.environmentId : null;
  const labels = useLinkedEnvironments(via, via && target ? [target.environmentId] : []);
  return () => {
    if (!origin) return;
    onDismiss?.();
    if (via && target) {
      const own = registry.get(environmentPresentations.presentationAtom(target.environmentId));
      const route = resolveLinkedThreadOpen({
        environmentId: target.environmentId,
        viaEnvironmentId: via,
        own: own ? { connected: own.connection.phase === "connected" } : undefined,
        linked: true,
      });
      if (route === "linked") {
        const label = labels.get(target.environmentId) ?? gt`Linked machine`;
        const params = linkedThreadRouteParams(
          target,
          { viaEnvironmentId: via, label },
          target.title,
        );
        whenRootNavigationReady(() => rootNavigationRef.navigate("LinkedThread", params));
        return;
      }
    }
    const { environmentId, threadId } = target ?? origin;
    openThread({ environmentId, threadId });
  };
}

export function FireDeliveryRow(props: {
  readonly origin: ScopedThreadRef;
  readonly destination: FireDestination;
  readonly onOpenThread: OpenThread;
  readonly sidebar?: boolean;
  readonly onDismiss?: () => void;
  readonly onMovingChange?: (moving: boolean) => void;
}) {
  const gt = useGT();
  const { label, open, movable } = props.destination;
  const openDestination = useOpenFireDestination(
    props.origin,
    open,
    props.onOpenThread,
    props.onDismiss,
  );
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
              onPress={openDestination}
            />
          ) : null}
          {movable ? (
            <FireMoveButton
              origin={props.origin}
              delivery={movable}
              onMovingChange={props.onMovingChange}
            />
          ) : null}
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
  const labels = useSavedEnvironmentLabels();
  const [movingOrigin, setMovingOrigin] = useState<ScopedThreadRef | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- give each result time on screen while the app is in the foreground
  useEffect(() => {
    if (!result || !active || result.origin === movingOrigin) return;
    const timer = setTimeout(() => dismissFireResult(result.origin), 8_000);
    return () => clearTimeout(timer);
  }, [active, result, movingOrigin]);
  const rows = fireDestinations(result?.deliveries ?? [], m);
  const dismiss = () => origin && dismissFireResult(origin);
  const onOpenThread: OpenThread = (target) => {
    props.onOpen(
      `/threads/${encodeURIComponent(target.environmentId)}/${encodeURIComponent(target.threadId)}`,
    );
  };
  const single = rows.length === 1 ? rows[0] : undefined;
  const openDestination = useOpenFireDestination(origin, single?.open, onOpenThread, dismiss);
  if (!origin || !result || !active) return null;
  const onMovingChange = (moving: boolean) => setMovingOrigin(moving ? origin : null);
  const delivered =
    result.deliveries.some(({ state }) => state === "sent") &&
    result.deliveries.every(({ state }) => state === "sent" || state === "moved");
  return (
    <Toast
      message={
        single?.label ??
        (rows.length === 0 ? fireRoutingStatus(result.thread, m) : gt`Fire and forget`)
      }
      description={labels.get(origin.environmentId)}
      tone={delivered ? "success" : "warning"}
      dismissMode="swipe"
      onDismiss={dismiss}
      action={
        rows.length <= 1 || rows.some((row) => !row.open)
          ? { label: gt`Open`, onPress: openDestination }
          : undefined
      }
      expanded
    >
      {single?.movable ? (
        <FireMoveButton
          key={single.id}
          origin={origin}
          delivery={single.movable}
          onMovingChange={onMovingChange}
        />
      ) : rows.length > 1 ? (
        <ScrollView style={{ maxHeight: 224 }} contentContainerClassName="gap-2">
          {rows.map((destination) => (
            <FireDeliveryRow
              key={destination.id}
              origin={origin}
              destination={destination}
              onOpenThread={onOpenThread}
              onDismiss={dismiss}
              onMovingChange={onMovingChange}
            />
          ))}
        </ScrollView>
      ) : null}
    </Toast>
  );
}
