import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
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
  runAtomCommand,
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
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { type ComponentProps, type ReactNode, useEffect, useEffectEvent, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { type ColorValue, Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readComposerDraft } from "../../state/composerDrafts.ts";
import { computeEnvironment, computeReturnAtom, useThreadCompute } from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScopeDenied } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { Switch } from "../settings/controls.tsx";
import { queueComposerDraft } from "./Composer.tsx";

type Navigation = StackNavigationProp<DetailRoutes, "ThreadSandbox">;
type Step = DetailRoutes["ThreadSandbox"]["step"];
type ButtonProps = ComponentProps<typeof Button>;
type StayedNotice = NonNullable<ReturnType<typeof computeStayedNotice>>;

interface StepProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly machine: string;
  readonly request: ReturnType<typeof useSandboxRequest>;
  readonly onClose: () => void;
}

/** The machine a thread returns to from its sandbox. */
export function useThreadMachineName(environmentId: EnvironmentId) {
  const m = useMessages();
  return (
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry.target.label ??
    m(msg("This machine"))
  );
}

/** Puts a request to the agent below what the composer holds, to read before it is sent. */
export function askAgent(threadRef: ScopedThreadRef, prompt: string) {
  const text = readComposerDraft(`${threadRef.environmentId}:${threadRef.threadId}`).text.trimEnd();
  if (text.endsWith(prompt)) return;
  queueComposerDraft(threadRef, text === "" ? prompt : `${text}\n\n${prompt}`, "append");
}

/** Sends what a sheet asks for, and says there how it ended. */
export function useSandboxRequest() {
  const m = useMessages();
  const navigation = useNavigation();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async <A, E>(
    result: Promise<AtomCommandResult<A, E>>,
    onDone?: (value: A) => void,
  ) => {
    setPending(true);
    setError(null);
    const settled = await result;
    setPending(false);
    if (settled._tag === "Success") {
      if (navigation.isFocused()) onDone?.(settled.value);
    } else if (!isAtomCommandInterrupted(settled)) {
      const message = computeErrorMessage(squashAtomCommandFailure(settled), m);
      if (navigation.isFocused()) setError(message);
      else alert(mNow(msg("Sandbox")), message);
    }
    return settled;
  };
  return { pending, error, send };
}

/** A button that opens the sheet below on one of its steps. */
export function SandboxSheetButton({
  threadRef,
  step,
  ...button
}: Omit<ButtonProps, "onPress"> & {
  readonly threadRef: ScopedThreadRef;
  readonly step: Step;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const machine = useThreadMachineName(threadRef.environmentId);
  return (
    <Button
      {...button}
      onPress={() => navigation.push("ThreadSandbox", { ...threadRef, machine, step })}
    />
  );
}

export function ReturnFromSandbox({
  threadRef,
  ...button
}: { readonly threadRef: ScopedThreadRef } & Pick<ButtonProps, "tone" | "compact" | "fullWidth">) {
  const m = useMessages();
  const { environmentId } = threadRef;
  const machine = useThreadMachineName(environmentId);
  return useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId)) ? (
    <SandboxSheetButton
      {...button}
      threadRef={threadRef}
      step="return"
      label={m(msg`Return to ${{ machine }}…`)}
    />
  ) : null;
}

/** apps/mobile's SandboxSheet: a sandbox's commits, or the way back to the machine. */
export function SandboxSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const { environmentId, threadId, machine, step } = useRoute()
    .params as DetailRoutes["ThreadSandbox"];
  const threadRef = { environmentId, threadId };
  const status = useThreadCompute(threadRef);
  const request = useSandboxRequest();
  const bringsWork = useAtomValue(computeReturnAtom(environmentId));
  const [stayed, setStayed] = useState<StayedNotice | null>(null);
  // Its own return says first what stayed behind.
  const left = status !== null && status.binding === null && stayed === null && !request.pending;
  // The thread left its sandbox, here or on another device. Its own request may have closed this.
  useEffect(() => {
    if (left && navigation.isFocused()) navigation.goBack();
  }, [left, navigation]);
  const props = status?.binding
    ? {
        threadRef,
        status,
        binding: status.binding,
        machine,
        request,
        onClose: () => navigation.goBack(),
      }
    : null;
  const onCommits = () => navigation.setParams({ step: "commits" });
  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {stayed ? (
        <>
          <Line>{stayed.title}</Line>
          <Line color={theme.muted}>{stayed.detail}</Line>
          <Button
            label={m(msg({ context: "button that closes the dialog" })`Close`)}
            fullWidth
            onPress={() => navigation.goBack()}
          />
        </>
      ) : props === null ? null : step === "commits" ? (
        <Commits {...props} />
      ) : bringsWork ? (
        <ReturnWithWork {...props} onCommits={onCommits} onStayed={setStayed} />
      ) : (
        <Return {...props} onCommits={onCommits} />
      )}
    </ScrollPage>
  );
}

export function Line(props: {
  readonly children: string;
  readonly color?: ColorValue;
  readonly small?: boolean;
  readonly maxLines?: number;
}) {
  const theme = useTheme();
  return (
    <Text
      fontSize={props.small ? 12 : 14}
      lineHeight={props.small ? 16 : 20}
      color={props.color ?? theme.foreground}
      numberOfLines={props.maxLines ?? 0}
    >
      {props.children}
    </Text>
  );
}

export function Footer({
  error,
  children,
}: {
  readonly error: string | null;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 10 }}>
      {error === null ? null : <Line color={theme.danger}>{error}</Line>}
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
  request: { pending, error, send },
  onCommits,
  onStayed,
  onClose,
}: StepProps & {
  readonly onCommits: () => void;
  readonly onStayed: (stayed: StayedNotice) => void;
}) {
  const { environmentId, threadId } = threadRef;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const { leftOut, connection } = status;
  const ownWorktree =
    useAtomValue(environmentThreadShells.threadShellAtom(threadRef))?.worktreePath != null;
  const allowed = useAtomValue(computeEnvironment.returnToMachine.permissionAtom(environmentId));
  const denied = useEnvironmentScopeDenied(environmentId, AuthSourceControlWriteScope);
  const input = { threadId, bindingRevision: binding.revision };
  const commitsAtom = computeEnvironment.commits({ environmentId, input });
  const read = useAtomValue(commitsAtom);
  const refresh = useAtomRefresh(commitsAtom);
  const page = useSandboxSnapshot(threadRef, binding.snapshotDigest);
  const [changes, setChanges] = useState(true);
  const [refused, setRefused] = useState<ComputeReturnRefusal | null>(null);
  const [hadLastSave, setHadLastSave] = useState(false);
  const commits = AsyncResult.getOrElse(read, () => null);
  const { found, clash, next, newWorktree, canLeaveIt, fromLastSave, outdated } =
    computeReturnState(commits, refused, {
      unread: read._tag === "Failure",
      denied,
      connection,
    });
  if (commits?.savedAtMs !== undefined && !hadLastSave) setHadLastSave(true);
  const readAgain = useEffectEvent(refresh);
  // The sandbox stopped answering or answers again.
  useEffect(() => {
    if (outdated) readAgain();
  }, [outdated]);
  const lost = changes ? 0 : (found?.uncommitted ?? 0);
  const failure =
    found === null && read._tag === "Failure"
      ? computeErrorMessage(Cause.squash(read.cause), m)
      : null;
  const close = (
    <Button
      label={
        pending ? m(msg({ context: "button that closes the dialog" })`Close`) : m(msg("Cancel"))
      }
      fullWidth
      onPress={onClose}
    />
  );

  const bring = async () => {
    const result = await send(
      runAtomCommand(
        appAtomRegistry,
        computeEnvironment.returnToMachine,
        {
          environmentId,
          input: {
            ...input,
            changes,
            ...(newWorktree ? { newWorktree } : {}),
            ...(fromLastSave ? { fromLastSave } : {}),
          },
        },
        { reportFailure: false },
      ),
      (value) => {
        if (value.kind !== "returned") return setRefused(value);
        const stayed = computeStayedNotice(value, lost, m);
        if (stayed) onStayed(stayed);
        else onClose();
      },
    );
    if (result._tag === "Failure") {
      const failed = isAtomCommandInterrupted(result)
        ? null
        : computeReturnFailure(squashAtomCommandFailure(result));
      if (failed) setRefused(failed);
      return;
    }
    if (navigation.isFocused()) return;
    // The sheet was closed meanwhile.
    const { value } = result;
    if (value.kind === "clash")
      alert(
        computeReturnClashTitle(value, m),
        value.inNewWorktree
          ? value.files.join("\n")
          : m(msg("Nothing was changed. A new worktree keeps both.")),
      );
    else if (value.kind === "problems")
      alert(mNow(msg("Sandbox")), m(msg("The sandbox’s work can’t come along")));
    else {
      const stayed = computeStayedNotice(value, lost, m);
      if (stayed) alert(stayed.title, stayed.detail);
    }
  };

  const leave = canLeaveIt ? (
    <Button
      label={m(msg("Return without them"))}
      fullWidth
      disabled={pending}
      onPress={() =>
        void send(
          runAtomCommand(
            appAtomRegistry,
            computeEnvironment.unbind,
            { environmentId, input },
            { reportFailure: false },
          ),
          onClose,
        )
      }
    />
  ) : null;

  if (next === "see_why" || next === "read_again")
    return (
      <>
        <Line>{m(msg("The sandbox’s work can’t come along"))}</Line>
        {failure === null ? null : <Line color={theme.muted}>{failure}</Line>}
        <ReturnLoss found={found} status={status} page={page} />
        <Footer error={error}>
          {next === "see_why" ? (
            <Button
              label={m(msg("See why"))}
              tone="primary"
              fullWidth
              disabled={pending}
              onPress={onCommits}
            />
          ) : (
            <Button
              label={m(msg("Try again"))}
              tone="primary"
              fullWidth
              disabled={pending}
              onPress={refresh}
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
        <Line color={theme.muted}>{m(msg("Loading commits"))}</Line>
      ) : (
        <>
          {clash ? (
            <View
              layout={{ gap: 4, padding: 12 }}
              style={{ background: theme.warningBackground, cornerRadius: 12 }}
            >
              <Text
                fontSize={14}
                fontWeight="bold"
                color={theme.warningForeground}
                numberOfLines={0}
              >
                {computeReturnClashTitle(clash, m)}
              </Text>
              <Files files={clash.files} count={clash.count} color={theme.warningForeground} />
              {clash.inNewWorktree ? null : (
                <Line color={theme.warningForeground}>
                  {m(msg("Nothing was changed. A new worktree keeps both."))}
                </Line>
              )}
            </View>
          ) : null}
          {found.savedAtMs !== undefined ? (
            canLeaveIt ? null : (
              <Line color={status.changedSinceSave ? theme.warningForeground : theme.muted}>
                {computeLastSaveLabel(savedAtLabel(found.savedAtMs), status, m)}
              </Line>
            )
          ) : hadLastSave && connection === "ready" ? (
            <Line>{m(COMPUTE_NEW_SAVE)}</Line>
          ) : null}
          <Line>
            {computeReturnNote(
              found,
              { changes, inOwnWorktree: ownWorktree && !newWorktree },
              machine,
              m,
            )}
          </Line>
          {found.uncommitted > 0 ? (
            <SwitchLine
              label={m(
                msg`${plural({ count: found.uncommitted }, { one: part`Take ${{ count: found.uncommitted }} uncommitted file along`, other: part`Take ${{ count: found.uncommitted }} uncommitted files along` })}`,
              )}
              value={changes}
              disabled={pending}
              onChange={(value) => {
                setChanges(value);
                setRefused(null);
              }}
            />
          ) : null}
          {lost > 0 ? (
            <Line color={theme.warningForeground}>{computeUncommittedLostLabel(lost, m)}</Line>
          ) : null}
          {canLeaveIt ? null : (
            <>
              <Line color={theme.muted}>
                {m(
                  msg(
                    "Files Git ignores, other branches and stashes don’t come along. They are lost when the sandbox stops.",
                  ),
                )}
              </Line>
              <Withheld page={page} />
              {leftOut ? (
                <LeftOutFiles
                  title={m(msg("These files don’t come along either:"))}
                  leftOut={leftOut}
                  roots={binding.roots}
                />
              ) : null}
            </>
          )}
        </>
      )}
      {denied ? <Line>{m(COMPUTE_RETURN_DENIED)}</Line> : null}
      {canLeaveIt ? <ReturnLoss found={found} status={status} page={page} /> : null}
      <Footer error={error}>
        <Button
          label={next === "try_again" ? m(msg("Try again")) : m(msg`Return to ${{ machine }}`)}
          tone="primary"
          fullWidth
          disabled={!allowed || pending || found === null}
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
  const theme = useTheme();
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
    <View
      layout={{ gap: 4, padding: 12 }}
      style={{ background: theme.warningBackground, cornerRadius: 12 }}
    >
      <Text fontSize={14} fontWeight="bold" color={theme.warningForeground} numberOfLines={0}>
        {title}
      </Text>
      {lines.map((line) => (
        <Line key={line} color={theme.warningForeground}>
          {line}
        </Line>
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
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ gap: 4 }}>
      <Line color={theme.warningForeground}>{title}</Line>
      <Line small color={theme.warningForeground}>
        {computeLeftOutLines(leftOut, roots, m).join("\n")}
      </Line>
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
  readonly color: ColorValue;
}) {
  const m = useMessages();
  return files.length === 0 ? null : (
    <Line small color={color}>
      {[
        ...files,
        ...(count > files.length ? [m(msg`and ${{ rest: count - files.length }} more`)] : []),
      ].join("\n")}
    </Line>
  );
}

export function SwitchLine(
  props: { readonly label: string } & Pick<
    ComponentProps<typeof Switch>,
    "value" | "disabled" | "onChange"
  >,
) {
  const { label, ...rest } = props;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <View layout={{ flex: 1 }}>
        <Line>{label}</Line>
      </View>
      <Switch {...rest} />
    </View>
  );
}

export function useSandboxSnapshot(
  { environmentId, threadId }: ScopedThreadRef,
  digest: ComputeBinding["snapshotDigest"],
) {
  const snapshot = useOptionalAtomValue(
    digest === null
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: 1 },
        }),
  );
  return snapshot === null ? null : AsyncResult.getOrElse(snapshot, () => null);
}

/** Names the files with credentials, which no snapshot takes. */
export function Withheld({ page }: { readonly page: ComputeSnapshotPage | null }) {
  const theme = useTheme();
  const m = useMessages();
  return page && page.snapshot.withheldCount > 0 ? (
    <Line color={theme.warningForeground}>
      {computeWithheldLabel(
        page.snapshot.withheldCount,
        page.withheld.map(({ path }) => path),
        m,
      )}
    </Line>
  ) : null;
}

/** The return on a server without `compute.return`: nothing comes along. */
function Return({
  threadRef: { environmentId, threadId },
  status,
  binding,
  machine,
  request,
  onCommits,
  onClose,
}: StepProps & { readonly onCommits: () => void }) {
  const m = useMessages();
  const { connection, work } = status;
  const count = work?.newCommits ?? 0;
  const wayOn = computeSavedWayOn(binding, status, m);
  return (
    <>
      {count > 0 ? (
        <View layout={{ gap: 4 }}>
          <Line>
            {m(
              msg`${plural({ count }, { one: part`${{ count }} commit stays in the sandbox.`, other: part`${{ count }} commits stay in the sandbox.` })}`,
            )}
          </Line>
          <View layout={{ marginLeft: -20 }}>
            <Button
              label={work?.remote ? m(msg("Push them first")) : m(msg("Get them first"))}
              tone="text"
              compact
              disabled={request.pending}
              onPress={onCommits}
            />
          </View>
        </View>
      ) : null}
      <Line>
        {connection === "stopped"
          ? m(
              msg`The thread continues with its files on ${{ machine }}. Changes made in the sandbox don’t come along.`,
            )
          : m(
              msg`The thread continues with its files on ${{ machine }}. Files changed in the sandbox stay in the sandbox.`,
            )}
      </Line>
      {wayOn ? <Line>{wayOn}</Line> : null}
      <Footer error={request.error}>
        <Button
          label={m(msg`Return to ${{ machine }}`)}
          tone="primary"
          fullWidth
          disabled={request.pending}
          onPress={() =>
            void request.send(
              runAtomCommand(
                appAtomRegistry,
                computeEnvironment.unbind,
                { environmentId, input: { threadId, bindingRevision: binding.revision } },
                { reportFailure: false },
              ),
              onClose,
            )
          }
        />
        <Button label={m(msg("Cancel"))} fullWidth disabled={request.pending} onPress={onClose} />
      </Footer>
    </>
  );
}

/** Lists the sandbox's new commits and brings them to a branch of the project. */
function Commits({ threadRef, status: { work }, binding, machine, request, onClose }: StepProps) {
  const { environmentId, threadId } = threadRef;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const allowed = useAtomValue(computeEnvironment.bringCommits.permissionAtom(environmentId));
  const takesMessage = useAtomValue(computeReturnAtom(environmentId));
  const commitsAtom = computeEnvironment.commits({
    environmentId,
    input: { threadId, bindingRevision: binding.revision },
  });
  const result = useAtomValue(commitsAtom);
  const refresh = useAtomRefresh(commitsAtom);
  const [refused, setRefused] = useState<ComputeCommits | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [typedMessage, setTypedMessage] = useState("");
  const [done, setDone] = useState<{
    readonly branch: string;
    readonly push: boolean;
    readonly left: string | null;
  } | null>(null);
  const { pending, send } = request;

  const found = refused ?? AsyncResult.getOrElse(result, () => null);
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
    push ? m(msg`Pushed ${{ branch: name }}`) : m(msg`${{ branch: name }} is on ${{ machine }}`);
  const bring = async (push: boolean) => {
    if (found === null) return;
    const brought = await send(
      runAtomCommand(
        appAtomRegistry,
        computeEnvironment.bringCommits,
        {
          environmentId,
          input: {
            threadId,
            bindingRevision: binding.revision,
            branch,
            expectedHead: found.head,
            push,
            ...(message ? { message } : {}),
          },
        },
        { reportFailure: false },
      ),
    );
    if (brought._tag === "Failure") {
      setRefused(null);
      refresh();
    } else if (brought.value.problems.length > 0 || brought.value.pushProblem) {
      setRefused(brought.value);
      const refusal = computeCommitsNotice(brought.value, remote, machine, m);
      if (refusal && !navigation.isFocused())
        alert(refusal.title, [refusal.output, ...refusal.lines].filter(Boolean).join("\n"));
    } else {
      const { branch: at, leftOut } = brought.value;
      const left = message && leftOut ? computeNotCommittedLabel(leftOut, m) : null;
      setDone({ branch: at, push, left });
      if (!navigation.isFocused())
        alert(mNow(msg("Sandbox")), [doneLabel(at, push), left].filter(Boolean).join("\n"));
    }
  };

  const close = (
    <Button
      label={m(msg({ context: "button that closes the dialog" })`Close`)}
      fullWidth
      disabled={pending}
      onPress={onClose}
    />
  );
  if (done !== null)
    return (
      <>
        <Line>{doneLabel(done.branch, done.push)}</Line>
        {done.left === null ? null : <Line color={theme.warningForeground}>{done.left}</Line>}
        <Footer error={request.error}>
          {done.push ? (
            <Button
              label={m(msg("Ask for a pull request"))}
              tone="primary"
              fullWidth
              onPress={() => ask(pullRequestPrompt(done.branch))}
            />
          ) : null}
          {close}
        </Footer>
      </>
    );
  if (found === null) {
    const failure =
      result._tag === "Failure" ? computeErrorMessage(Cause.squash(result.cause), m) : null;
    return (
      <>
        <Line {...(failure === null ? { color: theme.muted } : {})}>
          {failure === null ? m(msg("Loading commits")) : m(msg("Couldn’t read the commits"))}
        </Line>
        {failure === null ? null : <Line color={theme.muted}>{failure}</Line>}
        <Footer error={request.error}>
          {failure === null ? null : (
            <Button label={m(msg("Try again"))} tone="primary" fullWidth onPress={refresh} />
          )}
          <Button label={m(msg("Cancel"))} fullWidth onPress={onClose} />
        </Footer>
      </>
    );
  }

  const notice = computeCommitsNotice(found, remote, machine, m);
  return (
    <>
      {notice ? <Notice notice={notice} ask={ask} /> : null}
      {found.savedAtMs === undefined ? null : (
        <Line color={theme.muted}>
          {m(msg`From the last saved files (${{ time: savedAtLabel(found.savedAtMs) }})`)}
        </Line>
      )}
      {settled ? (
        <Line>
          {found.pushed
            ? m(msg("Everything is pushed."))
            : found.applied
              ? m(msg`Everything is on ${{ machine }}.`)
              : m(msg("The sandbox has no new commits."))}
        </Line>
      ) : (
        <View layout={{ gap: 6 }}>
          <Line color={theme.muted}>{m(msg({ context: "noun, a Git branch" })`Branch`)}</Line>
          <Field>
            {fixed || pending ? (
              <Line>{branch}</Line>
            ) : (
              <TextInput
                key={found.branch}
                defaultValue={typed ?? found.branch}
                onTextChanged={({ text }) => setTyped(text)}
                layout={{ height: 44 }}
              />
            )}
          </Field>
        </View>
      )}
      {found.commits.length === 0 ? null : (
        <View layout={{ gap: 12 }}>
          {found.commits.map(({ id, subject, files }) => (
            <View key={id} layout={{ gap: 2 }}>
              <Line>{subject}</Line>
              <Line small color={theme.muted}>
                {`${shortCommit(id)} · ${m(
                  msg`${plural({ count: files }, { one: part`${{ count: files }} file`, other: part`${{ count: files }} files` })}`,
                )}`}
              </Line>
            </View>
          ))}
        </View>
      )}
      {found.uncommitted === 0 ? null : (
        <View layout={{ gap: 4 }}>
          <Line>
            {message
              ? m(
                  msg`${plural({ count: goes }, { one: part`${{ count: goes }} uncommitted file goes along as a commit`, other: part`${{ count: goes }} uncommitted files go along as one commit` })}`,
                )
              : m(
                  msg`${plural({ count: found.uncommitted }, { one: part`${{ count: found.uncommitted }} uncommitted file stays in the sandbox`, other: part`${{ count: found.uncommitted }} uncommitted files stay in the sandbox` })}`,
                )}
          </Line>
          {goes === 0 ? null : (
            <View layout={{ marginLeft: -20 }}>
              <Button
                label={m(msg("Ask the agent to commit"))}
                tone="text"
                compact
                disabled={pending}
                onPress={() => ask(COMMIT_PROMPT)}
              />
            </View>
          )}
          {found.leftOut ? (
            <Line color={theme.warningForeground}>{computeCantCommitLabel(found.leftOut, m)}</Line>
          ) : null}
          {!takesMessage || goes === 0 || (blocked && branch !== "") ? null : (
            <Field>
              {pending ? (
                <Line>{message}</Line>
              ) : (
                <TextInput
                  placeholder={m(msg("Commit message"))}
                  defaultValue={typedMessage}
                  onTextChanged={({ text }) => setTypedMessage(text)}
                  layout={{ height: 44 }}
                />
              )}
            </Field>
          )}
          {!takesMessage || blocked || !found.uncommittedFiles ? null : (
            <Files files={found.uncommittedFiles} count={goes} color={theme.muted} />
          )}
        </View>
      )}
      {settled || remote === null ? null : (
        <Line small color={theme.muted}>
          {m(msg("Git hooks don’t run."))}
        </Line>
      )}
      <Footer error={request.error}>
        {settled || remote === null ? null : (
          <Button
            label={
              found.pushProblem
                ? m(msg("Try again"))
                : message
                  ? m(msg`Commit and push to ${{ git: gitHost(remote) }}`)
                  : m(msg`Push to ${{ git: gitHost(remote) }}`)
            }
            tone="primary"
            fullWidth
            disabled={!allowed || pending || blocked}
            onPress={() => void bring(true)}
          />
        )}
        {settled || (found.applied && message === "") ? null : (
          <Button
            label={
              message ? m(msg`Commit and bring to ${{ machine }}`) : m(msg`Bring to ${{ machine }}`)
            }
            tone={remote === null ? "primary" : "secondary"}
            fullWidth
            disabled={!allowed || pending || blocked}
            onPress={() => void bring(false)}
          />
        )}
        {settled || found.applied ? (
          close
        ) : (
          <Button label={m(msg("Cancel"))} fullWidth disabled={pending} onPress={onClose} />
        )}
      </Footer>
    </>
  );
}

export function Field({ children }: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View
      style={{ background: theme.groupedCard, cornerRadius: 12 }}
      layout={{ paddingLeft: 12, paddingRight: 12, minHeight: 44, justifyContent: "center" }}
    >
      {children}
    </View>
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
  const theme = useTheme();
  const m = useMessages();
  const warning = tone === "warning";
  const color = warning ? theme.warningForeground : theme.foreground;
  return (
    <View
      layout={{ gap: 4, padding: 12 }}
      style={{
        background: warning ? theme.warningBackground : theme.groupedCard,
        cornerRadius: 12,
      }}
    >
      <Text fontSize={14} fontWeight="bold" color={color} numberOfLines={0}>
        {title}
      </Text>
      {output === undefined ? null : (
        <Line small color={color} maxLines={12}>
          {output}
        </Line>
      )}
      {lines.map((line) => (
        <Line key={line} color={color}>
          {line}
        </Line>
      ))}
      {signedOut ? (
        <Line color={color}>{m(msg("Sign in to Git in Settings on the web or desktop."))}</Line>
      ) : null}
      {request ? (
        <Button label={request.label} compact onPress={() => ask(request.prompt)} />
      ) : null}
    </View>
  );
}
