import { useAtomValue } from "@effect/atom-react";
import {
  computeRunEnd,
  computeRunEndLabel,
  computeRunFilesRemoved,
  computeRunModel,
  computeRunReason,
  computeRunRows,
  computeRunTitle,
  threadRun,
} from "@t3tools/client-runtime/state/compute-run";
import type { ComputeRunAttempt, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { computeEnvironment } from "../../state/compute";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

/** What a sandbox run did, to read. Mount only while open. */
export function RunDetailsSheet({
  environmentId,
  threadId,
  runId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const query = useEnvironmentQuery(
    computeEnvironment.run({ environmentId, input: { threadId, runId } }),
  );
  const attempts = query.data?.attempts;
  const last = attempts?.[0];
  return (
    <Sheet title={gt`Run details`} onClose={onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          gap: 24,
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        {query.error !== null ? (
          <View className="items-start gap-3">
            <Text selectable className="font-sans text-sm text-danger-foreground">
              {query.error}
            </Text>
            <Button label={gt`Try again`} tone="secondary" onPress={query.refresh} />
          </View>
        ) : attempts === undefined ? (
          <Text className="font-sans text-sm text-foreground-secondary">
            <T>Loading…</T>
          </Text>
        ) : last === undefined ? (
          <Text className="font-sans text-sm text-foreground-secondary">
            <T>Nothing was recorded for this run.</T>
          </Text>
        ) : (
          <>
            {attempts.map((attempt) => (
              <Attempt
                key={attempt.attemptId}
                environmentId={environmentId}
                attempt={attempt}
                last={attempt === last}
              />
            ))}
            {last.files === null ? null : (
              <Text className="font-sans text-xs text-foreground-secondary">
                {computeRunFilesRemoved(last) ? (
                  <T>Can’t run again: its files were removed.</T>
                ) : (
                  <T>Run it again on the web or desktop.</T>
                )}
              </Text>
            )}
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}

function Attempt({
  environmentId,
  attempt,
  last,
}: {
  readonly environmentId: EnvironmentId;
  readonly attempt: ComputeRunAttempt;
  readonly last: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const formatIso = useMessageTimeFormatter();
  const formatTime = (atMs: number) => formatIso(new Date(atMs).toISOString());
  const { threadId, runId } = attempt;
  const projection = useAtomValue(
    environmentThreadDetails.quietThreadAtom({ environmentId, threadId }),
  )?.projection;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const run = projection ? threadRun(projection, runId) : null;
  const reason = computeRunReason(attempt, m);
  const rows = computeRunRows(
    attempt,
    {
      formatTime,
      model: run ? computeRunModel(run.modelSelection, providers, m) : null,
      started: last ? (run?.started ?? []) : [],
    },
    m,
  );
  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="font-t3-bold text-sm text-foreground">
          {last
            ? computeRunTitle(attempt, formatTime, m)
            : gt`Earlier attempt, ${{ time: formatTime(attempt.startedAtMs) }}`}
          {` · ${computeRunEndLabel(computeRunEnd(attempt), m)}`}
        </Text>
        {reason ? <Text className="font-sans text-sm text-foreground">{reason}</Text> : null}
      </View>
      {rows.map((row) => (
        <View key={row.label} className="gap-0.5">
          <Text className="font-sans text-xs text-foreground-secondary">{row.label}</Text>
          <Text selectable className="font-sans text-sm text-foreground">
            {[...row.lines, ...(row.started ?? []).map(({ title }) => title ?? gt`Thread`)].join(
              "\n",
            )}
          </Text>
          {row.warning ? (
            <Text className="font-sans text-sm text-warning-foreground">{row.warning}</Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}
