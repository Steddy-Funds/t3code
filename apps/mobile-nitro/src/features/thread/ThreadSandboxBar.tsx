import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  COMPUTE_APPROVAL_NOTE,
  COMPUTE_NOT_SAVED,
  COMPUTE_PORTS_NOTE,
  computeActions,
  computeApprovalFiles,
  computeCanSaveToo,
  computeConnectionNote,
  computeEndReason,
  computeErrorMessage,
  computeFailureCopy,
  computeLeftOutLabel,
  computeLeftOutNames,
  computeMoving,
  computeNeedsAttention,
  computePortLabel,
  computeProviderName,
  computeSavedWayOn,
  computeSaveProblemLabel,
  computeSharedLabel,
  computeShortName,
  computeStateLabel,
  computeTimeLeft,
  computeWithheldLabel,
  NAMED_TO_APPROVE,
  NO_SANDBOX_SKILLS,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import { computeMoveNote, computeMoveWithout } from "@t3tools/client-runtime/state/compute-start";
import {
  COMMIT_PROMPT,
  computeWorkLabel,
  pullRequestPrompt,
} from "@t3tools/client-runtime/state/compute-work";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureExceptions,
  ComputeMoveTo,
  ComputeOpenPort,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { computeAdminAtom, computeEnvironment, useThreadCompute } from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { confirmAlert } from "../../ui/uikit.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  askAgent,
  ReturnFromSandbox,
  SandboxSheetButton,
  useThreadMachineName,
} from "./SandboxSheet.tsx";
import { SandboxSwitch, SwitchToMachine } from "./SandboxSwitch.tsx";

/** apps/mobile's ThreadSandboxBar: the sandbox this thread runs in or left, and nothing on other threads. */
export function ThreadSandboxBar({
  threadRef,
  startShown,
}: {
  readonly threadRef: ScopedThreadRef;
  /** The card of a sandbox start says what happens, so this doesn't. */
  readonly startShown: boolean;
}) {
  const status = useThreadCompute(threadRef);
  if (status?.binding)
    return (
      <BoundSandbox
        threadRef={threadRef}
        startShown={startShown}
        status={status}
        binding={status.binding}
      />
    );
  return !startShown && status?.onMachine ? (
    <View layout={{ paddingLeft: 4, paddingRight: 4, paddingBottom: 4 }}>
      <SandboxSwitch threadRef={threadRef} status={status} />
    </View>
  ) : null;
}

/** The machine a sandbox runs on, which this app need not be connected to. */
function useHostLabel(environmentId: EnvironmentId, host: EnvironmentId): string | undefined {
  const connected = useAtomValue(environmentPresentations.presentationAtom(host))?.entry.target
    .label;
  const offered = offersLinkedEnvironments(
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.serverConfig,
  );
  const names = useOptionalAtomValue(
    connected === undefined && offered
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : null,
  );
  const links = names === null ? null : AsyncResult.getOrElse(names, () => null);
  return connected ?? links?.links.find((link) => link.environmentId === host)?.label;
}

function BoundSandbox({
  threadRef,
  startShown,
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly startShown: boolean;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const name = status.targetName;
  const connection = status.connection;
  const left = computeTimeLeft(status, useNowMinuteMs(), m);
  const unsaved = connection === "ready" && status.saveProblem !== undefined;
  const attention = computeNeedsAttention(binding, status) || unsaved || left?.soon === true;
  return (
    <View layout={{ gap: 4, paddingLeft: 4, paddingRight: 4, paddingBottom: 4 }}>
      <Pressable
        onPress={() => setExpanded((current) => !current)}
        layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28 }}
      >
        <Icon
          name="server.rack"
          size={12}
          color={attention ? theme.warningForeground : theme.muted}
        />
        <Text
          fontSize={12}
          color={theme.muted}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1, minWidth: 0 }}
        >
          {`${name ? computeShortName(name) : m(msg("Sandbox"))} · ${unsaved ? m(COMPUTE_NOT_SAVED) : left?.soon ? left.label : computeStateLabel(binding, connection, m)}`}
        </Text>
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={10} color={theme.muted} />
      </Pressable>
      {startShown ? null : (
        <>
          <SandboxNote threadRef={threadRef} status={status} binding={binding} />
          <SandboxMove threadRef={threadRef} status={status} binding={binding} />
          <SandboxSwitch threadRef={threadRef} status={status} />
        </>
      )}
      {expanded ? (
        <SandboxDetails
          threadRef={threadRef}
          status={status}
          binding={binding}
          timeLeft={left?.label ?? null}
        />
      ) : null}
    </View>
  );
}

/** What happened to a sandbox that is not ready, and what is saved of it. */
function SandboxNote({
  threadRef,
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const { connection, continues = false } = status;
  const theme = useTheme();
  const m = useMessages();
  const lost = connection === "stopped" || connection === "unreachable";
  const note = computeConnectionNote(binding, status, savedAtLabel, m);
  const wayOn = computeSavedWayOn(binding, status, m);
  return note ? (
    <View>
      <View layout={{ gap: 2, paddingLeft: 20 }}>
        <Detail color={theme.foreground}>{note.title}</Detail>
        <Detail color={theme.muted}>{note.detail}</Detail>
        {wayOn ? <Detail color={theme.muted}>{wayOn}</Detail> : null}
      </View>
      {lost && !continues ? <ReturnFromSandbox threadRef={threadRef} tone="text" compact /> : null}
    </View>
  ) : null;
}

/** How a move to another sandbox goes. */
function SandboxMove({
  threadRef: { environmentId, threadId },
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const theme = useTheme();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.move.permissionAtom(environmentId));
  const machine = useThreadMachineName(environmentId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const note = computeMoveNote(status, machine, m);
  if (note === null) return null;
  const { move } = status;
  const moving = computeMoving(status);
  const withoutFiles = computeMoveWithout(status);
  const change = async (to: ComputeMoveTo | null) => {
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      computeEnvironment.move,
      {
        environmentId,
        input: {
          threadId,
          bindingRevision: binding.revision,
          to,
          ...(to && withoutFiles ? { withoutFiles } : {}),
        },
      },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(computeErrorMessage(squashAtomCommandFailure(result), m));
  };
  return (
    <View>
      <View layout={{ gap: 2, paddingLeft: 20 }}>
        <Detail color={theme.foreground}>{note.title}</Detail>
        <Detail color={theme.muted}>{note.detail}</Detail>
        {error ? <Detail color={theme.danger}>{error}</Detail> : null}
      </View>
      {move?.unsaved === "approval" ? (
        <SaveToo threadRef={{ environmentId, threadId }} status={status} binding={binding} />
      ) : null}
      {move && allowed && binding.state === "bound" ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap" }}>
          {moving ? null : (
            <Button
              label={
                move.unsaved === "approval" && withoutFiles
                  ? m(msg("Move anyway"))
                  : m(msg("Try again"))
              }
              tone="text"
              compact
              disabled={pending}
              onPress={() => void change(move.to)}
            />
          )}
          <Button
            label={moving ? m(msg("Cancel")) : m(msg("Dismiss"))}
            tone="text"
            compact
            disabled={pending}
            onPress={() => void change(null)}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Saves what the last save left out, once a person has said yes to the files it asks for. */
function SaveToo({
  threadRef: { environmentId, threadId },
  status: { connection, leftOut, saveProblem },
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const theme = useTheme();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.capture.permissionAtom(environmentId));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (
    !allowed ||
    saveProblem ||
    leftOut === undefined ||
    !computeCanSaveToo(leftOut) ||
    !computeActions(binding, connection).has("capture")
  )
    return null;
  const save = async (approved?: ComputeCaptureExceptions) => {
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      computeEnvironment.capture,
      {
        environmentId,
        input: {
          threadId,
          bindingRevision: binding.revision,
          ...(approved ? { exceptions: approved } : {}),
        },
      },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        setError(computeErrorMessage(squashAtomCommandFailure(result), m));
      return;
    }
    if (result.value.kind !== "approval") return;
    const { exceptions } = result.value;
    const confirmed = await confirmAlert({
      title: m(msg("Include these files in the snapshot?")),
      message: [
        computeLeftOutNames(computeApprovalFiles(exceptions, leftOut), m, NAMED_TO_APPROVE),
        m(COMPUTE_APPROVAL_NOTE),
      ].join("\n\n"),
      confirmTitle: m(msg("Include and take snapshot")),
    });
    if (confirmed) await save(exceptions);
  };
  return (
    <View>
      <Button
        label={m(
          msg({
            context: "button that opens a confirmation, about files that were not saved",
          })`Save too…`,
        )}
        tone="text"
        compact
        disabled={pending}
        onPress={() => void save()}
      />
      {error ? (
        <View layout={{ paddingLeft: 20 }}>
          <Detail color={theme.danger}>{error}</Detail>
        </View>
      ) : null}
    </View>
  );
}

/** The machines' ports that the thread's sandbox reaches, each with a way to close it. */
function OpenPorts({
  threadRef: { environmentId, threadId },
  ports,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly ports: ReadonlyArray<ComputeOpenPort>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.closePort.permissionAtom(environmentId));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = async (localPort: number) => {
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      computeEnvironment.closePort,
      { environmentId, input: { threadId, localPort } },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(computeErrorMessage(squashAtomCommandFailure(result), m));
  };
  return (
    <View>
      {ports.map((port) => (
        <View key={port.localPort} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View layout={{ flex: 1, minWidth: 0 }}>
            <Detail color={theme.foreground}>{computePortLabel(port, m)}</Detail>
          </View>
          {allowed ? (
            <Button
              label={m(msg({ context: "verb, close an open network port" })`Close`)}
              tone="text"
              compact
              disabled={pending}
              onPress={() => void close(port.localPort)}
            />
          ) : null}
        </View>
      ))}
      <Detail color={theme.muted}>{m(COMPUTE_PORTS_NOTE)}</Detail>
      {error ? <Detail color={theme.danger}>{error}</Detail> : null}
    </View>
  );
}

function SandboxDetails({
  threadRef: { environmentId, threadId },
  status,
  binding,
  timeLeft,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly timeLeft: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const {
    targetName: name,
    connection,
    ended,
    leftOut,
    saveProblem,
    savedAtMs,
    ports,
    sharedWith = [],
  } = status;
  const reason = ended ? computeEndReason(ended, savedAtLabel, m) : null;
  const [other] = sharedWith;
  const sharer = useOptionalAtomValue(
    other ? environmentThreadShells.threadShellAtom({ environmentId, threadId: other }) : null,
  );
  const host = useHostLabel(environmentId, binding.environmentId) ?? m(msg("Another machine"));
  const digest = binding.snapshotDigest;
  const snapshot = useOptionalAtomValue(
    digest === null
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: 1 },
        }),
  );
  const page = snapshot === null ? null : AsyncResult.getOrElse(snapshot, () => null);
  return (
    <View layout={{ gap: 4, paddingLeft: 20 }}>
      {name ? <Detail color={theme.muted}>{name}</Detail> : null}
      <Detail
        color={theme.muted}
      >{`${computeProviderName(binding.provider, m, status.adapterName)} · ${host}`}</Detail>
      {binding.roots.map((root) => (
        <Detail key={root} color={theme.muted}>
          {root}
        </Detail>
      ))}
      {timeLeft ? <Detail color={theme.muted}>{timeLeft}</Detail> : null}
      {connection === "ready" && saveProblem ? (
        <Detail color={theme.warningForeground}>
          {computeSaveProblemLabel(saveProblem, savedAtMs, savedAtLabel, m)}
        </Detail>
      ) : connection === "ready" && savedAtMs !== undefined ? (
        <Detail color={theme.muted}>
          {m(msg`Files saved ${{ time: savedAtLabel(savedAtMs) }}`)}
        </Detail>
      ) : null}
      {connection === "ready" && leftOut ? (
        <View layout={{ marginLeft: -20 }}>
          <View layout={{ paddingLeft: 20 }}>
            <Detail color={theme.warningForeground}>{computeLeftOutLabel(leftOut, m)}</Detail>
          </View>
          <SaveToo threadRef={{ environmentId, threadId }} status={status} binding={binding} />
        </View>
      ) : null}
      {other ? (
        <Detail color={theme.muted}>
          {computeSharedLabel(sharedWith.length, sharer?.title, m)}
        </Detail>
      ) : null}
      {ports ? <OpenPorts threadRef={{ environmentId, threadId }} ports={ports} /> : null}
      {reason ? <Detail color={theme.muted}>{reason}</Detail> : null}
      {binding.state === "bound" && binding.skillDigest === null ? (
        <Detail color={theme.muted}>{m(NO_SANDBOX_SKILLS)}</Detail>
      ) : null}
      {binding.failure ? (
        <Detail color={theme.danger}>{computeFailureCopy(binding.failure, m)}</Detail>
      ) : null}
      {page && page.snapshot.withheldCount > 0 ? (
        <Detail color={theme.warningForeground}>
          {computeWithheldLabel(
            page.snapshot.withheldCount,
            page.withheld.map(({ path }) => path),
            m,
          )}
        </Detail>
      ) : null}
      <SwitchToMachine threadRef={{ environmentId, threadId }} status={status} />
      <SandboxActions threadRef={{ environmentId, threadId }} status={status} binding={binding} />
    </View>
  );
}

/** What a person can do with the sandbox here. Choosing and sharing one stays on the web. */
function SandboxActions({
  threadRef,
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId } = threadRef;
  const mayBring = useAtomValue(computeEnvironment.bringCommits.permissionAtom(environmentId));
  // The price and the provider of a new sandbox are an administrator's to see.
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const { work } = status;
  const commits = work ? computeWorkLabel(work, m) : null;
  const uncommitted = commits === null ? (work?.uncommitted ?? 0) : 0;
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const pullRequest = resolveThreadCurrentPullRequestLink(shell?.pullRequests ?? []);
  return (
    <>
      {uncommitted > 0 ? (
        <Detail color={theme.muted}>
          {m(
            msg`${plural({ count: uncommitted }, { one: part`${{ count: uncommitted }} uncommitted file`, other: part`${{ count: uncommitted }} uncommitted files` })}`,
          )}
        </Detail>
      ) : null}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", marginLeft: -20 }}>
        {commits !== null ? (
          <SandboxSheetButton
            threadRef={threadRef}
            step="commits"
            label={commits}
            tone="text"
            compact
            disabled={!mayBring}
          />
        ) : uncommitted > 0 ? (
          <Button
            label={m(msg("Ask the agent to commit"))}
            tone="text"
            compact
            onPress={() => askAgent(threadRef, COMMIT_PROMPT)}
          />
        ) : null}
        {commits === null && work?.branchState === "pushed" && pullRequest === null ? (
          <Button
            label={m(msg("Ask for a pull request"))}
            tone="text"
            compact
            onPress={() => askAgent(threadRef, pullRequestPrompt(work.branch))}
          />
        ) : null}
        {admin && computeActions(binding, status.connection).has("move") ? (
          <SandboxSheetButton
            threadRef={threadRef}
            step="new"
            label={m(msg("New sandbox…"))}
            tone="text"
            compact
            disabled={computeMoving(status)}
          />
        ) : null}
        <ReturnFromSandbox threadRef={threadRef} tone="text" compact />
      </View>
    </>
  );
}

function Detail(props: { readonly color: ColorValue; readonly children: string }) {
  return (
    <Text fontSize={12} color={props.color} numberOfLines={0}>
      {props.children}
    </Text>
  );
}
