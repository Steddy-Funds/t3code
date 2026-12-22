import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  computeCostLabel,
  computeErrorMessage,
  computeLeftOutLabel,
  computeMoving,
  computeProviderName,
  computeReservesAnother,
  computeStartPriceLabel,
  computeSavedWayOn,
  computeWithheldLabel,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import { computeSizeLabel } from "@t3tools/client-runtime/state/compute-providers";
import { newSandboxes, sandboxWanted } from "@t3tools/client-runtime/state/compute-start";
import {
  COMMIT_PROMPT,
  type ComputeCommitsNotice,
  computeCommitsNotice,
  computeCommitsState,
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
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCommits,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { type ComponentProps, type ReactNode, useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { type ColorValue, Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readComposerDraft } from "../../state/composerDrafts.ts";
import { computeEnvironment, useThreadCompute } from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { queueComposerDraft } from "./Composer.tsx";

type Navigation = StackNavigationProp<DetailRoutes, "ThreadSandbox">;
type Step = DetailRoutes["ThreadSandbox"]["step"];
type ButtonProps = ComponentProps<typeof Button>;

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

function useSandboxRequest() {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async <A, E>(result: Promise<AtomCommandResult<A, E>>, onDone?: () => void) => {
    setPending(true);
    setError(null);
    const settled = await result;
    setPending(false);
    if (settled._tag === "Success") {
      if (navigation.isFocused()) onDone?.();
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

/** apps/mobile's SandboxSheet: a sandbox's commits, a new sandbox, or the way back to the machine. */
export function SandboxSheet() {
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const { environmentId, threadId, machine, step } = useRoute()
    .params as DetailRoutes["ThreadSandbox"];
  const threadRef = { environmentId, threadId };
  const status = useThreadCompute(threadRef);
  const request = useSandboxRequest();
  const left = status !== null && status.binding === null;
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
  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {props === null ? null : step === "commits" ? (
        <Commits {...props} />
      ) : step === "new" ? (
        <NewSandbox {...props} />
      ) : (
        <Return {...props} onCommits={() => navigation.setParams({ step: "commits" })} />
      )}
    </ScrollPage>
  );
}

function Line(props: {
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

function Footer({
  request: { error },
  children,
}: Pick<StepProps, "request"> & { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 10 }}>
      {error === null ? null : <Line color={theme.danger}>{error}</Line>}
      {children}
    </View>
  );
}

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
      <Footer request={request}>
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

/** Makes one at the thread's own provider, else the cheapest that may be made without asking. */
function NewSandbox({ threadRef, status, binding, request, onClose }: StepProps) {
  const { environmentId, threadId } = threadRef;
  const theme = useTheme();
  const m = useMessages();
  const inventoryAtom = computeEnvironment.inventory(environmentId);
  const result = useAtomValue(inventoryAtom);
  const refresh = useAtomRefresh(inventoryAtom);
  const inventory = AsyncResult.getOrElse(result, () => null);
  const failure =
    inventory === null && result._tag === "Failure"
      ? computeErrorMessage(Cause.squash(result.cause), m)
      : null;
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
  const { leftOut, sharedWith = [] } = status;
  const wanted = sandboxWanted(
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.serverConfig?.settings,
    useAtomValue(environmentThreadShells.threadShellAtom(threadRef)),
  );
  const offers = inventory ? newSandboxes(inventory, wanted) : [];
  const next =
    offers.find(({ adapter }) => adapter.adapterId === status.pickedAdapterId) ?? offers[0];
  const cancel = (
    <Button label={m(msg("Cancel"))} fullWidth disabled={request.pending} onPress={onClose} />
  );
  if (inventory !== null && next === undefined)
    return (
      <>
        <Line>
          {m(
            msg(
              "To create one, first add a provider with Create without asking in Settings → Compute.",
            ),
          )}
        </Line>
        <Footer request={request}>{cancel}</Footer>
      </>
    );
  return (
    <>
      <Line>
        {m(
          msg(
            "The thread moves once no turn is running, with its files, commits, branches and stashes. Running commands and terminals end.",
          ),
        )}
      </Line>
      <Line>
        {sharedWith.length > 0
          ? m(
              msg(
                "Files Git ignores and files that hold credentials don’t come along. This sandbox runs on while other threads use it.",
              ),
            )
          : m(
              msg(
                "Files Git ignores and files that hold credentials don’t come along. They are lost when this sandbox stops after the move.",
              ),
            )}
      </Line>
      {page && page.snapshot.withheldCount > 0 ? (
        <Line color={theme.warningForeground}>
          {computeWithheldLabel(
            page.snapshot.withheldCount,
            page.withheld.map(({ path }) => path),
            m,
          )}
        </Line>
      ) : null}
      {leftOut ? (
        <Line color={theme.warningForeground}>{computeLeftOutLabel(leftOut, m)}</Line>
      ) : null}
      {computeReservesAnother(status) ? (
        <Line>
          {m(
            msg(
              "This thread has another sandbox reserved. To go on there instead, move it on the web or desktop.",
            ),
          )}
        </Line>
      ) : null}
      {next ? (
        <Line color={theme.muted}>
          {[
            computeProviderName(next.adapter.provider, m, next.adapter.name),
            ...(next.size ? [computeSizeLabel({ size: next.size }, m)] : []),
            ...(next.hourlyMicros > 0
              ? [computeCostLabel({ kind: "metered", hourlyMicros: next.hourlyMicros }, m)]
              : []),
            ...(next.startMicros ? [computeStartPriceLabel(next.startMicros, m)] : []),
          ].join(" · ")}
        </Line>
      ) : null}
      {failure === null ? null : <Line color={theme.danger}>{failure}</Line>}
      <Footer request={request}>
        {failure === null ? (
          <Button
            label={m(msg("Start new sandbox"))}
            tone="primary"
            fullWidth
            disabled={request.pending || next === undefined || computeMoving(status)}
            onPress={() => {
              if (next === undefined) return;
              void request.send(
                runAtomCommand(
                  appAtomRegistry,
                  computeEnvironment.move,
                  {
                    environmentId,
                    input: {
                      threadId,
                      bindingRevision: binding.revision,
                      to: { kind: "new", adapterId: next.adapter.adapterId },
                      ...(leftOut ? { withoutFiles: leftOut } : {}),
                    },
                  },
                  { reportFailure: false },
                ),
                onClose,
              );
            }}
          />
        ) : (
          <Button label={m(msg("Try again"))} tone="primary" fullWidth onPress={refresh} />
        )}
        {cancel}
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
  const commitsAtom = computeEnvironment.commits({
    environmentId,
    input: { threadId, bindingRevision: binding.revision },
  });
  const result = useAtomValue(commitsAtom);
  const refresh = useAtomRefresh(commitsAtom);
  const [refused, setRefused] = useState<ComputeCommits | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [done, setDone] = useState<{ readonly branch: string; readonly push: boolean } | null>(
    null,
  );
  const { pending, send } = request;

  const found = refused ?? AsyncResult.getOrElse(result, () => null);
  const remote = work?.remote ?? null;
  const { branch, fixed, blocked, settled } = computeCommitsState(found, typed, work ?? {});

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
      setDone({ branch: brought.value.branch, push });
      if (!navigation.isFocused())
        alert(mNow(msg("Sandbox")), doneLabel(brought.value.branch, push));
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
        <Footer request={request}>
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
        <Footer request={request}>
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
          <View
            style={{ background: theme.groupedCard, cornerRadius: 12 }}
            layout={{ paddingLeft: 12, paddingRight: 12, minHeight: 44, justifyContent: "center" }}
          >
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
          </View>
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
            {m(
              msg`${plural({ count: found.uncommitted }, { one: part`${{ count: found.uncommitted }} uncommitted file stays in the sandbox`, other: part`${{ count: found.uncommitted }} uncommitted files stay in the sandbox` })}`,
            )}
          </Line>
          <View layout={{ marginLeft: -20 }}>
            <Button
              label={m(msg("Ask the agent to commit"))}
              tone="text"
              compact
              disabled={pending}
              onPress={() => ask(COMMIT_PROMPT)}
            />
          </View>
        </View>
      )}
      {settled || remote === null ? null : (
        <Line small color={theme.muted}>
          {m(msg("Git hooks don’t run."))}
        </Line>
      )}
      <Footer request={request}>
        {settled || remote === null ? null : (
          <Button
            label={
              found.pushProblem ? m(msg("Try again")) : m(msg`Push to ${{ git: gitHost(remote) }}`)
            }
            tone="primary"
            fullWidth
            disabled={!allowed || pending || blocked}
            onPress={() => void bring(true)}
          />
        )}
        {settled || found.applied ? null : (
          <Button
            label={m(msg`Bring to ${{ machine }}`)}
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
