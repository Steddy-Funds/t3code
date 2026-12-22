import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { computeErrorCopy } from "@t3tools/client-runtime/state/compute";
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
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ComputeRunAttempt, EnvironmentId, RunId, ScopedThreadRef } from "@t3tools/contracts";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { refreshAssetUrl } from "../../state/assets.ts";
import { computeEnvironment } from "../../state/compute.ts";
import { beginNewChatFromRun } from "../../state/newChat.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MAX_SHARED_FILE_BYTES, shareFile, shareUrl } from "../../ui/uikit.ts";

const BUTTON_LAYOUT = {
  width: 30,
  height: 30,
  alignItems: "center",
  justifyContent: "center",
} as const;

const formatTime = (atMs: number) => formatMessageTimestamp(new Date(atMs).toISOString());

export function RunDetailsButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly runId: RunId;
}) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (
    <Pressable
      onPress={() => navigation.push("RunDetails", { ...props.threadRef, runId: props.runId })}
      layout={BUTTON_LAYOUT}
    >
      <Icon name="cube" size={13} color={theme.iconSubtle} />
    </Pressable>
  );
}

/** apps/mobile's RunDetailsSheet: what a sandbox run did. */
export function RunDetailsSheet() {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, threadId, runId } = useRoute().params as DetailRoutes["RunDetails"];
  const [queryAtom] = useState(() =>
    computeEnvironment.run({ environmentId, input: { threadId, runId } }),
  );
  const result = useAtomValue(queryAtom);
  const refresh = useAtomRefresh(queryAtom);
  const cause = result._tag === "Failure" ? Cause.squash(result.cause) : null;
  const attempts = AsyncResult.getOrElse(result, () => null)?.attempts;
  const last = attempts?.[0];
  return (
    <ScrollPage
      gap={24}
      paddingTop={12}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {cause !== null ? (
        <View layout={{ gap: 12, alignItems: "flex-start" }}>
          <Text fontSize={14} color={theme.danger}>
            {computeErrorCopy(cause, m) ??
              errorDisplayMessage(cause, m) ??
              m(msg("Could not load the run."))}
          </Text>
          <Button label={m(msg("Try again"))} tone="secondary" onPress={refresh} />
        </View>
      ) : attempts === undefined || last === undefined ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("Loading…"))}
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
          <RunAgain environmentId={environmentId} attempt={last} />
        </>
      )}
    </ScrollPage>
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
  const theme = useTheme();
  const m = useMessages();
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
  const title = last
    ? computeRunTitle(attempt, formatTime, m)
    : m(msg`Earlier attempt, ${{ time: formatTime(attempt.startedAtMs) }}`);
  return (
    <View layout={{ gap: 12 }}>
      <View layout={{ gap: 4 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {`${title} · ${computeRunEndLabel(computeRunEnd(attempt), m)}`}
        </Text>
        {reason ? (
          <Text fontSize={14} lineHeight={20} color={theme.foreground}>
            {reason}
          </Text>
        ) : null}
      </View>
      {rows.map((row) => (
        <View key={row.label} layout={{ gap: 2 }}>
          <Text fontSize={12} color={theme.secondary}>
            {row.label}
          </Text>
          <Text fontSize={14} lineHeight={20} color={theme.foreground}>
            {[
              ...row.lines,
              ...(row.started ?? []).map(({ title }) => title ?? m(msg("Thread"))),
            ].join("\n")}
          </Text>
          {row.warnings?.map((warning) => (
            <Text key={warning} fontSize={14} lineHeight={20} color={theme.warningForeground}>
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
  const theme = useTheme();
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the download when the sheet closes
  useEffect(() => () => request.current?.abort(), []);
  const open = async () => {
    const download = new AbortController();
    const { signal } = download;
    request.current = download;
    setPending(true);
    setFailed(false);
    const result = await settlePromise(async () => {
      const url = await refreshAssetUrl(environmentId, {
        _tag: "compute-run-file",
        threadId,
        attemptId,
        file,
      });
      if (url === null) throw new Error("No link to the file.");
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error("The file was refused.");
      if (file === "instructions") {
        setText(await response.text());
        return;
      }
      // The share sheet takes the file through memory, so a large one goes as its link.
      const size = Number(response.headers.get("content-length") ?? Number.NaN);
      if (!(size <= MAX_SHARED_FILE_BYTES)) {
        download.abort();
        shareUrl(url);
        return;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!signal.aborted) await shareFile(bytes, new URL(url).pathname.split("/").at(-1)!);
    });
    setPending(false);
    setFailed(result._tag === "Failure");
  };
  return (
    <View layout={{ gap: 4 }}>
      <View layout={{ marginLeft: -20 }}>
        <Button
          label={
            file === "log"
              ? m(msg({ context: "verb, save the file to this device" })`Save`)
              : text === null
                ? m(msg({ context: "verb, show the text" })`Show`)
                : m(msg({ context: "verb, hide the text" })`Hide`)
          }
          tone="text"
          compact
          disabled={pending}
          onPress={() => (text === null ? void open() : setText(null))}
        />
      </View>
      {failed ? (
        <Text fontSize={14} lineHeight={20} color={theme.danger}>
          {m(msg("The file could not be loaded. Reconnect and try again."))}
        </Text>
      ) : null}
      {text === null ? null : (
        <View
          layout={{ padding: 12 }}
          style={{ background: theme.groupedCard, cornerRadius: 12 }}
        >
          <Text fontSize={12} lineHeight={17} color={theme.foreground} numberOfLines={0}>
            {text}
          </Text>
        </View>
      )}
    </View>
  );
}

/** Opens a draft with the run's message, model and permissions that starts from its files. */
function RunAgain({
  environmentId,
  attempt,
}: {
  readonly environmentId: EnvironmentId;
  readonly attempt: ComputeRunAttempt;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { threadId } = attempt;
  const run = useThreadRun(environmentId, attempt);
  const projectId = useAtomValue(
    environmentThreadShells.threadShellAtom({ environmentId, threadId }),
  )?.projectId;
  const [starting, setStarting] = useState(false);
  if (attempt.files === null || run === null || !projectId) return null;
  const again = computeRunAgain(threadId, attempt, run);
  if (again === null)
    return (
      <Text fontSize={12} color={theme.secondary}>
        {m(msg("Can’t run again: its files were removed."))}
      </Text>
    );
  const start = async () => {
    setStarting(true);
    await beginNewChatFromRun({ environmentId, projectId, again });
    setStarting(false);
    if (navigation.isFocused()) navigation.replace("NewChat");
  };
  return (
    <Button
      label={m(msg("Run again in a new sandbox…"))}
      fullWidth
      disabled={starting}
      onPress={() => void start()}
    />
  );
}
