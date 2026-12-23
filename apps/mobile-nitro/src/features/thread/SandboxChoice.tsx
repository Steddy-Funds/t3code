import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  computeActions,
  computeCostLabel,
  computeErrorMessage,
  computeMoveLeavesLabel,
  computeOutcomeUnknown,
  computeShortName,
  computeStateLabel,
  grantableTargets,
  sameComputeTarget,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import {
  COMPUTE_CHOICE_GONE,
  computeChoiceRows,
  computeCurrentCommit,
  computeDurationLabel,
  computeMoveAnswer,
  computeMoveChoice,
  computeMoveState,
  computeNoChoiceLabel,
  computePriceLabel,
  computeReservation,
  computeReservations,
  computeReservedLabel,
  computeReserveLabel,
  computeSandboxChoice,
  computeStartFiles,
  type ComputeStartFrom,
  CURRENT_COMMIT_PREVIEW,
  UNTIL_STOP,
} from "@t3tools/client-runtime/state/compute-choice";
import { computeTargetStatusLabel } from "@t3tools/client-runtime/state/compute-fleet";
import { type NewSandbox, sandboxWanted } from "@t3tools/client-runtime/state/compute-start";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeEligibility,
  ComputeHold,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  computeAdminAtom,
  computeEnvironment,
  useNewSandboxOffer,
  useSandboxHostName,
  useThreadCompute,
  useThreadComputeFailure,
} from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { reviewEnvironment } from "../../state/review.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { typeLiterally } from "../../ui/uikit.ts";
import { ChoiceRow } from "../settings/controls.tsx";
import {
  Field,
  Footer,
  LeftOutFiles,
  Line,
  SwitchLine,
  useSandboxRequest,
  useSandboxSnapshot,
  Withheld,
} from "./SandboxSheet.tsx";
import { SaveToo } from "./ThreadSandboxBar.tsx";

interface ChoiceProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly request: ReturnType<typeof useSandboxRequest>;
  readonly onClose: () => void;
}

/**
 * apps/mobile's SandboxChoiceSheet: chooses the sandbox a thread works in, or the one it goes on in
 * from the sandbox it has.
 */
export function SandboxChoiceSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes, "ThreadSandboxChoice">>();
  const { environmentId, threadId, bound } = useRoute()
    .params as DetailRoutes["ThreadSandboxChoice"];
  const threadRef = { environmentId, threadId };
  const request = useSandboxRequest();
  const current = useThreadCompute(threadRef);
  const failure = useThreadComputeFailure(threadRef);
  const [status, setStatus] = useState(current);
  const [closing, setClosing] = useState(false);
  // The binding can change before the request that changes it is answered.
  if (status !== current && !request.pending && !closing) setStatus(current);
  // The title says which of the two this is.
  const isBound = status === null ? bound : status.binding !== null;
  useEffect(() => {
    if (isBound !== bound) navigation.setParams({ bound: isBound });
  }, [isBound, bound, navigation]);
  const props = {
    threadRef,
    request,
    onClose: () => {
      setClosing(true);
      navigation.goBack();
    },
  };
  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {status === null ? (
        failure.error === null ? (
          <ActivityIndicator />
        ) : (
          <Footer error={failure.error}>
            <Button
              label={m(msg("Try again"))}
              tone="primary"
              fullWidth
              disabled={failure.pending}
              onPress={failure.refresh}
            />
          </Footer>
        )
      ) : status.binding ? (
        <MoveSandbox {...props} status={status} binding={status.binding} />
      ) : (
        <ChooseSandbox {...props} status={status} />
      )}
    </ScrollPage>
  );
}

/** What the thread may move into, asked again until a sandbox that starts has answered. */
function useSandboxChoice(threadRef: ScopedThreadRef, status: ComputeBindingStatus) {
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const targetsAtom = computeEnvironment.targets({ environmentId, input: { threadId } });
  const read = useAtomValue(targetsAtom);
  const refresh = useAtomRefresh(targetsAtom);
  const readInventory = useOptionalAtomValue(
    admin ? computeEnvironment.inventory(environmentId) : null,
  );
  const targets = AsyncResult.getOrElse(read, () => null);
  const inventory =
    readInventory === null ? null : AsyncResult.getOrElse(readInventory, () => null);
  const { binding, connection } = status;
  const offer = useNewSandboxOffer(
    !admin && binding !== null && computeActions(binding, connection).has("move")
      ? threadRef
      : null,
  );
  const [picked, setPicked] = useState<string | null>(null);
  const choice = computeSandboxChoice(status, targets, inventory, picked);
  const waits = choice.waits && !read.waiting;
  const checkAgain = useEffectEvent(refresh);
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => checkAgain(), 3000);
    return () => clearTimeout(timer);
  }, [waits]);
  const failure = [read, readInventory, offer].find((result) => result?._tag === "Failure");
  return {
    ...choice,
    admin,
    targets,
    inventory,
    offer: offer === null ? null : AsyncResult.getOrElse(offer, () => null),
    error: failure?._tag === "Failure" ? computeErrorMessage(Cause.squash(failure.cause), m) : null,
    failed: targets === null && read._tag === "Failure",
    loading:
      (targets === null && read._tag !== "Failure") ||
      (admin && inventory === null && readInventory?._tag !== "Failure") ||
      (offer?._tag === "Initial" && offer.waiting),
    refresh,
    picked,
    setPicked,
  };
}
type Choice = ReturnType<typeof useSandboxChoice>;

function ChooseSandbox({ threadRef, status, request, onClose }: ChoiceProps) {
  const { environmentId, threadId } = threadRef;
  const theme = useTheme();
  const m = useMessages();
  const choice = useSandboxChoice(threadRef, status);
  const { chosen, hold, reserveFirst } = choice;
  const start = useStartFiles(
    threadRef,
    chosen?.roots ?? [],
    status.revision === 0,
    chosen?.shared === true,
  );
  const { source } = start;
  return (
    <>
      <Line>
        {m(
          msg(
            "The agent's commands and file changes and this thread's terminals move to the sandbox. The conversation stays here.",
          ),
        )}
      </Line>
      <Targets
        environmentId={environmentId}
        choice={choice}
        value={chosen?.target.targetId}
        existing={chosen}
        gone={choice.gone}
        bound={false}
      />
      {chosen ? (
        <>
          <View layout={{ gap: 2 }}>
            <Line small color={theme.muted}>
              {m(msg("Folders"))}
            </Line>
            {chosen.roots.map((root) => (
              <Line key={root} small>
                {root}
              </Line>
            ))}
          </View>
          <StartFiles {...start} disabled={request.pending} />
        </>
      ) : null}
      <Reservations threadRef={threadRef} status={status} choice={choice} />
      <ChoiceFooter
        threadRef={threadRef}
        choice={choice}
        request={request}
        reserve={reserveFirst ? chosen : undefined}
        onClose={onClose}
      >
        <Button
          label={m(msg("Use this sandbox"))}
          tone="primary"
          fullWidth
          disabled={request.pending || choice.loading || chosen === undefined || source === null}
          onPress={() => {
            if (chosen === undefined || source === null) return;
            const { targetId, generation } = chosen.target;
            void request.send(
              runAtomCommand(
                appAtomRegistry,
                computeEnvironment.bind,
                {
                  environmentId,
                  input: {
                    threadId,
                    expectedRevision: status.revision,
                    target: { targetId, generation },
                    source,
                    ...(hold ? { holdId: hold.holdId } : {}),
                  },
                },
                { reportFailure: false },
              ),
              onClose,
            );
          }}
        />
      </ChoiceFooter>
    </>
  );
}

function MoveSandbox({
  threadRef,
  status,
  binding,
  request,
  onClose,
}: ChoiceProps & { readonly binding: ComputeBinding }) {
  const { environmentId } = threadRef;
  const m = useMessages();
  const choice = useSandboxChoice(threadRef, status);
  const wanted = sandboxWanted(
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.serverConfig?.settings,
    useAtomValue(environmentThreadShells.threadShellAtom(threadRef)),
  );
  const state = computeMoveState(binding, status);
  const [asked, setAsked] = useState({ state, accepted: false });
  const answer = computeMoveAnswer(state, asked, choice);
  const { current, accepted, picked } = answer;
  const { planned, fresh, existing, gone, value, move, replace } = computeMoveChoice(
    binding,
    status,
    choice.inventory ?? choice.offer,
    answer.choice,
    { picked, accepted, wanted },
  );
  const page = useSandboxSnapshot(threadRef, binding.snapshotDigest);
  const { leftOut, sharedWith = [] } = status;
  const connecting = status.connection === "connecting";
  if (connecting || (!planned && !computeActions(binding, status.connection).has("replace")))
    return (
      <>
        <Line>
          {connecting
            ? m(msg("Reconnecting to the sandbox. The thread can move once it answers."))
            : computeStateLabel(binding, status.connection, m)}
        </Line>
        <Button
          label={m(msg({ context: "button that closes the dialog" })`Close`)}
          fullWidth
          onPress={onClose}
        />
      </>
    );
  const send = () => {
    if (move)
      void request.send(
        runAtomCommand(
          appAtomRegistry,
          computeEnvironment.move,
          { environmentId, input: move },
          { reportFailure: false },
        ),
        onClose,
      );
    else if (replace)
      void request.send(
        runAtomCommand(
          appAtomRegistry,
          computeEnvironment.replace,
          { environmentId, input: replace },
          { reportFailure: false },
        ),
        onClose,
      );
  };
  return (
    <>
      <Line>
        {planned
          ? m(
              msg(
                "The thread moves once no turn is running, with its files, commits, branches and stashes. Running commands and terminals end.",
              ),
            )
          : m(
              msg(
                "The new sandbox starts from the last snapshot. Running commands and terminals end.",
              ),
            )}
      </Line>
      <Targets
        environmentId={environmentId}
        choice={{
          ...choice,
          setPicked: (next) => {
            choice.setPicked(next);
            if (!current) setAsked({ state, accepted: false });
          },
        }}
        fresh={fresh}
        value={value}
        existing={existing}
        gone={gone}
        bound
      />
      {planned ? (
        <>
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
          <Withheld page={page} />
          {leftOut ? (
            <View layout={{ gap: 4 }}>
              <LeftOutFiles
                title={computeMoveLeavesLabel(status, m)}
                leftOut={leftOut}
                roots={binding.roots}
              />
              <SaveToo
                key={status.savedAtMs}
                threadRef={threadRef}
                status={status}
                binding={binding}
              />
            </View>
          ) : null}
        </>
      ) : (
        <>
          {page ? (
            <Line>
              {`${m(msg("Last snapshot"))}: ${m(
                msg`${plural(
                  { count: page.snapshot.pathCount },
                  {
                    one: part`${{ at: savedAtLabel(page.snapshot.verifiedAtMs) }}, ${{ count: page.snapshot.pathCount }} changed file`,
                    other: part`${{ at: savedAtLabel(page.snapshot.verifiedAtMs) }}, ${{ count: page.snapshot.pathCount }} changed files`,
                  },
                )}`,
              )}`}
            </Line>
          ) : null}
          <Withheld page={page} />
          <Line>
            {m(
              msg(
                "The current branch comes along, with its last 100 commits. So do other local branches and stashes.",
              ),
            )}
          </Line>
          {leftOut ? (
            <LeftOutFiles
              title={m(msg("Not in the snapshot, so these are lost too:"))}
              leftOut={leftOut}
              roots={binding.roots}
            />
          ) : null}
          <SwitchLine
            label={m(msg("Lose the changes made since that snapshot"))}
            value={accepted}
            disabled={request.pending || !current}
            onChange={(next) => setAsked({ state, accepted: next })}
          />
        </>
      )}
      <Reservations threadRef={threadRef} status={status} choice={choice} />
      <ChoiceFooter
        threadRef={threadRef}
        choice={choice}
        request={request}
        reserve={choice.reserveFirst ? existing : undefined}
        onClose={onClose}
      >
        <Button
          label={m(msg({ context: "verb, move the thread to the chosen sandbox" })`Move`)}
          tone="primary"
          fullWidth
          disabled={request.pending || choice.loading || (move === null && replace === null)}
          onPress={send}
        />
      </ChoiceFooter>
    </>
  );
}

function Targets({
  environmentId,
  choice: { options, starting, inventory, admin, loading, failed, setPicked },
  fresh = [],
  value,
  existing,
  gone,
  bound,
}: {
  readonly environmentId: EnvironmentId;
  readonly choice: Choice;
  readonly fresh?: readonly NewSandbox[];
  readonly value: string | undefined;
  readonly existing: ComputeEligibility | undefined;
  readonly gone: boolean;
  readonly bound: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const hostName = useSandboxHostName(environmentId);
  if (loading) return <ActivityIndicator />;
  const rows = computeChoiceRows(fresh, options, hostName, m);
  const ungranted = grantableTargets(
    inventory,
    options.map(({ target }) => target),
  );
  return (
    <>
      {rows.length > 0 ? (
        <GroupedSection title={m(msg("Sandbox"))}>
          {rows.map((row) => (
            <ChoiceRow
              key={row.value}
              title={row.name}
              description={row.detail}
              selected={row.value === value}
              onPress={() => setPicked(row.value)}
            />
          ))}
        </GroupedSection>
      ) : failed || starting.length > 0 ? null : (
        <Line>
          {[
            computeNoChoiceLabel(bound, admin && (bound || ungranted.length === 0), m),
            ...(admin
              ? [m(msg("Create one or give this thread access on the web or desktop."))]
              : []),
          ].join(" ")}
        </Line>
      )}
      {gone ? <Line color={theme.warningForeground}>{m(COMPUTE_CHOICE_GONE)}</Line> : null}
      {starting.map((target) => (
        <Line key={target.targetId} color={theme.muted}>
          {`${computeShortName(target.name)} · ${computeTargetStatusLabel("starting", m)}`}
        </Line>
      ))}
      {existing?.shared ? (
        <Line>
          {m(
            msg(
              "This sandbox runs for another thread. Each thread has its own folder, but threads in one sandbox can read and change each other’s files.",
            ),
          )}
        </Line>
      ) : null}
    </>
  );
}

function useStartFiles(
  threadRef: ScopedThreadRef,
  roots: readonly string[],
  first: boolean,
  shared: boolean,
) {
  const { environmentId } = threadRef;
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const project = useAtomValue(projectAtomOrNone(environmentId, shell?.projectId));
  const cwd = shell?.worktreePath ?? project?.workspaceRoot;
  const read = useOptionalAtomValue(
    cwd === undefined
      ? null
      : reviewEnvironment.diffPreview({ environmentId, input: { cwd, ...CURRENT_COMMIT_PREVIEW } }),
  );
  const preview = read === null ? null : AsyncResult.getOrElse(read, () => null);
  const [picked, setPicked] = useState<ComputeStartFrom | null>(null);
  const [typed, setTyped] = useState("");
  const current = {
    loading: read !== null && preview === null && read._tag !== "Failure",
    ...computeCurrentCommit(preview),
  };
  return {
    ...computeStartFiles(picked, typed, roots, first, shared, current),
    current,
    first,
    typed,
    setTyped,
    setPicked,
  };
}

function StartFiles({
  from,
  choices,
  current,
  first,
  typed,
  setTyped,
  setPicked,
  disabled,
}: ReturnType<typeof useStartFiles> & { readonly disabled: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  const labels: Record<ComputeStartFrom, string> = {
    current: m(msg("Start from the project’s current commit")),
    commit: choices.includes("current")
      ? m(msg("Start from another commit"))
      : m(msg("Start from a commit")),
    worker: m(msg("Start from the files already in the sandbox")),
  };
  const currentLabel =
    current.commit === null
      ? "…"
      : [current.branch, current.commit.slice(0, 8)].filter(Boolean).join(" · ");
  return (
    <>
      <GroupedSection title={m(msg("Files to start from"))}>
        {choices.map((choice) => (
          <ChoiceRow
            key={choice}
            title={labels[choice]}
            {...(choice === "current" ? { description: currentLabel } : {})}
            selected={choice === from}
            disabled={disabled}
            onPress={() => setPicked(choice)}
          />
        ))}
      </GroupedSection>
      {from === "commit" ? (
        <Field>
          {disabled ? (
            <Line>{typed}</Line>
          ) : (
            <TextInput
              ref={typeLiterally}
              placeholder={m(msg("Full commit hash"))}
              defaultValue={typed}
              onTextChanged={({ text }) => setTyped(text)}
              layout={{ height: 44 }}
            />
          )}
        </Field>
      ) : null}
      {from === "worker" ? null : (
        <Line color={theme.muted}>
          {[
            m(msg("Uncommitted changes don’t come along.")),
            ...(first
              ? []
              : [
                  m(
                    msg(
                      "Files this thread left in the sandbox move to a folder beside the new ones.",
                    ),
                  ),
                ]),
          ].join(" ")}
        </Line>
      )}
    </>
  );
}

/** The request, or first the reservation of `reserve`, which costs money. */
function ChoiceFooter({
  threadRef,
  choice,
  request,
  reserve,
  onClose,
  children,
}: Omit<ChoiceProps, "status"> & {
  readonly choice: Choice;
  readonly reserve: ComputeEligibility | undefined;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  return (
    <Footer error={request.error ?? choice.error}>
      {choice.failed ? (
        <Button label={m(msg("Try again"))} tone="primary" fullWidth onPress={choice.refresh} />
      ) : reserve ? (
        <ReserveFirst
          key={reserve.target.targetId}
          threadRef={threadRef}
          option={reserve}
          choice={choice}
          request={request}
        />
      ) : (
        children
      )}
      <Button label={m(msg("Cancel"))} fullWidth disabled={request.pending} onPress={onClose} />
    </Footer>
  );
}

/** Keeps a sandbox that costs money for this thread alone, at a price shown first. */
function ReserveFirst({
  threadRef: { environmentId, threadId },
  option,
  choice: { inventory },
  request,
}: Pick<ChoiceProps, "threadRef" | "request"> & {
  readonly option: ComputeEligibility;
  readonly choice: Choice;
}) {
  const theme = useTheme();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.lease.permissionAtom(environmentId));
  const [picked, setPicked] = useState(3600);
  const [sent, setSent] = useState<number | null>(null);
  const { cost, expiresAtMs } = option.target;
  const { durations, choice, seconds, price, problem, input } = computeReservation(
    option,
    inventory?.budget ?? undefined,
    picked,
    sent,
    toServerClock(environmentId, useSecondClock(true)),
    m,
  );
  const reserve = async () => {
    if (input === null) return;
    setSent(seconds);
    const result = await request.send(
      runAtomCommand(
        appAtomRegistry,
        computeEnvironment.lease,
        { environmentId, input: { threadId, ...input } },
        { reportFailure: false },
      ),
    );
    if (result._tag === "Success" || !computeOutcomeUnknown(result.cause)) setSent(null);
  };
  const priced =
    cost.kind === "metered" && choice !== undefined
      ? `${
          cost.paidBy
            ? computeCostLabel(cost, m)
            : computePriceLabel(
                cost.hourlyMicros,
                price,
                choice === UNTIL_STOP && expiresAtMs !== null
                  ? { until: savedAtLabel(expiresAtMs) }
                  : { duration: computeDurationLabel(seconds, m) },
                m,
              )
        }. `
      : "";
  return (
    <>
      {choice === undefined ? null : (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}>
          <View layout={{ flex: 1 }}>
            <Line>{m(msg({ context: "how long something is allowed or reserved" })`For`)}</Line>
          </View>
          <Text fontSize={14} fontWeight="medium" color={theme.primaryText}>
            {computeDurationLabel(choice, m)}
          </Text>
          <Icon name="chevron.up.chevron.down" size={12} color={theme.chevron} />
          <MenuOverlay
            accessibilityTitle={m(msg("How long"))}
            items={durations.map((duration) => ({
              id: String(duration),
              title: computeDurationLabel(duration, m),
              group: "",
              on: duration === choice,
            }))}
            onSelect={(id) => {
              setPicked(Number(id));
              setSent(null);
            }}
          />
        </View>
      )}
      <Line>
        {`${priced}${m(msg("No other thread can use it until the time is up or you release it."))}`}
      </Line>
      {problem === null ? null : <Line color={theme.danger}>{problem}</Line>}
      <Button
        label={computeReserveLabel(price, m)}
        tone="primary"
        fullWidth
        disabled={!allowed || request.pending || input === null}
        onPress={() => void reserve()}
      />
    </>
  );
}

function Reservations({
  threadRef,
  status,
  choice: { targets, inventory },
}: Pick<ChoiceProps, "threadRef" | "status"> & { readonly choice: Choice }) {
  const known = [...(targets ?? []), ...(inventory?.items ?? [])];
  return computeReservations(status).map((hold) => (
    <Reservation
      key={hold.holdId}
      threadRef={threadRef}
      hold={hold}
      name={known.find(({ target }) => sameComputeTarget(target, hold.target))?.target.name}
    />
  ));
}

function Reservation({
  threadRef: { environmentId, threadId },
  hold,
  name,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly hold: ComputeHold;
  readonly name: string | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { pending, error, send } = useSandboxRequest();
  return (
    <View layout={{ gap: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View layout={{ flex: 1, minWidth: 0 }}>
          {name === undefined ? null : <Line maxLines={1}>{computeShortName(name)}</Line>}
          <Line color={theme.muted}>
            {computeReservedLabel(hold, savedAtLabel(hold.expiresAtMs), m)}
          </Line>
        </View>
        <Button
          label={m(msg({ context: "verb, end a reservation" })`Release`)}
          compact
          disabled={pending}
          onPress={() =>
            void send(
              runAtomCommand(
                appAtomRegistry,
                computeEnvironment.release,
                { environmentId, input: { threadId, holdId: hold.holdId } },
                { reportFailure: false },
              ),
            )
          }
        />
      </View>
      {error === null ? null : <Line color={theme.danger}>{error}</Line>}
    </View>
  );
}
