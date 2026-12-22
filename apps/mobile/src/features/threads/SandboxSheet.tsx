import { useAtomValue } from "@effect/atom-react";
import {
  computeErrorMessage,
  computeLeftOutLines,
  computeSavedWayOn,
  computeWithheldLabel,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import {
  COMMIT_PROMPT,
  COMPUTE_NEW_SAVE,
  COMPUTE_RETURN_DENIED,
  type ComputeCommitsNotice,
  computeCantCommitLabel,
  computeCommitsNotice,
  computeCommitsState,
  computeNotCommittedLabel,
  computeLastSaveLabel,
  computeReturnClashTitle,
  computeReturnFailure,
  computeReturnLoss,
  computeReturnNote,
  type ComputeReturnRefusal,
  computeReturnState,
  computeStayedNotice,
  computeUncommittedLostLabel,
  gitHost,
  pullRequestPrompt,
  shortCommit,
} from "@t3tools/client-runtime/state/compute-work";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSourceControlWriteScope,
  type ComputeBinding,
  type ComputeBindingStatus,
  type ComputeCommits,
  type ComputeLeftOut,
  type ComputeSnapshotPage,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button, type ButtonProps } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Sheet } from "../../components/ui/Sheet";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { computeEnvironment, computeReturnAtom, useThreadCompute } from "../../state/compute";
import { useThreadShell } from "../../state/entities";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";

export type SandboxStep = "commits" | "return";

interface StepProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly machine: string;
  readonly request: ReturnType<typeof useSandboxRequest>;
  readonly go: (step: SandboxStep) => void;
  readonly onClose: () => void;
}

/** The machine a thread returns to from its sandbox. */
export function useThreadMachineName(environmentId: EnvironmentId) {
  const gt = useGT();
  return (
    useAtomValue(environmentIdentitiesAtom).find((known) => known.environmentId === environmentId)
      ?.label ?? gt`This machine`
  );
}

/** Puts a request to the agent below what the composer holds, to read before it is sent. */
export function askAgent({ environmentId, threadId }: ScopedThreadRef, prompt: string) {
  const draftKey = scopedThreadKey(environmentId, threadId);
  const text = getComposerDraftSnapshot(draftKey).text.trimEnd();
  if (text.endsWith(prompt)) return;
  setComposerDraftText(draftKey, text === "" ? prompt : `${text}\n\n${prompt}`);
}

/** Sends what a sheet asks for, and says there how it ended. */
export function useSandboxRequest() {
  const gt = useGT();
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a request that outlives the sheet tells how it ended in an alert
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  /** Says it in an alert if the sheet was closed meanwhile. */
  const tellIfClosed = (message: string, title = gt`Sandbox`) => {
    if (!shown.current) Dialog.alert(title, message);
  };
  /** `onDone` runs only while the sheet is open. */
  const send = async <A, E>(
    result: Promise<AtomCommandResult<A, E>>,
    onDone?: (value: A) => void,
  ) => {
    setPending(true);
    setError(null);
    const settled = await result;
    setPending(false);
    if (settled._tag === "Success") {
      if (shown.current) onDone?.(settled.value);
    } else if (!isAtomCommandInterrupted(settled)) {
      const message = computeErrorMessage(squashAtomCommandFailure(settled), m);
      setError(message);
      tellIfClosed(message);
    }
    return settled;
  };
  return { pending, error, send, tellIfClosed };
}

/** Opens the sheet below on `return`, for those who may return the thread. */
export function ReturnButton({
  environmentId,
  ...button
}: { readonly environmentId: EnvironmentId } & Omit<ButtonProps, "label">) {
  const gt = useGT();
  const machine = useThreadMachineName(environmentId);
  return useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId)) ? (
    <Button {...button} label={gt`Return to ${{ machine }}…`} />
  ) : null;
}

/** Belongs where the thread's sandbox is shown: a button inside can go while the sheet is open. */
export function SandboxSheet({
  threadRef,
  initial,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initial: SandboxStep;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const machine = useThreadMachineName(threadRef.environmentId);
  const status = useThreadCompute(threadRef);
  const bringsWork = useAtomValue(computeReturnAtom(threadRef.environmentId));
  const [step, setStep] = useState(initial);
  const request = useSandboxRequest();
  if (!status?.binding) return null;
  const props = { threadRef, status, binding: status.binding, machine, request, onClose };
  return (
    <Sheet
      title={step === "commits" ? gt`Commits from the sandbox` : gt`Return to ${{ machine }}?`}
      onClose={onClose}
    >
      <ScrollView
        nestedScrollEnabled
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) }}
        keyboardShouldPersistTaps="handled"
      >
        {step === "commits" ? (
          <Commits {...props} go={setStep} />
        ) : bringsWork ? (
          <ReturnWithWork {...props} go={setStep} />
        ) : (
          <Return {...props} go={setStep} />
        )}
      </ScrollView>
    </Sheet>
  );
}

export function Footer({
  error,
  children,
}: {
  readonly error: string | null;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-2.5">
      {error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
      {children}
    </View>
  );
}

/** Offers to take the sandbox's work along, as the web's dialog does. */
function ReturnWithWork({
  threadRef,
  status,
  binding,
  machine,
  request: { pending, error, send, tellIfClosed },
  go,
  onClose,
}: StepProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const ownWorktree = useThreadShell(threadRef)?.worktreePath != null;
  const { leftOut, connection } = status;
  const allowed = useAtomValue(computeEnvironment.returnToMachine.permissionAtom(environmentId));
  const denied = useEnvironmentScopeDenied(environmentId, AuthSourceControlWriteScope);
  const unbind = useAtomCommand(computeEnvironment.unbind, { reportFailure: false });
  const returnToMachine = useAtomCommand(computeEnvironment.returnToMachine, {
    reportFailure: false,
  });
  const input = { threadId, bindingRevision: binding.revision };
  const query = useEnvironmentQuery(computeEnvironment.commits({ environmentId, input }));
  const page = useSandboxSnapshot(threadRef, binding.snapshotDigest);
  const [changes, setChanges] = useState(true);
  const [refused, setRefused] = useState<ComputeReturnRefusal | null>(null);
  const [hadLastSave, setHadLastSave] = useState(false);
  const { found, clash, next, newWorktree, canLeaveIt, fromLastSave, outdated } =
    computeReturnState(query.data, refused, { unread: query.error !== null, denied, connection });
  if (query.data?.savedAtMs !== undefined && !hadLastSave) setHadLastSave(true);
  const readAgain = useEffectEvent(query.refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sandbox stopped answering or answers again, so its files are read again
  useEffect(() => {
    if (outdated) readAgain();
  }, [outdated]);
  const lost = changes ? 0 : (found?.uncommitted ?? 0);

  const bring = async () => {
    const result = await send(
      returnToMachine({
        environmentId,
        input: {
          ...input,
          changes,
          ...(newWorktree ? { newWorktree } : {}),
          ...(fromLastSave ? { fromLastSave } : {}),
        },
      }),
      (value) => (value.kind === "returned" ? onClose() : setRefused(value)),
    );
    if (result._tag === "Failure") {
      const failed = isAtomCommandInterrupted(result)
        ? null
        : computeReturnFailure(squashAtomCommandFailure(result));
      if (failed) setRefused(failed);
      return;
    }
    const { value } = result;
    if (value.kind === "clash")
      tellIfClosed(
        value.inNewWorktree
          ? value.files.join("\n")
          : gt`Nothing was changed. A new worktree keeps both.`,
        computeReturnClashTitle(value, m),
      );
    else if (value.kind === "problems") tellIfClosed(gt`The sandbox’s work can’t come along`);
    else {
      const stayed = computeStayedNotice(value, lost, m);
      if (stayed) Dialog.alert(stayed.title, stayed.detail);
    }
  };
  const leave = canLeaveIt ? (
    <Button
      label={gt`Return without them`}
      fullWidth
      disabled={pending}
      onPress={() => void send(unbind({ environmentId, input }), onClose)}
    />
  ) : null;
  const close = (
    <Button
      label={pending ? gt({ context: "button that closes the dialog" })`Close` : gt`Cancel`}
      fullWidth
      onPress={onClose}
    />
  );

  if (next === "see_why" || next === "read_again")
    return (
      <>
        <Text className="text-sm font-t3-bold text-foreground">
          <T>The sandbox’s work can’t come along</T>
        </Text>
        {found === null ? <Text className="text-sm text-foreground">{query.error}</Text> : null}
        <ReturnLoss found={found} status={status} page={page} />
        <Footer error={error}>
          {next === "read_again" ? (
            <Button
              label={gt`Try again`}
              tone="primary"
              fullWidth
              disabled={pending}
              onPress={query.refresh}
            />
          ) : (
            <Button
              label={gt`See why`}
              tone="primary"
              fullWidth
              disabled={pending}
              onPress={() => go("commits")}
            />
          )}
          {leave}
          {close}
        </Footer>
      </>
    );
  return (
    <>
      {found === null ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {gt`Loading commits`}
        </Text>
      ) : (
        <>
          {clash ? (
            <View
              accessibilityRole="alert"
              className="gap-1 rounded-xl border border-warning-border bg-warning p-3"
            >
              <Text className="text-sm font-t3-bold text-warning-foreground">
                {computeReturnClashTitle(clash, m)}
              </Text>
              <Files files={clash.files} count={clash.count} color="text-warning-foreground" />
              {clash.inNewWorktree ? null : (
                <Text className="text-sm text-warning-foreground">
                  <T>Nothing was changed. A new worktree keeps both.</T>
                </Text>
              )}
            </View>
          ) : null}
          {found.savedAtMs !== undefined ? (
            canLeaveIt ? null : (
              <Text
                className={
                  status.changedSinceSave
                    ? "text-sm text-warning-foreground"
                    : "text-sm text-foreground-muted"
                }
              >
                {computeLastSaveLabel(savedAtLabel(found.savedAtMs), status, m)}
              </Text>
            )
          ) : hadLastSave && connection === "ready" ? (
            <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
              {m(COMPUTE_NEW_SAVE)}
            </Text>
          ) : null}
          <Text className="text-sm text-foreground">
            {computeReturnNote(
              found,
              { changes, inOwnWorktree: ownWorktree && !newWorktree },
              machine,
              m,
            )}
          </Text>
          {found.uncommitted > 0 ? (
            <SwitchRow
              label={gt`${plural({ count: found.uncommitted }, { one: part`Take ${{ count: found.uncommitted }} uncommitted file along`, other: part`Take ${{ count: found.uncommitted }} uncommitted files along` })}`}
              value={changes}
              disabled={pending}
              onChange={(value) => {
                setChanges(value);
                setRefused(null);
              }}
            />
          ) : null}
          {lost > 0 ? (
            <Text className="text-sm text-warning-foreground">
              {computeUncommittedLostLabel(lost, m)}
            </Text>
          ) : null}
          {canLeaveIt ? null : (
            <>
              <Text className="text-sm text-foreground-muted">
                <T>
                  Files Git ignores, other branches and stashes don’t come along. They are lost when
                  the sandbox stops.
                </T>
              </Text>
              <Withheld page={page} />
              {leftOut ? (
                <LeftOutFiles
                  title={gt`These files don’t come along either:`}
                  leftOut={leftOut}
                  roots={binding.roots}
                />
              ) : null}
            </>
          )}
        </>
      )}
      {denied ? <Text className="text-sm text-foreground">{m(COMPUTE_RETURN_DENIED)}</Text> : null}
      {canLeaveIt ? <ReturnLoss found={found} status={status} page={page} /> : null}
      <Footer error={error}>
        <Button
          label={next === "try_again" ? gt`Try again` : gt`Return to ${{ machine }}`}
          tone="primary"
          fullWidth
          loading={pending}
          disabled={!allowed || found === null}
          onPress={() => void bring()}
        />
        {leave}
        {close}
      </Footer>
    </>
  );
}

/** What `Return without them` gives up. */
function ReturnLoss({
  found,
  status: { leftOut, changedSinceSave },
  page,
}: {
  readonly found: ComputeCommits | null;
  readonly status: ComputeBindingStatus;
  readonly page: ComputeSnapshotPage | null;
}) {
  const m = useMessages();
  const { title, lines } = computeReturnLoss(
    found,
    {
      leftOut,
      withheldCount: page?.snapshot.withheldCount,
      withheld: page?.withheld.map(({ path }) => path),
      savedAt: found?.savedAtMs === undefined ? undefined : savedAtLabel(found.savedAtMs),
      changedSinceSave,
    },
    m,
  );
  return (
    <View className="gap-1 rounded-xl border border-warning-border bg-warning p-3">
      <Text className="text-sm font-t3-bold text-warning-foreground">{title}</Text>
      {lines.map((line) => (
        <Text key={line} className="text-sm text-warning-foreground">
          {line}
        </Text>
      ))}
    </View>
  );
}

/** Every file the server named: what a person gives up has to have been on the screen. */
export function LeftOutFiles({
  title,
  leftOut,
  roots,
}: {
  readonly title: string;
  readonly leftOut: ComputeLeftOut;
  readonly roots: readonly string[];
}) {
  const m = useMessages();
  return (
    <View className="gap-1">
      <Text className="text-sm text-warning-foreground">{title}</Text>
      <Text className="font-mono text-xs text-warning-foreground">
        {computeLeftOutLines(leftOut, roots, m).join("\n")}
      </Text>
    </View>
  );
}

/** The first of `count` files, by path. */
function Files({
  files,
  count,
  color,
}: {
  readonly files: readonly string[];
  readonly count: number;
  readonly color: string;
}) {
  const gt = useGT();
  return files.length === 0 ? null : (
    <Text className={`font-mono text-xs ${color}`}>
      {[
        ...files,
        ...(count > files.length ? [gt`and ${{ rest: count - files.length }} more`] : []),
      ].join("\n")}
    </Text>
  );
}

export function SwitchRow({
  label,
  value,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  return (
    <View className="flex-row items-center justify-between gap-3">
      <Text className="shrink text-sm text-foreground">{label}</Text>
      <ThemedSwitch
        accessibilityLabel={label}
        disabled={disabled}
        onValueChange={onChange}
        value={value}
      />
    </View>
  );
}

export const useSandboxSnapshot = (
  { environmentId, threadId }: ScopedThreadRef,
  digest: ComputeBinding["snapshotDigest"],
) =>
  useEnvironmentQuery(
    digest === null
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: 1 },
        }),
  ).data;

/** Names the files with credentials, which no snapshot takes. */
export function Withheld({ page }: { readonly page: ComputeSnapshotPage | null }) {
  const m = useMessages();
  return page && page.snapshot.withheldCount > 0 ? (
    <Text className="text-sm text-warning-foreground">
      {computeWithheldLabel(
        page.snapshot.withheldCount,
        page.withheld.map(({ path }) => path),
        m,
      )}
    </Text>
  ) : null;
}

/** The return on a server without `compute.return`: nothing comes along. */
function Return({ threadRef, status, binding, machine, request, go, onClose }: StepProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const unbind = useAtomCommand(computeEnvironment.unbind, { reportFailure: false });
  const count = status.work?.newCommits ?? 0;
  const wayOn = computeSavedWayOn(binding, status, m);
  return (
    <>
      {count > 0 ? (
        <View className="gap-1">
          <Text className="text-sm text-foreground">
            {gt`${plural({ count }, { one: part`${{ count }} commit stays in the sandbox.`, other: part`${{ count }} commits stay in the sandbox.` })}`}
          </Text>
          <View className="-ml-5">
            <Button
              label={status.work?.remote ? gt`Push them first` : gt`Get them first`}
              tone="text"
              size="compact"
              disabled={request.pending}
              onPress={() => go("commits")}
            />
          </View>
        </View>
      ) : null}
      <Text className="text-sm text-foreground">
        {status.connection === "stopped"
          ? gt`The thread continues with its files on ${{ machine }}. Changes made in the sandbox don’t come along.`
          : gt`The thread continues with its files on ${{ machine }}. Files changed in the sandbox stay in the sandbox.`}
      </Text>
      {wayOn ? <Text className="text-sm text-foreground">{wayOn}</Text> : null}
      <Footer error={request.error}>
        <Button
          label={gt`Return to ${{ machine }}`}
          tone="primary"
          fullWidth
          loading={request.pending}
          onPress={() =>
            void request.send(
              unbind({ environmentId, input: { threadId, bindingRevision: binding.revision } }),
              onClose,
            )
          }
        />
        <Button label={gt`Cancel`} fullWidth disabled={request.pending} onPress={onClose} />
      </Footer>
    </>
  );
}

/** Lists the sandbox's new commits and brings them to a branch of the project. */
function Commits({ threadRef, status: { work }, binding, machine, request, onClose }: StepProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.bringCommits.permissionAtom(environmentId));
  const takesMessage = useAtomValue(computeReturnAtom(environmentId));
  const bringCommits = useAtomCommand(computeEnvironment.bringCommits, { reportFailure: false });
  const query = useEnvironmentQuery(
    computeEnvironment.commits({
      environmentId,
      input: { threadId, bindingRevision: binding.revision },
    }),
  );
  const [refused, setRefused] = useState<ComputeCommits | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [typedMessage, setTypedMessage] = useState("");
  const [pushing, setPushing] = useState(false);
  const [done, setDone] = useState<{
    readonly branch: string;
    readonly push: boolean;
    readonly left: string | null;
  } | null>(null);
  const { pending, send, tellIfClosed } = request;

  const found = refused ?? query.data;
  const remote = work?.remote ?? null;
  const { branch, fixed, blocked, settled, goes, message } = computeCommitsState(
    found,
    typed,
    work ?? {},
    typedMessage,
  );

  const ask = (prompt: string) => {
    askAgent(threadRef, prompt);
    onClose();
  };
  const doneLabel = (name: string, push: boolean) =>
    push ? gt`Pushed ${{ branch: name }}` : gt`${{ branch: name }} is on ${{ machine }}`;
  const bring = async (push: boolean) => {
    if (found === null) return;
    setPushing(push);
    const result = await send(
      bringCommits({
        environmentId,
        input: {
          threadId,
          bindingRevision: binding.revision,
          branch,
          expectedHead: found.head,
          push,
          ...(message ? { message } : {}),
        },
      }),
    );
    if (result._tag === "Failure") {
      setRefused(null);
      query.refresh();
    } else if (result.value.problems.length > 0 || result.value.pushProblem) {
      setRefused(result.value);
      const refusal = computeCommitsNotice(result.value, remote, machine, m);
      if (refusal)
        tellIfClosed([refusal.output, ...refusal.lines].filter(Boolean).join("\n"), refusal.title);
    } else {
      const { branch: at, leftOut } = result.value;
      const left = message && leftOut ? computeNotCommittedLabel(leftOut, m) : null;
      setDone({ branch: at, push, left });
      tellIfClosed([doneLabel(at, push), left].filter(Boolean).join("\n"));
    }
  };

  const close = (
    <Button
      label={gt({ context: "button that closes the dialog" })`Close`}
      fullWidth
      onPress={onClose}
    />
  );
  if (done !== null)
    return (
      <>
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
          {doneLabel(done.branch, done.push)}
        </Text>
        {done.left === null ? null : (
          <Text className="text-sm text-warning-foreground">{done.left}</Text>
        )}
        <Footer error={request.error}>
          {done.push ? (
            <Button
              label={gt`Ask for a pull request`}
              tone="primary"
              fullWidth
              onPress={() => ask(pullRequestPrompt(done.branch))}
            />
          ) : null}
          {close}
        </Footer>
      </>
    );
  if (found === null)
    return (
      <>
        <Text
          accessibilityLiveRegion="polite"
          className={query.error === null ? "text-sm text-foreground-muted" : "text-sm"}
        >
          {query.error === null ? gt`Loading commits` : gt`Couldn’t read the commits`}
        </Text>
        {query.error === null ? null : (
          <Text className="text-sm text-foreground-muted">{query.error}</Text>
        )}
        <Footer error={request.error}>
          {query.error === null ? null : (
            <Button label={gt`Try again`} tone="primary" fullWidth onPress={query.refresh} />
          )}
          <Button label={gt`Cancel`} fullWidth onPress={onClose} />
        </Footer>
      </>
    );

  const notice = computeCommitsNotice(found, remote, machine, m);
  return (
    <>
      {notice ? <Notice notice={notice} ask={ask} /> : null}
      {found.savedAtMs === undefined ? null : (
        <Text className="text-sm text-foreground-muted">
          {gt`From the last saved files (${{ time: savedAtLabel(found.savedAtMs) }})`}
        </Text>
      )}
      {settled ? (
        <Text className="text-sm text-foreground">
          {found.pushed
            ? gt`Everything is pushed.`
            : found.applied
              ? gt`Everything is on ${{ machine }}.`
              : gt`The sandbox has no new commits.`}
        </Text>
      ) : (
        <View className="gap-1.5">
          <Text className="text-sm text-foreground-muted">
            <T context="noun, a Git branch">Branch</T>
          </Text>
          <TextInput
            accessibilityLabel={gt({ context: "noun, a Git branch" })`Branch`}
            className="font-mono text-sm"
            value={typed ?? found.branch}
            editable={!pending && !fixed}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            onChangeText={setTyped}
          />
        </View>
      )}
      {found.commits.length === 0 ? null : (
        <View accessibilityLabel={gt`Commits`}>
          {found.commits.map(({ id, subject, files }) => (
            <View key={id} className="gap-0.5 border-b border-border py-2.5">
              <Text className="text-sm text-foreground">{subject}</Text>
              <Text className="text-xs text-foreground-muted">
                {shortCommit(id)}
                {" · "}
                {gt`${plural({ count: files }, { one: part`${{ count: files }} file`, other: part`${{ count: files }} files` })}`}
              </Text>
            </View>
          ))}
        </View>
      )}
      {found.uncommitted === 0 ? null : (
        <View className="gap-1">
          <Text className="text-sm text-foreground">
            {message
              ? gt`${plural({ count: goes }, { one: part`${{ count: goes }} uncommitted file goes along as a commit`, other: part`${{ count: goes }} uncommitted files go along as one commit` })}`
              : gt`${plural({ count: found.uncommitted }, { one: part`${{ count: found.uncommitted }} uncommitted file stays in the sandbox`, other: part`${{ count: found.uncommitted }} uncommitted files stay in the sandbox` })}`}
          </Text>
          {goes === 0 ? null : (
            <View className="-ml-5">
              <Button
                label={gt`Ask the agent to commit`}
                tone="text"
                size="compact"
                disabled={pending}
                onPress={() => ask(COMMIT_PROMPT)}
              />
            </View>
          )}
          {found.leftOut ? (
            <Text className="text-sm text-warning-foreground">
              {computeCantCommitLabel(found.leftOut, m)}
            </Text>
          ) : null}
          {!takesMessage || goes === 0 || (blocked && branch !== "") ? null : (
            <TextInput
              accessibilityLabel={gt`Commit message`}
              placeholder={gt`Commit message`}
              className="text-sm"
              value={typedMessage}
              editable={!pending}
              onChangeText={setTypedMessage}
            />
          )}
          {!takesMessage || blocked || !found.uncommittedFiles ? null : (
            <Files files={found.uncommittedFiles} count={goes} color="text-foreground-muted" />
          )}
        </View>
      )}
      {settled || remote === null ? null : (
        <Text className="text-xs text-foreground-muted">
          <T>Git hooks don’t run.</T>
        </Text>
      )}
      <Footer error={request.error}>
        {settled ? (
          close
        ) : (
          <>
            {remote === null ? null : (
              <Button
                label={
                  found.pushProblem
                    ? gt`Try again`
                    : message
                      ? gt`Commit and push to ${{ git: gitHost(remote) }}`
                      : gt`Push to ${{ git: gitHost(remote) }}`
                }
                tone="primary"
                fullWidth
                loading={pending && pushing}
                disabled={!allowed || pending || blocked}
                onPress={() => void bring(true)}
              />
            )}
            {found.applied && message === "" ? null : (
              <Button
                label={
                  message ? gt`Commit and bring to ${{ machine }}` : gt`Bring to ${{ machine }}`
                }
                tone={remote === null ? "primary" : "secondary"}
                fullWidth
                loading={pending && !pushing}
                disabled={!allowed || pending || blocked}
                onPress={() => void bring(false)}
              />
            )}
            {found.applied || pending ? (
              close
            ) : (
              <Button label={gt`Cancel`} fullWidth onPress={onClose} />
            )}
          </>
        )}
      </Footer>
    </>
  );
}

/** Why the commits can't go as they are, with the way on. */
function Notice({
  notice: { tone, title, lines, output, ask: request, signedOut },
  ask,
}: {
  readonly notice: ComputeCommitsNotice;
  readonly ask: (prompt: string) => void;
}) {
  const gt = useGT();
  const color = tone === "warning" ? "text-warning-foreground" : "text-foreground";
  return (
    <View
      accessibilityRole="alert"
      className={
        tone === "warning"
          ? "gap-1 rounded-xl border border-warning-border bg-warning p-3"
          : "gap-1 rounded-xl border border-border bg-card p-3"
      }
    >
      <Text className={`text-sm font-t3-bold ${color}`}>{title}</Text>
      {output === undefined ? null : (
        <Text selectable numberOfLines={12} className={`font-mono text-xs ${color}`}>
          {output}
        </Text>
      )}
      {lines.map((line) => (
        <Text key={line} className={`text-sm ${color}`}>
          {line}
        </Text>
      ))}
      {signedOut ? (
        <Text className={`text-sm ${color}`}>
          {gt`Sign in to Git in Settings on the web or desktop.`}
        </Text>
      ) : null}
      {request ? (
        <Button label={request.label} size="compact" onPress={() => ask(request.prompt)} />
      ) : null}
    </View>
  );
}
