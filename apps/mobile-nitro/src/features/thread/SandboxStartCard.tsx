import { useAtomValue } from "@effect/atom-react";
import {
  computeActivityLabel,
  computeAdministratorLabel,
  computeRoomTakers,
  computeSizeLabel,
  computeUsedUpLabel,
  sandboxReadyLabel,
  sandboxStageDetail,
  sandboxStageLabel,
  sandboxStartCopy,
} from "@t3tools/client-runtime/state/compute-start";
import {
  type ComputeSandboxItem,
  computeShortName,
  computeThreadsLabel,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import type { ComputeSandboxStart, ComputeStartPlace, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { allSandboxesAtom, computeAdminAtom, useThreadAgentName } from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ReturnFromSandbox } from "./SandboxSheet.tsx";
import {
  SetupElapsed,
  SetupLabel,
  StageRow,
  type WorktreeSetupCardProps,
} from "./WorktreeSetupCard.tsx";

const SHOWN_SANDBOXES = 3;

/** apps/mobile's SandboxStartCard: the sandbox being made for a message, or why there is none. */
export function SandboxStartCard({
  snapshot,
  sandbox,
  environmentId,
  onCancel,
  onStartAgain,
}: WorktreeSetupCardProps & { readonly sandbox: ComputeSandboxStart }) {
  const theme = useTheme();
  const m = useMessages();
  const running = snapshot.phase === "running";
  const [busy, setBusy] = useState(false);
  const machine =
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry.target.label ??
    m(msg("This machine"));
  const shell = useAtomValue(
    environmentThreadShells.threadShellAtom({ environmentId, threadId: snapshot.threadId }),
  );
  const agent = useThreadAgentName({ environmentId, threadId: snapshot.threadId });
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const { title, line, command, fix, canRetry } = sandboxStartCopy(
    { ...snapshot, sandbox },
    {
      machine,
      agent,
      runtimeMode: shell?.runtimeMode ?? "full-access",
    },
    m,
  );
  const { problem, continues = false } = sandbox;
  const noRoom = problem?.reason === "no_room" && fix !== null;
  const failed = snapshot.phase === "failed";
  const startAgain = (place?: ComputeStartPlace) => {
    setBusy(true);
    void onStartAgain?.(place).finally(() => setBusy(false));
  };
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 4 }}>
      <View
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 4,
          paddingRight: 4,
        }}
      >
        <SetupLabel
          label={snapshot.phase === "done" ? sandboxReadyLabel(sandbox, savedAtLabel, m) : title}
          color={failed ? theme.danger : running ? theme.muted : theme.secondary}
          running={running}
        />
        <SetupElapsed startedAt={snapshot.startedAt} endedAt={snapshot.endedAt} live={running} />
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
      {running ? (
        <View layout={{ paddingTop: 4 }}>
          {snapshot.stages.map((stage) => (
            <StageRow
              key={stage.id}
              stage={{ ...stage, detail: stage.detail ?? sandboxStageDetail(stage.id, sandbox, m) }}
              name={sandboxStageLabel(stage.id, snapshot, m)}
              scriptName={null}
              setupEndedAt={snapshot.endedAt}
              compact
            />
          ))}
          <View
            layout={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              paddingTop: 4,
              paddingBottom: 8,
            }}
          >
            <Button label={m(msg("Cancel"))} tone="text" compact onPress={onCancel} />
            {onStartAgain && !continues ? (
              <Button
                label={m(msg`Run on ${{ machine }}`)}
                compact
                disabled={busy}
                onPress={() => startAgain("machine")}
              />
            ) : null}
          </View>
        </View>
      ) : snapshot.phase === "done" ? null : (
        <View layout={{ gap: 8, paddingLeft: 4, paddingRight: 4, paddingTop: 8, paddingBottom: 8 }}>
          {line ? <Line color={theme.secondary}>{line}</Line> : null}
          {command ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View
                layout={{ flex: 1, minWidth: 0, padding: 10, borderWidth: 1 }}
                style={{
                  background: theme.cardAlt,
                  borderColor: theme.border,
                  cornerRadius: 8,
                }}
              >
                <Line color={theme.foreground}>{command}</Line>
              </View>
              <Button label={m(msg("Copy"))} compact onPress={() => copyText(command)} />
            </View>
          ) : null}
          {noRoom ? (
            <SandboxesInUse environmentId={environmentId} count={problem.quota?.sandboxes} />
          ) : null}
          {fix && !admin ? (
            <Line color={theme.secondary}>{computeAdministratorLabel(machine, m)}</Line>
          ) : null}
          {onStartAgain && canRetry ? (
            <Button
              label={m(msg("Try again"))}
              tone="primary"
              fullWidth
              disabled={busy}
              onPress={() => startAgain()}
            />
          ) : null}
          {continues ? (
            <ReturnFromSandbox
              threadRef={{ environmentId, threadId: snapshot.threadId }}
              fullWidth
            />
          ) : onStartAgain ? (
            <Button
              label={m(msg`Run on ${{ machine }}`)}
              fullWidth
              disabled={busy}
              onPress={() => startAgain("machine")}
            />
          ) : null}
        </View>
      )}
    </View>
  );
}

/** `count`: how many there are, for a server that doesn't list them to everyone. */
function SandboxesInUse({
  environmentId,
  count,
}: {
  readonly environmentId: EnvironmentId;
  readonly count: number | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const seen = AsyncResult.getOrElse(useAtomValue(allSandboxesAtom(environmentId)), () => null);
  if (seen === null)
    return count === undefined ? null : (
      <Line color={theme.secondary}>{computeUsedUpLabel(count, m)}</Line>
    );
  const takers = computeRoomTakers(seen);
  const more = takers.length - SHOWN_SANDBOXES;
  return (
    <View layout={{ gap: 8 }}>
      {takers.slice(0, SHOWN_SANDBOXES).map((item) => (
        <SandboxInUse
          key={item.target.targetId}
          item={item}
          environmentId={environmentId}
          nowMs={seen.observedAtMs}
        />
      ))}
      {more > 0 ? <Line color={theme.secondary}>{m(msg`${{ more }} more`)}</Line> : null}
    </View>
  );
}

function SandboxInUse({
  item,
  environmentId,
  nowMs,
}: {
  readonly item: ComputeSandboxItem;
  readonly environmentId: EnvironmentId;
  readonly nowMs: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { target, threadIds } = item;
  const [threadId] = threadIds;
  const thread = useOptionalAtomValue(
    threadId ? environmentThreadShells.threadShellAtom({ environmentId, threadId }) : null,
  );
  const title = thread?.title ?? computeShortName(target.name);
  const size = computeSizeLabel(item, m);
  const activity = computeActivityLabel(item, nowMs, m);
  return (
    <View layout={{ gap: 2 }}>
      <Line color={theme.foreground}>{computeThreadsLabel(title, threadIds.length, m)}</Line>
      <Line color={theme.secondary}>{size === null ? activity : `${size} · ${activity}`}</Line>
    </View>
  );
}

function Line(props: { readonly color: ColorValue; readonly children: string }) {
  return (
    <Text fontSize={12} color={props.color} numberOfLines={0}>
      {props.children}
    </Text>
  );
}
