import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  computeActions,
  computeCostLabel,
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
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeEligibility,
  ComputeHold,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import {
  computeAdminAtom,
  computeEnvironment,
  useNewSandboxOffer,
  useSandboxHostName,
  useThreadComputeQuery,
} from "../../state/compute";
import { useEnvironmentServerConfig, useProject, useThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { reviewEnvironment } from "../../state/review";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  Footer,
  LeftOutFiles,
  SwitchRow,
  useSandboxRequest,
  useSandboxSnapshot,
  Withheld,
} from "./SandboxSheet";
import { SaveToo } from "./ThreadSandboxBar";
import { useVisibleSecondClock } from "./use-visible-second-clock";

interface ChoiceProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly request: ReturnType<typeof useSandboxRequest>;
  readonly onClose: () => void;
}

/** Chooses the sandbox a thread works in, or the one it goes on in from the sandbox it has. */
export function SandboxChoiceSheet({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }>) {
  const { environmentId, threadId } = route.params;
  const threadRef = { environmentId, threadId };
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const request = useSandboxRequest();
  const query = useThreadComputeQuery(threadRef);
  const current = query.data;
  const [status, setStatus] = useState(current);
  const [closing, setClosing] = useState(false);
  // The binding can change before the request that changes it is answered.
  if (status !== current && !request.pending && !closing) setStatus(current);
  const close = () => {
    setClosing(true);
    // Dismissed meanwhile, a plain goBack would pop the screen underneath instead.
    if (navigation.isFocused()) navigation.goBack();
  };
  const title = status?.binding ? gt`Move to another sandbox` : gt`Run in a sandbox`;
  const props = { threadRef, request, onClose: close };
  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-4 px-5 pt-3"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) }}
      keyboardShouldPersistTaps="handled"
    >
      {status === null ? (
        query.error === null ? (
          <AppActivityIndicator />
        ) : (
          <Footer error={query.error}>
            <Button
              label={gt`Try again`}
              tone="primary"
              fullWidth
              loading={query.isPending}
              onPress={query.refresh}
            />
          </Footer>
        )
      ) : status.binding ? (
        <MoveSandbox {...props} status={status} binding={status.binding} />
      ) : (
        <ChooseSandbox {...props} status={status} />
      )}
    </ScrollView>
  );
  if (Platform.OS === "ios")
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={title} onClose={close} />
        {content}
      </View>
    );
  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={title} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

/** What the thread may move into, asked again until a sandbox that starts has answered. */
function useSandboxChoice(threadRef: ScopedThreadRef, status: ComputeBindingStatus) {
  const { environmentId, threadId } = threadRef;
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const targets = useEnvironmentQuery(
    computeEnvironment.targets({ environmentId, input: { threadId } }),
  );
  const inventory = useEnvironmentQuery(admin ? computeEnvironment.inventory(environmentId) : null);
  const { binding, connection } = status;
  const offer = useNewSandboxOffer(
    !admin && binding !== null && computeActions(binding, connection).has("move")
      ? threadRef
      : null,
  );
  const [picked, setPicked] = useState<string | null>(null);
  const choice = computeSandboxChoice(status, targets.data, inventory.data, picked);
  const waits = choice.waits && !targets.isPending;
  const checkAgain = useEffectEvent(targets.refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server again until the sandbox that is waited for answers, which nothing announces
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => checkAgain(), 3000);
    return () => clearTimeout(timer);
  }, [waits]);
  return {
    ...choice,
    admin,
    targets: targets.data,
    offer: offer.data,
    inventory: inventory.data,
    error: targets.error ?? inventory.error ?? offer.error,
    failed: targets.data === null && targets.error !== null,
    loading:
      (targets.data === null && targets.error === null) ||
      (admin && inventory.data === null && inventory.error === null) ||
      (offer.isPending && !offer.isSuccess && offer.error === null),
    refresh: targets.refresh,
    picked,
    setPicked,
  };
}
type Choice = ReturnType<typeof useSandboxChoice>;

function ChooseSandbox({ threadRef, status, request, onClose }: ChoiceProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const choice = useSandboxChoice(threadRef, status);
  const { chosen, hold, reserveFirst } = choice;
  const bind = useAtomCommand(computeEnvironment.bind, { reportFailure: false });
  const start = useStartFiles(
    threadRef,
    chosen?.roots ?? [],
    status.revision === 0,
    chosen?.shared === true,
  );
  const { source } = start;
  return (
    <>
      <Text className="text-sm text-foreground">
        <T>
          The agent&apos;s commands and file changes and this thread&apos;s terminals move to the
          sandbox. The conversation stays here.
        </T>
      </Text>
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
          <View className="gap-0.5">
            <Text className="text-xs text-foreground-muted">
              <T>Folders</T>
            </Text>
            {chosen.roots.map((root) => (
              <Text key={root} className="font-mono text-xs text-foreground">
                {root}
              </Text>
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
          label={gt`Use this sandbox`}
          tone="primary"
          fullWidth
          loading={request.pending}
          disabled={choice.loading || chosen === undefined || source === null}
          onPress={() => {
            if (chosen === undefined || source === null) return;
            const { targetId, generation } = chosen.target;
            void request.send(
              bind({
                environmentId,
                input: {
                  threadId,
                  expectedRevision: status.revision,
                  target: { targetId, generation },
                  source,
                  ...(hold ? { holdId: hold.holdId } : {}),
                },
              }),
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
  const gt = useGT();
  const m = useMessages();
  const choice = useSandboxChoice(threadRef, status);
  const wanted = sandboxWanted(
    useEnvironmentServerConfig(environmentId)?.settings,
    useThreadShell(threadRef),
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
  const sendMove = useAtomCommand(computeEnvironment.move, { reportFailure: false });
  const sendReplace = useAtomCommand(computeEnvironment.replace, { reportFailure: false });
  const page = useSandboxSnapshot(threadRef, binding.snapshotDigest);
  const { leftOut, sharedWith = [] } = status;
  const connecting = status.connection === "connecting";
  if (connecting || (!planned && !computeActions(binding, status.connection).has("replace")))
    return (
      <>
        <Text className="text-sm text-foreground">
          {connecting ? (
            <T>Reconnecting to the sandbox. The thread can move once it answers.</T>
          ) : (
            computeStateLabel(binding, status.connection, m)
          )}
        </Text>
        <Footer error={null}>
          <Button
            label={gt({ context: "button that closes the dialog" })`Close`}
            fullWidth
            onPress={onClose}
          />
        </Footer>
      </>
    );
  return (
    <>
      <Text className="text-sm text-foreground">
        {planned ? (
          <T>
            The thread moves once no turn is running, with its files, commits, branches and stashes.
            Running commands and terminals end.
          </T>
        ) : (
          <T>The new sandbox starts from the last snapshot. Running commands and terminals end.</T>
        )}
      </Text>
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
          <Text className="text-sm text-foreground">
            {sharedWith.length > 0 ? (
              <T>
                Files Git ignores and files that hold credentials don’t come along. This sandbox
                runs on while other threads use it.
              </T>
            ) : (
              <T>
                Files Git ignores and files that hold credentials don’t come along. They are lost
                when this sandbox stops after the move.
              </T>
            )}
          </Text>
          <Withheld page={page} />
          {leftOut ? (
            <View className="gap-1">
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
            <Text className="text-sm text-foreground">
              <T>Last snapshot</T>
              {": "}
              {gt`${plural(
                { count: page.snapshot.pathCount },
                {
                  one: part`${{ at: savedAtLabel(page.snapshot.verifiedAtMs) }}, ${{ count: page.snapshot.pathCount }} changed file`,
                  other: part`${{ at: savedAtLabel(page.snapshot.verifiedAtMs) }}, ${{ count: page.snapshot.pathCount }} changed files`,
                },
              )}`}
            </Text>
          ) : null}
          <Withheld page={page} />
          <Text className="text-sm text-foreground">
            <T>
              The current branch comes along, with its last 100 commits. So do other local branches
              and stashes.
            </T>
          </Text>
          {leftOut ? (
            <LeftOutFiles
              title={gt`Not in the snapshot, so these are lost too:`}
              leftOut={leftOut}
              roots={binding.roots}
            />
          ) : null}
          <SwitchRow
            label={gt`Lose the changes made since that snapshot`}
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
          label={gt({ context: "verb, move the thread to the chosen sandbox" })`Move`}
          tone="primary"
          fullWidth
          loading={request.pending}
          disabled={choice.loading || (move === null && replace === null)}
          onPress={() => {
            if (move) void request.send(sendMove({ environmentId, input: move }), onClose);
            else if (replace)
              void request.send(sendReplace({ environmentId, input: replace }), onClose);
          }}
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
  const gt = useGT();
  const m = useMessages();
  const hostName = useSandboxHostName(environmentId);
  if (loading) return <AppActivityIndicator />;
  const rows = computeChoiceRows(fresh, options, hostName, m);
  const ungranted = grantableTargets(
    inventory,
    options.map(({ target }) => target),
  );
  return (
    <>
      {rows.length > 0 ? (
        <ListSection title={gt`Sandbox`}>
          {rows.map((row, index) => (
            <ListChoiceRow
              key={row.value}
              label={row.name}
              description={row.detail}
              selected={row.value === value}
              separated={index > 0}
              onPress={() => setPicked(row.value)}
            />
          ))}
        </ListSection>
      ) : failed || starting.length > 0 ? null : (
        <Text className="text-sm text-foreground">
          {computeNoChoiceLabel(bound, admin && (bound || ungranted.length === 0), m)}
          {admin ? (
            <>
              {" "}
              <T>Create one or give this thread access on the web or desktop.</T>
            </>
          ) : null}
        </Text>
      )}
      {gone ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-warning-foreground">
          {m(COMPUTE_CHOICE_GONE)}
        </Text>
      ) : null}
      {starting.map((target) => (
        <Text
          key={target.targetId}
          accessibilityLiveRegion="polite"
          className="text-sm text-foreground-muted"
        >
          {computeShortName(target.name)} · {computeTargetStatusLabel("starting", m)}
        </Text>
      ))}
      {existing?.shared ? (
        <Text className="text-sm text-foreground">
          <T>
            This sandbox runs for another thread. Each thread has its own folder, but threads in one
            sandbox can read and change each other’s files.
          </T>
        </Text>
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
  const shell = useThreadShell(threadRef);
  const project = useProject(shell && scopeProjectRef(environmentId, shell.projectId));
  const cwd = shell?.worktreePath ?? project?.workspaceRoot;
  const { data, error } = useEnvironmentQuery(
    cwd === undefined
      ? null
      : reviewEnvironment.diffPreview({ environmentId, input: { cwd, ...CURRENT_COMMIT_PREVIEW } }),
  );
  const [picked, setPicked] = useState<ComputeStartFrom | null>(null);
  const [typed, setTyped] = useState("");
  const current = {
    loading: cwd !== undefined && data === null && error === null,
    ...computeCurrentCommit(data),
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
  const gt = useGT();
  const labels: Record<ComputeStartFrom, string> = {
    current: gt`Start from the project’s current commit`,
    commit: choices.includes("current") ? gt`Start from another commit` : gt`Start from a commit`,
    worker: gt`Start from the files already in the sandbox`,
  };
  return (
    <>
      <ListSection title={gt`Files to start from`}>
        {choices.map((choice, index) => (
          <ListChoiceRow
            key={choice}
            label={labels[choice]}
            description={
              choice === "current"
                ? current.commit === null
                  ? "…"
                  : [current.branch, current.commit.slice(0, 8)].filter(Boolean).join(" · ")
                : undefined
            }
            selected={choice === from}
            separated={index > 0}
            disabled={disabled}
            onPress={() => setPicked(choice)}
          />
        ))}
      </ListSection>
      {from === "commit" ? (
        <TextInput
          accessibilityLabel={gt`Full commit hash`}
          placeholder={gt`Full commit hash`}
          className="font-mono text-sm"
          value={typed}
          editable={!disabled}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          onChangeText={setTyped}
        />
      ) : null}
      {from === "worker" ? null : (
        <Text className="text-sm text-foreground-muted">
          <T>Uncommitted changes don’t come along.</T>
          {first ? null : (
            <>
              {" "}
              <T>Files this thread left in the sandbox move to a folder beside the new ones.</T>
            </>
          )}
        </Text>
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
  const gt = useGT();
  return (
    <Footer error={request.error ?? choice.error}>
      {choice.failed ? (
        <Button label={gt`Try again`} tone="primary" fullWidth onPress={choice.refresh} />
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
      <Button label={gt`Cancel`} fullWidth disabled={request.pending} onPress={onClose} />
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
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.lease.permissionAtom(environmentId));
  const lease = useAtomCommand(computeEnvironment.lease, { reportFailure: false });
  const [picked, setPicked] = useState(3600);
  const [sent, setSent] = useState<number | null>(null);
  const { cost, expiresAtMs } = option.target;
  const { durations, choice, seconds, price, problem, input } = computeReservation(
    option,
    inventory?.budget ?? undefined,
    picked,
    sent,
    toServerClock(environmentId, useVisibleSecondClock(true)),
    m,
  );
  const reserve = async () => {
    if (input === null) return;
    setSent(seconds);
    const result = await request.send(lease({ environmentId, input: { threadId, ...input } }));
    if (result._tag === "Success" || !computeOutcomeUnknown(result.cause)) setSent(null);
  };
  return (
    <>
      {choice === undefined ? null : (
        <View className="flex-row items-center justify-between gap-3">
          <Text className="text-sm text-foreground">
            <T context="how long something is allowed or reserved">For</T>
          </Text>
          <Menu
            accessibilityLabel={gt`How long`}
            actions={durations.map((duration) => ({
              id: String(duration),
              title: computeDurationLabel(duration, m),
              state: duration === choice ? ("on" as const) : ("off" as const),
            }))}
            onPressAction={({ nativeEvent }) => {
              setPicked(Number(nativeEvent.event));
              setSent(null);
            }}
          >
            <View className="flex-row items-center gap-1.5 py-2">
              <Text className="text-sm font-t3-medium text-primary-text">
                {computeDurationLabel(choice, m)}
              </Text>
              <SymbolView
                name={{ ios: "chevron.up.chevron.down", android: "keyboard_arrow_down" }}
                size={12}
                tintColorClassName="accent-primary-text"
              />
            </View>
          </Menu>
        </View>
      )}
      <Text className="text-sm text-foreground">
        {cost.kind === "metered" && choice !== undefined ? (
          <>
            {cost.paidBy
              ? computeCostLabel(cost, m)
              : computePriceLabel(
                  cost.hourlyMicros,
                  price,
                  choice === UNTIL_STOP && expiresAtMs !== null
                    ? { until: savedAtLabel(expiresAtMs) }
                    : { duration: computeDurationLabel(seconds, m) },
                  m,
                )}
            {". "}
          </>
        ) : null}
        <T>No other thread can use it until the time is up or you release it.</T>
      </Text>
      {problem === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {problem}
        </Text>
      )}
      <Button
        label={computeReserveLabel(price, m)}
        tone="primary"
        fullWidth
        loading={request.pending}
        disabled={!allowed || input === null}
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
  const gt = useGT();
  const m = useMessages();
  const release = useAtomCommand(computeEnvironment.release, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  return (
    <View className="gap-1">
      <View className="flex-row items-center gap-3">
        <View className="min-w-0 flex-1">
          {name === undefined ? null : (
            <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
              {computeShortName(name)}
            </Text>
          )}
          <Text className="text-sm text-foreground-muted">
            {computeReservedLabel(hold, savedAtLabel(hold.expiresAtMs), m)}
          </Text>
        </View>
        <Button
          label={gt({ context: "verb, end a reservation" })`Release`}
          size="compact"
          loading={pending}
          onPress={() =>
            void send(release({ environmentId, input: { threadId, holdId: hold.holdId } }))
          }
        />
      </View>
      {error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}
