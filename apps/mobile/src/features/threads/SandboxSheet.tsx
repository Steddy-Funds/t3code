import { useAtomValue } from "@effect/atom-react";
import {
  computeCostLabel,
  computeErrorMessage,
  computeLeftOutLabel,
  computeLeftOutNames,
  computeMoving,
  computeProviderName,
  computeReservesAnother,
  computeSavedWayOn,
  computeWithheldLabel,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import { newSandboxes } from "@t3tools/client-runtime/state/compute-start";
import {
  COMMIT_PROMPT,
  type ComputeCommitsNotice,
  computeCommitsNotice,
  computeCommitsState,
  computeReturnClashTitle,
  computeReturnNote,
  type ComputeReturnRefusal,
  computeReturnState,
  computeStayedNotice,
  gitHost,
  pullRequestPrompt,
  shortCommit,
} from "@t3tools/client-runtime/state/compute-work";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCommits,
  ComputeSnapshotPage,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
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
import { useAtomCommand } from "../../state/use-atom-command";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";

export type SandboxStep = "commits" | "new" | "return";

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

function useSandboxRequest() {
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
  const send = async <A, E>(result: Promise<AtomCommandResult<A, E>>, onDone?: () => void) => {
    setPending(true);
    setError(null);
    const settled = await result;
    setPending(false);
    if (settled._tag === "Success") onDone?.();
    else if (!isAtomCommandInterrupted(settled)) {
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
      title={
        step === "commits"
          ? gt`Commits from the sandbox`
          : step === "new"
            ? gt`Go on in a new sandbox?`
            : gt`Return to ${{ machine }}?`
      }
      onClose={onClose}
      // A push can take minutes. How the others end is told in this sheet.
      dismissDisabled={request.pending && step !== "commits"}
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
        ) : step === "new" ? (
          <NewSandbox {...props} go={setStep} />
        ) : bringsWork ? (
          <ReturnWithWork {...props} go={setStep} />
        ) : (
          <Return {...props} go={setStep} />
        )}
      </ScrollView>
    </Sheet>
  );
}

function Footer({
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
  status: { leftOut },
  binding,
  machine,
  request: { pending, error, send },
  go,
  onClose,
}: StepProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const ownWorktree = useThreadShell(threadRef)?.worktreePath != null;
  const allowed = useAtomValue(computeEnvironment.returnToMachine.permissionAtom(environmentId));
  const unbind = useAtomCommand(computeEnvironment.unbind, { reportFailure: false });
  const returnToMachine = useAtomCommand(computeEnvironment.returnToMachine, {
    reportFailure: false,
  });
  const input = { threadId, bindingRevision: binding.revision };
  const query = useEnvironmentQuery(computeEnvironment.commits({ environmentId, input }));
  const page = useSandboxSnapshot(threadRef, binding.snapshotDigest);
  const [changes, setChanges] = useState(true);
  const [refused, setRefused] = useState<ComputeReturnRefusal | null>(null);
  const { found, clash, stuck } = computeReturnState(query.data, refused);

  const bring = async () => {
    const result = await send(
      returnToMachine({
        environmentId,
        input: {
          ...input,
          changes,
          ...(clash ? { newWorktree: true } : {}),
          ...(found?.savedAtMs === undefined ? {} : { fromLastSave: true }),
        },
      }),
    );
    if (result._tag === "Failure") return;
    if (result.value.kind !== "returned") return setRefused(result.value);
    onClose();
    const stayed = computeStayedNotice(result.value, m);
    if (stayed) Dialog.alert(stayed.title, stayed.detail);
  };

  if (stuck || (found === null && query.error !== null))
    return (
      <>
        <Text className="text-sm font-t3-bold text-foreground">
          <T>The sandbox’s work can’t come along</T>
        </Text>
        {found === null ? <Text className="text-sm text-foreground">{query.error}</Text> : null}
        <Footer error={error}>
          {found === null ? (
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
          <Button
            label={gt`Return without them`}
            fullWidth
            loading={pending}
            onPress={() => void send(unbind({ environmentId, input }), onClose)}
          />
          <Button label={gt`Cancel`} fullWidth disabled={pending} onPress={onClose} />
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
              {clash.files.length > 0 ? (
                <Text className="font-mono text-xs text-warning-foreground">
                  {[
                    ...clash.files,
                    ...(clash.count > clash.files.length
                      ? [gt`and ${{ rest: clash.count - clash.files.length }} more`]
                      : []),
                  ].join("\n")}
                </Text>
              ) : null}
              <Text className="text-sm text-warning-foreground">
                <T>Nothing was changed. A new worktree keeps both.</T>
              </Text>
            </View>
          ) : null}
          {found.savedAtMs === undefined ? null : (
            <Text className="text-sm text-foreground-muted">
              {gt`From the last saved files (${{ time: savedAtLabel(found.savedAtMs) }})`}
            </Text>
          )}
          <Text className="text-sm text-foreground">
            {computeReturnNote(
              found,
              { changes, inOwnWorktree: ownWorktree && clash === null },
              machine,
              m,
            )}
          </Text>
          {found.uncommitted > 0 ? (
            <TakeUncommitted
              count={found.uncommitted}
              value={changes}
              disabled={pending}
              onChange={(value) => {
                setChanges(value);
                setRefused(null);
              }}
            />
          ) : null}
          <Text className="text-sm text-foreground-muted">
            <T>
              Files Git ignores, other branches and stashes don’t come along. They are lost when the
              sandbox stops.
            </T>
          </Text>
          <Withheld page={page} />
          {leftOut ? (
            <Text className="text-sm text-warning-foreground">
              <T>These files don’t come along either:</T> {computeLeftOutNames(leftOut, m)}
            </Text>
          ) : null}
        </>
      )}
      <Footer error={error}>
        <Button
          label={gt`Return to ${{ machine }}`}
          tone="primary"
          fullWidth
          loading={pending}
          disabled={!allowed || found === null}
          onPress={() => void bring()}
        />
        <Button label={gt`Cancel`} fullWidth disabled={pending} onPress={onClose} />
      </Footer>
    </>
  );
}

function TakeUncommitted({
  count,
  value,
  disabled,
  onChange,
}: {
  readonly count: number;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const gt = useGT();
  const label = gt`${plural({ count }, { one: part`Take ${{ count }} uncommitted file along`, other: part`Take ${{ count }} uncommitted files along` })}`;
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

const useSandboxSnapshot = (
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
function Withheld({ page }: { readonly page: ComputeSnapshotPage | null }) {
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

/** Takes the cheapest sandbox that may be made without asking, as the web's dialog does first. */
function NewSandbox({ threadRef, status, binding, request, onClose }: StepProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const move = useAtomCommand(computeEnvironment.move, { reportFailure: false });
  const inventory = useEnvironmentQuery(computeEnvironment.inventory(environmentId));
  const page = useSandboxSnapshot(threadRef, binding.snapshotDigest);
  const { leftOut, sharedWith = [] } = status;
  const [cheapest] = inventory.data ? newSandboxes(inventory.data) : [];
  if (inventory.data !== null && cheapest === undefined)
    return (
      <>
        <Text className="text-sm text-foreground">
          <T>To create one, first turn on a provider and save spending limits.</T>
        </Text>
        <Footer error={request.error}>
          <Button label={gt`Cancel`} fullWidth onPress={onClose} />
        </Footer>
      </>
    );
  return (
    <>
      <Text className="text-sm text-foreground">
        <T>
          The thread moves once no turn is running, with its files, commits, branches and stashes.
          Running commands and terminals end.
        </T>
      </Text>
      <Text className="text-sm text-foreground">
        {sharedWith.length > 0 ? (
          <T>
            Files Git ignores and files that hold credentials don’t come along. This sandbox runs on
            while other threads use it.
          </T>
        ) : (
          <T>
            Files Git ignores and files that hold credentials don’t come along. They are lost when
            this sandbox stops after the move.
          </T>
        )}
      </Text>
      <Withheld page={page} />
      {leftOut ? (
        <Text className="text-sm text-warning-foreground">{computeLeftOutLabel(leftOut, m)}</Text>
      ) : null}
      {computeReservesAnother(status) ? (
        <Text className="text-sm text-foreground">
          <T>
            This thread has another sandbox reserved. To go on there instead, move it on the web or
            desktop.
          </T>
        </Text>
      ) : null}
      {cheapest ? (
        <Text className="text-sm text-foreground-muted">
          {[
            computeProviderName(cheapest.adapter.provider, m, cheapest.adapter.name),
            ...(cheapest.hourlyMicros > 0
              ? [computeCostLabel({ kind: "metered", hourlyMicros: cheapest.hourlyMicros }, m)]
              : []),
          ].join(" · ")}
        </Text>
      ) : inventory.error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {inventory.error}
        </Text>
      )}
      <Footer error={request.error}>
        {inventory.data === null && inventory.error !== null ? (
          <Button label={gt`Try again`} tone="primary" fullWidth onPress={inventory.refresh} />
        ) : (
          <Button
            label={gt`Start new sandbox`}
            tone="primary"
            fullWidth
            loading={request.pending || cheapest === undefined}
            disabled={computeMoving(status)}
            onPress={() => {
              if (cheapest === undefined) return;
              void request.send(
                move({
                  environmentId,
                  input: {
                    threadId,
                    bindingRevision: binding.revision,
                    to: { kind: "new", adapterId: cheapest.adapter.adapterId },
                    ...(leftOut ? { withoutFiles: leftOut } : {}),
                  },
                }),
                onClose,
              );
            }}
          />
        )}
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
  const [done, setDone] = useState<{ readonly branch: string; readonly push: boolean } | null>(
    null,
  );
  const { pending, send, tellIfClosed } = request;

  const found = refused ?? query.data;
  const remote = work?.remote ?? null;
  const { branch, fixed, blocked, settled, message } = computeCommitsState(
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
      setDone({ branch: result.value.branch, push });
      tellIfClosed(doneLabel(result.value.branch, push));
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
              ? gt`${plural({ count: found.uncommitted }, { one: part`${{ count: found.uncommitted }} uncommitted file goes along as a commit`, other: part`${{ count: found.uncommitted }} uncommitted files go along as one commit` })}`
              : gt`${plural({ count: found.uncommitted }, { one: part`${{ count: found.uncommitted }} uncommitted file stays in the sandbox`, other: part`${{ count: found.uncommitted }} uncommitted files stay in the sandbox` })}`}
          </Text>
          <View className="-ml-5">
            <Button
              label={gt`Ask the agent to commit`}
              tone="text"
              size="compact"
              disabled={pending}
              onPress={() => ask(COMMIT_PROMPT)}
            />
          </View>
          {!takesMessage || (blocked && branch !== "") ? null : (
            <TextInput
              accessibilityLabel={gt`Commit message`}
              placeholder={gt`Commit message`}
              className="text-sm"
              value={typedMessage}
              editable={!pending}
              onChangeText={setTypedMessage}
            />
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
