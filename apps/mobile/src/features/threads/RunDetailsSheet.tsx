import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  computeRunAgain,
  computeRunEnd,
  computeRunEndLabel,
  computeRunModel,
  computeRunReason,
  type ComputeRunRow,
  computeRunRows,
  computeRunTitle,
  threadRun,
} from "@t3tools/client-runtime/state/compute-run";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ComputeRunAttempt, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import { refreshAssetUrl } from "../../state/assets";
import { computeEnvironment } from "../../state/compute";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import {
  createNewTaskDraft,
  setComposerDraftText,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

/** What a sandbox run did. Mount only while open. */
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
        ) : attempts === undefined || last === undefined ? (
          <Text className="font-sans text-sm text-foreground-secondary">
            <T>Loading…</T>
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
            <RunAgain environmentId={environmentId} attempt={last} onClose={onClose} />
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
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const run = useThreadRun(environmentId, attempt);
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
          {row.warnings?.map((warning) => (
            <Text key={warning} className="font-sans text-sm text-warning-foreground">
              {warning}
            </Text>
          ))}
          {row.file ? (
            <RunFile environmentId={environmentId} attempt={attempt} file={row.file} />
          ) : null}
        </View>
      ))}
    </View>
  );
}

function useThreadRun(
  environmentId: EnvironmentId,
  { threadId, runId }: Pick<ComputeRunAttempt, "threadId" | "runId">,
) {
  const projection = useAtomValue(
    environmentThreadDetails.quietThreadAtom({ environmentId, threadId }),
  )?.projection;
  return projection ? threadRun(projection, runId) : null;
}

/** Hands the agent's log to another app, or shows the instructions here. */
function RunFile({
  environmentId,
  attempt: { threadId, attemptId },
  file,
}: {
  readonly environmentId: EnvironmentId;
  readonly attempt: ComputeRunAttempt;
  readonly file: NonNullable<ComputeRunRow["file"]>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the download when the sheet closes
  useEffect(() => () => request.current?.abort(), []);
  const open = async () => {
    const { signal } = (request.current = new AbortController());
    setPending(true);
    setError(null);
    const result = await settlePromise(async () => {
      const url = await refreshAssetUrl(
        environmentId,
        { _tag: "compute-run-file", threadId, attemptId, file },
        signal,
      );
      if (url === null) throw new Error(gt`The file could not be loaded. Reconnect and try again.`);
      if (file === "log") {
        const name = new URL(url).pathname.split("/").at(-1)!;
        return downloadAndShareAttachment({
          url,
          attachment: { name, mimeType: "text/plain" },
          signal,
        });
      }
      const response = await fetch(url, { signal });
      if (!response.ok)
        throw new Error(gt`The file could not be loaded. Reconnect and try again.`);
      setText(await response.text());
    });
    if (signal.aborted) return;
    setPending(false);
    if (result._tag === "Failure")
      setError(errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`);
  };
  return (
    <View className="gap-1.5 pt-1">
      <Button
        label={
          file === "log"
            ? gt({ context: "verb, save the file to this device" })`Save`
            : text === null
              ? gt({ context: "verb, show the text" })`Show`
              : gt({ context: "verb, hide the text" })`Hide`
        }
        size="compact"
        loading={pending}
        onPress={() => (text === null ? void open() : setText(null))}
      />
      {error ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {text === null ? null : (
        <Text
          selectable
          className="rounded-md border border-border bg-card-alt px-3 py-2 font-mono text-xs text-foreground"
        >
          {text}
        </Text>
      )}
    </View>
  );
}

/** Opens a draft with the run's message, model and rights that starts from the run's files. */
function RunAgain({
  environmentId,
  attempt,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly attempt: ComputeRunAttempt;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { threadId } = attempt;
  const run = useThreadRun(environmentId, attempt);
  const projectId = useThreadShell({ environmentId, threadId })?.projectId;
  const [error, setError] = useState<string | null>(null);
  if (attempt.files === null || run === null || !projectId) return null;
  const again = computeRunAgain(threadId, attempt, run);
  if (again === null)
    return (
      <Text className="font-sans text-xs text-foreground-secondary">
        <T>Can’t run again: its files were removed.</T>
      </Text>
    );
  const { prompt, modelSelection, runtimeMode, fromRun } = again;
  const start = async () => {
    setError(null);
    const loaded = await settlePromise(waitForComposerDraftsLoaded);
    if (loaded._tag === "Failure") {
      setError(errorDisplayMessage(squashAtomCommandFailure(loaded), m) ?? gt`Try again.`);
      return;
    }
    const draftId = createNewTaskDraft({ environmentId, projectId });
    setComposerDraftText(draftId, prompt);
    updateComposerDraftSettings(draftId, {
      modelSelection,
      runtimeMode,
      workspaceSelection: {
        mode: "local",
        branch: null,
        worktreePath: null,
        place: "sandbox",
        fromRun,
      },
    });
    onClose();
    navigation.dispatch(
      StackActions.push("Thread", { draft: { draftId, title: gt`New thread` } }),
    );
  };
  return (
    <View className="gap-1.5">
      <Button label={gt`Run again in a new sandbox…`} fullWidth onPress={() => void start()} />
      {error ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
