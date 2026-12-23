import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  COMPUTE_APPROVAL_NOTE,
  COMPUTE_NOT_SAVED,
  COMPUTE_PORTS_NOTE,
  computeActions,
  computeApprovalFiles,
  computeCanSaveToo,
  computeConnectionNote,
  computeEndReason,
  computeFailureCopy,
  computeLeftOutLabel,
  computeLeftOutLines,
  computeLeftOutNames,
  computeMoveLeavesLabel,
  computeMoving,
  computeNeedsAttention,
  computePortLabel,
  computeProviderName,
  computeRequestError,
  computeSavedFiles,
  computeSaveProblemLabel,
  computeSharedLabel,
  computeStayedLabel,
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
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureExceptions,
  ComputeMoveTo,
  ComputeOpenPort,
  ComputeSnapshotPage,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useNowMinuteMs } from "../../lib/clock";
import {
  computeEnvironment,
  computeReturnAtom,
  useSandboxHostName,
  useThreadCompute,
} from "../../state/compute";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPr } from "../../state/use-thread-pr";
import {
  askAgent,
  ReturnButton,
  SandboxSheet,
  type SandboxStep,
  useThreadMachineName,
} from "./SandboxSheet";
import { SandboxSwitch, StartSandboxAgain, SwitchToMachine } from "./SandboxSwitch";

/** Above the composer: the sandbox this thread runs in or left, and nothing on any other thread. */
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
    <View className="px-4 pb-2">
      <SandboxSwitch
        key={status.switching?.clientRequestId}
        threadRef={threadRef}
        status={status}
      />
    </View>
  ) : null;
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
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [step, setStep] = useState<SandboxStep | null>(null);
  const name = status.targetName;
  const connection = status.connection;
  const host = useSandboxHostName(threadRef.environmentId)(binding.environmentId);
  const sandbox = name ? computeShortName(name) : gt`Sandbox`;
  const left = computeTimeLeft(status, useNowMinuteMs(), m);
  const unsaved = connection === "ready" && status.saveProblem !== undefined;
  const state = unsaved ? m(COMPUTE_NOT_SAVED) : computeStateLabel(binding, connection, m);
  const attention = computeNeedsAttention(binding, status) || unsaved || left?.soon === true;
  return (
    <View className="px-4 pb-2">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={gt`Runs in a sandbox: ${{ sandbox }}, ${{ state }}`}
        className="flex-row items-center gap-2 py-1 active:opacity-70"
        onPress={() => setExpanded((current) => !current)}
      >
        <SymbolView
          name="server.rack"
          size={12}
          tintColorClassName={attention ? "accent-warning-foreground" : "accent-foreground-muted"}
        />
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {sandbox} · {left?.soon && !unsaved ? left.label : state}
        </Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={10}
          tintColorClassName="accent-icon-subtle"
        />
      </Pressable>
      {startShown ? null : (
        <>
          <SandboxNote threadRef={threadRef} status={status} binding={binding} open={setStep} />
          <SandboxMove
            key={status.move?.clientRequestId}
            threadRef={threadRef}
            status={status}
            binding={binding}
          />
          <SandboxSwitch
            key={status.switching?.clientRequestId}
            threadRef={threadRef}
            status={status}
          />
        </>
      )}
      {expanded ? (
        <SandboxDetails
          threadRef={threadRef}
          status={status}
          binding={binding}
          host={host}
          left={left}
          open={setStep}
        />
      ) : null}
      {step ? (
        <SandboxSheet threadRef={threadRef} initial={step} onClose={() => setStep(null)} />
      ) : null}
    </View>
  );
}

/** What happened to a sandbox that is not ready, and what is saved of it. */
function SandboxNote({
  threadRef,
  status,
  binding,
  open,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly open: (step: SandboxStep) => void;
}) {
  const { connection, continues = false } = status;
  const m = useMessages();
  const lost = connection === "stopped" || connection === "unreachable";
  const note = computeConnectionNote(binding, status, savedAtLabel, m);
  return note ? (
    <View accessibilityLiveRegion="polite" className="gap-0.5 pl-5 pb-1">
      <Text className="text-xs text-foreground">{note.title}</Text>
      <Text className="text-xs text-foreground-muted">{note.detail}</Text>
      {lost && !continues ? (
        <View className="-ml-5 flex-row flex-wrap">
          <MoveButton threadRef={threadRef} status={status} binding={binding} />
          <ReturnButton
            environmentId={threadRef.environmentId}
            tone="text"
            size="compact"
            onPress={() => open("return")}
          />
        </View>
      ) : null}
      <StartSandboxAgain
        key={status.switching?.clientRequestId}
        threadRef={threadRef}
        status={status}
      />
    </View>
  ) : null;
}

/** Opens the choice of the sandbox the thread goes on in, for those who may move it. */
function MoveButton({
  threadRef,
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const actions = computeActions(binding, status.connection);
  const allowed = useAtomValue(computeEnvironment.move.permissionAtom(threadRef.environmentId));
  return allowed && (actions.has("move") || actions.has("replace")) ? (
    <Button
      label={status.connection === "stopped" ? gt`Choose a sandbox…` : gt`Move to another sandbox…`}
      tone="text"
      size="compact"
      disabled={computeMoving(status)}
      onPress={() => navigation.navigate("ThreadSandboxChoice", threadRef)}
    />
  ) : null;
}

/** How a move to another sandbox goes. Keyed by the move, so what one request said ends with it. */
function SandboxMove({
  threadRef: { environmentId, threadId },
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.move.permissionAtom(environmentId));
  const machine = useThreadMachineName(environmentId);
  const send = useAtomCommand(computeEnvironment.move, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const note = computeMoveNote(status, machine, m);
  if (note === null) return null;
  const { move } = status;
  const moving = computeMoving(status);
  const withoutFiles = computeMoveWithout(status);
  const givesUp = move?.unsaved === "approval" ? withoutFiles : undefined;
  const change = async (to: ComputeMoveTo | null) => {
    setPending(true);
    setError(null);
    const result = await send({
      environmentId,
      input: {
        threadId,
        bindingRevision: binding.revision,
        to,
        ...(to && withoutFiles ? { withoutFiles } : {}),
      },
    });
    setPending(false);
    if (result._tag === "Failure") setError(computeRequestError(result, m));
  };
  return (
    <View accessibilityLiveRegion="polite" className="gap-0.5 pl-5 pb-1">
      <Text className="text-xs text-foreground">{note.title}</Text>
      <Text className="text-xs text-foreground-muted">{note.detail}</Text>
      {move?.unsaved === "approval" ? (
        <SaveToo
          key={status.savedAtMs}
          threadRef={{ environmentId, threadId }}
          status={status}
          binding={binding}
        />
      ) : null}
      {error ? <Text className="text-xs text-danger-foreground">{error}</Text> : null}
      {move && allowed && binding.state === "bound" ? (
        <View className="-ml-5 flex-row flex-wrap">
          {moving ? null : (
            <Button
              label={givesUp ? gt`Move anyway` : gt`Try again`}
              tone="text"
              size="compact"
              disabled={pending}
              onPress={() =>
                void (givesUp
                  ? Dialog.confirm({
                      title: gt`Move anyway?`,
                      message: [
                        computeMoveLeavesLabel(status, m),
                        ...computeLeftOutLines(givesUp, binding.roots, m),
                      ].join("\n"),
                      confirmText: gt`Move anyway`,
                      onConfirm: () => void change(move.to),
                    })
                  : change(move.to))
              }
            />
          )}
          <Button
            label={moving ? gt`Cancel` : gt`Dismiss`}
            tone="text"
            size="compact"
            disabled={pending}
            onPress={() => void change(null)}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Saves what the last save left out, once a person has said yes to the files it asks for. */
export function SaveToo({
  threadRef: { environmentId, threadId },
  status: { connection, leftOut, saveProblem },
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.capture.permissionAtom(environmentId));
  const capture = useAtomCommand(computeEnvironment.capture, { reportFailure: false });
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
    const result = await capture({
      environmentId,
      input: {
        threadId,
        bindingRevision: binding.revision,
        ...(approved ? { exceptions: approved } : {}),
      },
    });
    setPending(false);
    if (result._tag === "Failure") {
      setError(computeRequestError(result, m));
      return;
    }
    if (result.value.kind !== "approval") return;
    const { exceptions } = result.value;
    void Dialog.confirm({
      title: gt`Include these files in the snapshot?`,
      message: [
        computeLeftOutNames(computeApprovalFiles(exceptions, leftOut), m, NAMED_TO_APPROVE),
        m(COMPUTE_APPROVAL_NOTE),
      ].join("\n\n"),
      confirmText: gt`Include and take snapshot`,
      onConfirm: () => void save(exceptions),
    });
  };
  return (
    <View className="-ml-5">
      <Button
        label={gt({
          context: "button that opens a confirmation, about files that were not saved",
        })`Save too…`}
        tone="text"
        size="compact"
        loading={pending}
        onPress={() => void save()}
      />
      {error ? <Text className="pl-5 text-xs text-danger-foreground">{error}</Text> : null}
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
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.closePort.permissionAtom(environmentId));
  const closePort = useAtomCommand(computeEnvironment.closePort, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = async (localPort: number) => {
    setPending(true);
    setError(null);
    const result = await closePort({ environmentId, input: { threadId, localPort } });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(computeErrorMessage(squashAtomCommandFailure(result), m));
  };
  return (
    <View>
      {ports.map((port) => (
        <View key={port.localPort} className="flex-row items-center gap-2">
          <Text className="min-w-0 flex-1 text-xs text-foreground">
            {computePortLabel(port, m)}
          </Text>
          {allowed ? (
            <Button
              label={gt({ context: "verb, close an open network port" })`Close`}
              accessibilityLabel={gt`Close localhost:${{ port: port.localPort }}`}
              tone="text"
              size="compact"
              disabled={pending}
              onPress={() => void close(port.localPort)}
            />
          ) : null}
        </View>
      ))}
      <Text className="text-xs text-foreground-muted">{m(COMPUTE_PORTS_NOTE)}</Text>
      {error ? <Text className="text-xs text-danger-foreground">{error}</Text> : null}
    </View>
  );
}

function SandboxDetails({
  threadRef: { environmentId, threadId },
  status,
  binding,
  host,
  left,
  open,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly host: string;
  readonly left: ReturnType<typeof computeTimeLeft>;
  readonly open: (step: SandboxStep) => void;
}) {
  const gt = useGT();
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
  const sharer = useThreadShell(other ? { environmentId, threadId: other } : null);
  const machine = useThreadMachineName(environmentId);
  const digest = binding.snapshotDigest;
  const { data: page } = useEnvironmentQuery(
    digest === null
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: SAVED_FILES_SHOWN },
        }),
  );
  return (
    <View className="gap-1 pl-5">
      {name ? <Text className="text-xs text-foreground-muted">{name}</Text> : null}
      <Text className="text-xs text-foreground-muted">
        {computeProviderName(binding.provider, m, status.adapterName)} · {host}
      </Text>
      {binding.roots.map((root) => (
        <Text key={root} className="font-mono text-xs text-foreground-muted">
          {root}
        </Text>
      ))}
      {left ? <Text className="text-xs text-foreground-muted">{left.label}</Text> : null}
      {left?.reason ? <Text className="text-xs text-warning-foreground">{left.reason}</Text> : null}
      {connection === "ready" && saveProblem ? (
        <Text accessibilityLiveRegion="polite" className="text-xs text-warning-foreground">
          {computeSaveProblemLabel(saveProblem, savedAtMs, savedAtLabel, m)}
        </Text>
      ) : connection === "ready" && savedAtMs !== undefined ? (
        <Text className="text-xs text-foreground-muted">
          {gt`Files saved ${{ time: savedAtLabel(savedAtMs) }}`}
        </Text>
      ) : null}
      {connection === "ready" && leftOut ? (
        <>
          <Text className="text-xs text-warning-foreground">{computeLeftOutLabel(leftOut, m)}</Text>
          <SaveToo
            key={status.savedAtMs}
            threadRef={{ environmentId, threadId }}
            status={status}
            binding={binding}
          />
        </>
      ) : null}
      {status.stayed ? (
        <Text className="text-xs text-foreground-muted">
          {computeStayedLabel(status.stayed, machine, m)}
        </Text>
      ) : null}
      {other ? (
        <Text className="text-xs text-foreground-muted">
          {computeSharedLabel(sharedWith.length, sharer?.title, m)}
        </Text>
      ) : null}
      {ports ? <OpenPorts threadRef={{ environmentId, threadId }} ports={ports} /> : null}
      {reason ? <Text className="text-xs text-foreground-muted">{reason}</Text> : null}
      {binding.state === "bound" && binding.skillDigest === null ? (
        <Text className="text-xs text-foreground-muted">{m(NO_SANDBOX_SKILLS)}</Text>
      ) : null}
      {binding.failure ? (
        <Text accessibilityLiveRegion="polite" className="text-xs text-danger-foreground">
          {computeFailureCopy(binding.failure, m)}
        </Text>
      ) : null}
      {page && page.entries.length > 0 ? <SavedFiles page={page} /> : null}
      {page && page.snapshot.withheldCount > 0 ? (
        <Text className="text-xs text-warning-foreground">
          {computeWithheldLabel(
            page.snapshot.withheldCount,
            page.withheld.map(({ path }) => path),
            m,
          )}
        </Text>
      ) : null}
      <SandboxActions
        threadRef={{ environmentId, threadId }}
        status={status}
        binding={binding}
        open={open}
      />
      <SwitchToMachine
        key={status.switching?.clientRequestId}
        threadRef={{ environmentId, threadId }}
        status={status}
      />
    </View>
  );
}

/** What a person can do with the sandbox here. Making and sharing one stays on the web. */
function SandboxActions({
  threadRef,
  status,
  binding,
  open,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly open: (step: SandboxStep) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const mayBring = useAtomValue(computeEnvironment.bringCommits.permissionAtom(environmentId));
  const mayLeave = useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId));
  const [more, setMore] = useState(false);
  const { work } = status;
  const commits = work ? computeWorkLabel(work, m) : null;
  const uncommitted = commits === null ? (work?.uncommitted ?? 0) : 0;
  const takesMessage = useAtomValue(computeReturnAtom(environmentId));
  const pullRequest = useThreadPr(useThreadShell(threadRef));
  return (
    <>
      {uncommitted > 0 ? (
        <Text className="text-xs text-foreground-muted">
          {gt`${plural({ count: uncommitted }, { one: part`${{ count: uncommitted }} uncommitted file`, other: part`${{ count: uncommitted }} uncommitted files` })}`}
        </Text>
      ) : null}
      <View className="-ml-5 flex-row flex-wrap">
        {commits !== null || (uncommitted > 0 && takesMessage) ? (
          <Button
            label={commits ?? gt`Commit…`}
            tone="text"
            size="compact"
            disabled={!mayBring}
            onPress={() => open("commits")}
          />
        ) : uncommitted > 0 ? (
          <Button
            label={gt`Ask the agent to commit`}
            tone="text"
            size="compact"
            onPress={() => askAgent(threadRef, COMMIT_PROMPT)}
          />
        ) : null}
        {commits === null && work?.branchState === "pushed" && pullRequest === null ? (
          <Button
            label={gt`Ask for a pull request`}
            tone="text"
            size="compact"
            onPress={() => askAgent(threadRef, pullRequestPrompt(work.branch))}
          />
        ) : null}
        <MoveButton threadRef={threadRef} status={status} binding={binding} />
        {more ? (
          <ReturnButton
            environmentId={environmentId}
            tone="text"
            size="compact"
            onPress={() => open("return")}
          />
        ) : mayLeave ? (
          <Button
            label={gt({ context: "menu with more actions" })`More`}
            tone="text"
            size="compact"
            onPress={() => setMore(true)}
          />
        ) : null}
      </View>
    </>
  );
}

const SAVED_FILES_SHOWN = 20;

/** What the thread had changed at its last save. The web and desktop list all of a long one. */
function SavedFiles({ page: { entries, snapshot } }: { readonly page: ComputeSnapshotPage }) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const files = computeSavedFiles(entries, m);
  const rest = snapshot.pathCount - entries.length;
  return (
    <View className="gap-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={8}
        onPress={() => setOpen(!open)}
        className="flex-row items-center gap-1 self-start"
      >
        <Text className="text-xs text-foreground-muted">
          <T>Saved files</T>
        </Text>
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={10}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
      {open
        ? files.map(({ key, label }) => (
            <Text key={key} className="font-mono text-xs text-foreground-muted">
              {label}
            </Text>
          ))
        : null}
      {open && rest > 0 ? (
        <Text className="text-xs text-foreground-muted">{gt`and ${{ rest }} more`}</Text>
      ) : null}
    </View>
  );
}
