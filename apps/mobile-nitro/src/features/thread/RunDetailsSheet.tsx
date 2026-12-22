import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { computeErrorCopy } from "@t3tools/client-runtime/state/compute";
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
import type { ComputeRunAttempt, RunId, ScopedThreadRef } from "@t3tools/contracts";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { computeEnvironment } from "../../state/compute.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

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

/** apps/mobile's RunDetailsSheet: what a sandbox run did, to read. */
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
      ) : attempts === undefined ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("Loading…"))}
        </Text>
      ) : last === undefined ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("Nothing was recorded for this run."))}
        </Text>
      ) : (
        <>
          {attempts.map((attempt) => (
            <Attempt
              key={attempt.attemptId}
              threadRef={{ environmentId, threadId }}
              attempt={attempt}
              last={attempt === last}
            />
          ))}
          {last.files === null ? null : (
            <Text fontSize={12} color={theme.secondary}>
              {computeRunFilesRemoved(last)
                ? m(msg("Can’t run again: its files were removed."))
                : m(msg("Run it again on the web or desktop."))}
            </Text>
          )}
        </>
      )}
    </ScrollPage>
  );
}

function Attempt({
  threadRef,
  attempt,
  last,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly attempt: ComputeRunAttempt;
  readonly last: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const projection = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef))?.projection;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId));
  const run = projection ? threadRun(projection, attempt.runId) : null;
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
          {row.warning ? (
            <Text fontSize={14} lineHeight={20} color={theme.warningForeground}>
              {row.warning}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}
