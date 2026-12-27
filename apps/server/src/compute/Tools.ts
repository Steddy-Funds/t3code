import {
  ComputeAskMachineInput,
  ComputeBindInput,
  ComputeBringCommitsInput,
  ComputeCaptureInput,
  ComputeCreateInput,
  ComputeDeployInput,
  ComputeDispatchInput,
  ComputeFileOperation,
  ComputeJobInput,
  ComputeLeaseInput,
  ComputeListInput,
  ComputeOffloadInput,
  ComputePlaceInput,
  ComputeProcessOperation,
  ComputeReleaseInput,
  ComputeRunInput,
  ComputeSnapshotInput,
  ComputeStopInput,
  ComputeSwitchInput,
  ComputeThreadInput,
  ComputeInlineOperation,
  type ComputeOperation,
  NonNegativeInt,
  PositiveInt,
  RunAttemptId,
  TrimmedNonEmptyString,
  type ComputeBindingStatus,
  type ComputeCommandOutput,
  type ComputeCommits,
  type ComputeDispatchResult,
  type ComputeFailure,
  type ComputeJob,
  type ComputeJobResult,
  type ComputeRunRecord,
  type ComputeSwitch,
  type EnvironmentId,
  type OrchestrationV2RestartCancelledBackgroundWork,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import type { McpComputeAccess } from "../mcp/McpInvocationContext.ts";
import type { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import { OFFLOADS_KEPT } from "./ComputeStore.ts";
import { failure, MAX_OUTPUT_CHARS, operationId, OUTPUT_CHARS, outOfMemoryText } from "./Core.ts";
import {
  changedInMerge,
  childrenProblem,
  noWayBackProblem,
  noWayBackText,
  notQueued,
  oneWayProblem,
  subagentsProblem,
} from "./Launch.ts";
import { machineNamed } from "./MachineAccess.ts";
import {
  mayGoOn,
  NOT_A_SANDBOX,
  notStarted,
  STAYS_HERE,
  statusForAgent,
  stoppedRefusal,
} from "./Refusals.ts";
import { RUNS_AT_A_TIME, type ComputeRunOpened } from "./Runs.ts";
import { sharingText } from "./SharingText.ts";
import { cannotStart } from "./Start.ts";
import type { SwitchOptions } from "./Switch.ts";
import { switchRequestId } from "./SwitchMessage.ts";
import { problemText } from "./workspace/Commits.ts";

export type SandboxMove = Effect.Success<ReturnType<ThreadLaunchService["Service"]["checkMove"]>>;
type Caller = Extract<ComputeActor, { kind: "thread" }>;
type Service = ComputeService["Service"];
type RunningWork = Pick<OrchestrationV2RestartCancelledBackgroundWork, "kind" | "label">;
/** What a tool can do to its own thread. */
interface Thread {
  /**
   * Queues the thread's next message in place of the one that waits. The user sees it as `summary`
   * where one is given. Says whether it could.
   */
  readonly next: (requestId: string, text: string, summary?: string) => Effect.Effect<boolean>;
  /** Moves the thread to a linked machine once the turn ends, or says why it can't. */
  readonly move: (input: {
    readonly environmentId: EnvironmentId;
    readonly continuationPrompt: string;
    readonly now: { readonly reason: string };
  }) => Effect.Effect<string | null>;
  /** What a sandbox would start from for a thread that works on this machine, or why it can't. */
  readonly checkMove: (baseRef?: string) => Effect.Effect<SandboxMove, ComputeFailure>;
  /** Why no sandbox can have its project. */
  readonly projectProblem: Effect.Effect<string | null>;
  /** Whether such a message waits. */
  readonly waits: Effect.Effect<boolean>;
  /** Takes it back. */
  readonly withdrawNext: Effect.Effect<void>;
  /** What its agent has running here beside the turn, which ends when the thread moves. */
  readonly stillRuns: Effect.Effect<ReadonlyArray<RunningWork>>;
  /** Shows a request for a machine in the thread. */
  readonly ask: (input: ComputeAskMachineInput) => Effect.Effect<unknown, ComputeFailure>;
}
type Run<A> = (
  service: Service,
  actor: Caller,
  input: A & { threadId: ThreadId },
  thread: Thread,
) => Effect.Effect<unknown, ComputeFailure>;

function tool<A>(
  name: string,
  description: string,
  parameters: Schema.Decoder<A>,
  run: Run<A>,
  /** A harness that runs calls in turn may run one that changes nothing beside others like it. */
  readOnlyHint = false,
  /** What agents see, where it still takes more from a session that read an earlier version. */
  advertised: Schema.Top = parameters,
) {
  const decode = Schema.decodeUnknownEffect(parameters, { onExcessProperty: "error" });
  const document = Schema.toJsonSchemaDocument(advertised, { onExcessProperty: "error" });
  const inputSchema = { ...document.schema, $defs: document.definitions, type: "object" as const };
  const invoke = Effect.fn("ComputeTools.invoke")(function* (
    service: Service,
    actor: Caller,
    payload: unknown,
    thread: Thread,
  ) {
    const args = yield* decode(payload).pipe(
      Effect.mapError(() => failure("invalid_request", "protocol")),
    );
    // Only a tool that reads other threads has a `threadId` to give. The rest refuse one.
    return yield* run(service, actor, { threadId: actor.threadId, ...args }, thread);
  });
  return { name, description, inputSchema, hints: { readOnlyHint }, invoke };
}

const dispatchHelp: Record<Exclude<ComputeOperation["kind"], "terminal">, string> = {
  read: "Read a file in the workspace, or one attached to a message. Select base64 for a binary file.",
  list: "List one workspace directory.",
  search: "Find literal text under a workspace directory. Use a glob to filter paths.",
  write:
    "Write a workspace file. Use expectedDigest to reject a concurrent edit or null for a new file.",
  patch: "Apply a unified diff under cwd. Use a/ and b/ paths.",
  exec: "Run a shell command and wait for it. Your later calls wait too, so set `detached` for anything longer than a few seconds: the command then runs beside your reads, Git and other commands, and compute_job shows its output and how it ended. One that isn't detached goes on after 2 minutes too, and you get what it printed so far, but it ends if the user stops the turn.",
  git: "Run Git with the given argument vector.",
  test: "Run a test command in the workspace and wait for it, as compute_exec does. For a long one, use compute_exec with `detached`.",
  service:
    "Start a service and reserve its loopback port for previews. A restart of T3 or the sandbox ends it.",
  skill: "Read a file from an installed skill by name and relative path.",
};

/** `bringCommits` as its agent needs it: what is out now, or what to change first. */
function broughtOut(found: ComputeCommits) {
  const { branch, head, applied, commits, uncommitted, pushed, pushProblem, problems } = found;
  if (problems.length)
    return { pushed: false, problems: problems.map((problem) => problemText(problem, found)) };
  if (!applied)
    return { pushed: false, uncommitted, problems: ["There is no new commit in this sandbox."] };
  return {
    branch,
    head,
    commits: commits.map(({ id, subject }) => ({ id, subject })),
    uncommitted,
    pushed: pushed === true,
    ...(pushProblem ? { problems: [pushProblem.message] } : {}),
  };
}

const NOT_OPENED: Record<Extract<ComputeRunOpened, { problem: string }>["problem"], string> = {
  rights:
    "Only a top-level thread with full access can open it. The user can save it from the run in its thread.",
  running: "That run still goes on. Its log can be opened once it has ended.",
  removed: "T3 Code no longer has it.",
  shared:
    "Another thread works in this sandbox and could read it too, and it may hold a key. The user can save it from the run in its thread, or ask a thread with a sandbox of its own.",
};
/** The run's other details are still worth having. */
const notOpened = ({ code }: ComputeFailure, stopped: boolean) =>
  stopped
    ? "This thread's sandbox has stopped, so there is nowhere to put it. Trying again won't help. The user can save it from the run in its thread."
    : code === "no_capacity"
      ? "This sandbox has no room for it. Make room there, or ask the user to save it from the run in its thread."
      : code === "not_found"
        ? NOT_OPENED.removed
        : "It could not be put where this thread can read it. Trying once more is fine.";
const isNotFound = ({ code }: ComputeFailure) => code === "not_found";
/** All output of a command passes here on its way to an agent. */
function lastOf(output: ComputeCommandOutput, chars: number) {
  const { stdout, stderr } = output;
  const truncated = output.truncated || stdout.length > chars || stderr.length > chars;
  return {
    stdout: stdout.slice(-chars).toWellFormed(),
    stderr: stderr.slice(-chars).toWellFormed(),
    truncated,
    ...(truncated && {
      note: `Only the end: at most the last ${chars} characters of each stream.`,
    }),
  };
}

function outcome({ state, exit }: ComputeJob) {
  switch (state) {
    case "succeeded":
      return "It succeeded.";
    case "failed":
      if (exit?.outOfMemory) return `It failed: ${outOfMemoryText(exit.outOfMemory)}`;
      return exit?.exitCode == null
        ? `It failed: it was ended${exit?.signal ? ` by ${exit.signal}` : ""} before it was done.`
        : `It failed with exit code ${exit.exitCode}.`;
    case "cancelled":
      return "It was cancelled.";
    case "cancel_requested":
      return "It is being cancelled.";
    case "not_started":
      return "It never started.";
    case "unknown":
      return "T3 can't tell right now whether it still runs.";
    default:
      return "It is still running.";
  }
}

/** A job as its agent needs it: how it ended comes before what can be a lot of output. */
function shownJob({ job, output }: ComputeJobResult, chars: number) {
  const result = outcome(job);
  if (output) return { result, job, output: lastOf(output, chars) };
  if (job.state === "not_started") return { result, job };
  return {
    result,
    job,
    // Only a linked machine with an older T3 finds a job running and has no output for it.
    note:
      job.state === "running"
        ? "The machine it runs through has an older T3, so its output can't be read while it runs. Ask again once it ended."
        : "T3 can't get its output now. After a restart of T3 or the sandbox it is gone.",
  };
}

/** What a call that started a job says: its output, or how to follow it when it isn't done. */
function startedJob<A extends Pick<ComputeJobResult, "job" | "output">>(result: A) {
  const { job, output } = result;
  if (job.state !== "running")
    return { ...result, ...(output && { output: lastOf(output, MAX_OUTPUT_CHARS) }) };
  if (!output)
    return {
      ...result,
      note: "It still runs. compute_job with its jobId shows the last part of its output and how it ended.",
    };
  return {
    ...result,
    output: lastOf(output, OUTPUT_CHARS),
    note: "It is not done and still runs. `output` is what it printed so far. compute_job with its jobId shows the last part of its output again, with what came since, and how it ended.",
  };
}
const started = (result: ComputeDispatchResult) =>
  result.kind === "job" ? startedJob(result) : result;

/** The file is written, so a status that can't be read only leaves out the note. */
const withSaveProblem = <A extends object>(service: Service, actor: Caller, result: A) =>
  service.binding(actor, { threadId: actor.threadId }).pipe(
    Effect.map(({ saveProblem }) =>
      saveProblem?.reason === "merge" ? { ...result, note: changedInMerge } : result,
    ),
    Effect.orElseSucceed(() => result),
  );

const listedRun = ({ runtime, ...run }: ComputeRunRecord) => ({
  ...Struct.pick(run, ["threadId", "runId", "startedAtMs", "endedAtMs", "outcome", "costMicros"]),
  ...(run.failureCode && { failureCode: run.failureCode }),
  harness: runtime.driver,
});

const decodeDispatch = Schema.decodeUnknownEffect(ComputeDispatchInput);
const dispatchFields = Struct.omit(ComputeDispatchInput.fields, ["operation", "threadId"]);
// No terminal: nothing would show an agent what it prints.
const [git, exec, test, service] = ComputeProcessOperation.members;
const [, skill] = ComputeInlineOperation.members;
const ops = [...ComputeFileOperation.members, git, exec, test, service, skill];
const readOnlyKinds = new Set<string>(["read", "list", "search", "skill"]);
const dispatchTools = ops.map((schema) => {
  const { kind, ...fields } = schema.fields;
  return tool(
    kind.literal === "skill" ? "read_compute_skill" : `compute_${kind.literal}`,
    dispatchHelp[kind.literal] +
      " Supply the current bindingRevision and a unique clientRequestId. An explicit target affects only this call.",
    Schema.Struct({ ...dispatchFields, ...fields }),
    (service, actor, { threadId, bindingRevision, clientRequestId, target, holdId, ...args }) =>
      decodeDispatch({
        threadId,
        bindingRevision,
        clientRequestId,
        ...(target ? { target } : {}),
        ...(holdId ? { holdId } : {}),
        operation: { kind: kind.literal, ...args },
      }).pipe(
        Effect.mapError(() => failure("invalid_request", "protocol")),
        Effect.flatMap((input) => service.dispatch(actor, input)),
        Effect.flatMap((result) =>
          result.kind === "changed" && !target
            ? withSaveProblem(service, actor, result)
            : Effect.succeed(started(result)),
        ),
      ),
    readOnlyKinds.has(kind.literal),
  );
});

const HAS_FILES =
  "This thread worked in a sandbox before and goes on with the files that one had, so it takes no `baseRef`. Call again without it, and merge what the work needs there.";
const NAMED_FILES = 10;
export const HAPPENS_AT_END = "It happens when this turn ends. End it now, without further work.";
const REPLACED = "This replaces what was set to happen after this turn.";
const STILL_STANDS =
  "Only this call was refused: what was set to happen after this turn still happens.";
const NOT_ITS_OWN =
  "Only a top-level thread with full access and outside plan mode can move itself. A fork can't, nor can a thread that another machine started.";

/** Takes back the switch that the thread's agent asked for, or puts back the one before it. */
const takeBack = Effect.fn("ComputeTools.takeBack")(function* (
  service: Service,
  actor: Caller,
  back?: ComputeSwitch,
) {
  const { threadId } = actor;
  const { revision: bindingRevision } = yield* service.binding(actor, { threadId });
  const clientRequestId = operationId();
  const input = { threadId, bindingRevision, clientRequestId, to: null };
  return yield* service.switchTo(actor, input, back && { back });
});

/** The last call of a turn that worked is the one that counts. One that didn't changes nothing. */
const lastCounts = Effect.fn("ComputeTools.lastCounts")(function* <
  A extends { readonly next: string } | { readonly problem: string },
>(service: Service, actor: Caller, { waits }: Thread, call: Effect.Effect<A, ComputeFailure>) {
  const { threadId } = actor;
  const { switching } = yield* service.binding(actor, { threadId });
  const before = switching?.problem ? undefined : switching;
  const stands = before !== undefined || (yield* waits);
  const undo = Effect.gen(function* () {
    const { switching: now } = yield* service.binding(actor, { threadId });
    if (!now?.byAgent && !now?.onwardTo) return;
    const same =
      now.clientRequestId === switching?.clientRequestId &&
      now.requestedAtMs === switching.requestedAtMs;
    if (!same && (before || !now.problem)) yield* takeBack(service, actor, before);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("A switch that did not work out stays", { threadId, error }),
    ),
  );
  const answer = yield* Effect.tapError(call, () => undo);
  if ("problem" in answer) yield* undo;
  if (!stands) return answer;
  return "problem" in answer
    ? { ...answer, problem: `${STILL_STANDS} ${answer.problem}` }
    : { ...answer, next: `${REPLACED} ${answer.next}` };
});

/** Said of what still runs here: only its own agent can tell whether it writes in the folder. */
const runningText = (running: ReadonlyArray<RunningWork>) =>
  running.length
    ? `These still run here and end when the thread moves: ${running
        .slice(0, NAMED_FILES)
        .map(({ label }) => `\`${label}\``)
        .join(
          ", ",
        )}. Stop now what writes in this folder, and start again in the sandbox what you need there.`
    : "";

/**
 * Asks for the switch and queues what its agent goes on with, or says what holds it. Without that
 * message nobody would go on there, so `lastCounts` takes the switch back.
 */
const askSwitch = Effect.fn("ComputeTools.askSwitch")(function* (
  service: Service,
  actor: Caller,
  input: Omit<ComputeSwitchInput, "bindingRevision">,
  say: (requestId: string) => Effect.Effect<boolean>,
  from?: SwitchOptions,
) {
  const { threadId } = actor;
  const { revision: bindingRevision } = yield* service.binding(actor, { threadId });
  const { switching } = yield* service.switchTo(actor, { ...input, bindingRevision }, from);
  if (!switching) return yield* failure("request_conflict", "workspace");
  const { problem, to } = switching;
  if (problem)
    return {
      switched: false,
      problem: childrenProblem(problem.children ?? [], `switch_to_${to}`),
    };
  if (!(yield* say(switchRequestId(switching)))) return { switched: false, problem: notQueued };
  return {
    continues: true,
    next: HAPPENS_AT_END,
  };
});

/** What the agent has to know about the files its sandbox starts with, before its turn ends. */
function startText(
  { starts, ownWorktree, shared, stays, commitsLeft }: Extract<SandboxMove, { starts: unknown }>,
  baseRef: string | undefined,
) {
  const { commit, follows, behind = 0, ahead = 0, base } = starts;
  const apart = [behind && `${behind} behind`, ahead && `${ahead} ahead of`].filter(Boolean);
  const away = apart.join(" and ") || "level with";
  return [
    ownWorktree
      ? "Commits made in the sandbox come back on a new branch, so a pull request that is open from this worktree's branch does not get them."
      : "",
    follows
      ? `The sandbox starts from ${commit}, which is ${away} ${follows} as this machine last fetched it${base ? `, and ${base.behind} behind ${base.name}` : ""}. Nothing can be fetched in the sandbox.`
      : `The sandbox starts from ${commit}. Nothing can be fetched there.`,
    ahead && !ownWorktree && baseRef === undefined
      ? "The commits it is ahead can be the user's own."
      : "",
    shared
      ? "Its uncommitted changes come along as copies. T3 did not make this worktree for this thread alone, so they can be the user's or another thread's: commit only your own, by name."
      : "",
    stays.length
      ? ownWorktree
        ? "The files in `staysHere` do not come along, because of their name, size or kind. They stay in this worktree."
        : `The uncommitted files in \`staysHere\` do not come along. They stay as they are and can be the user's own.${baseRef === undefined ? " If the work needs changes you made yourself, commit those, by name, before you end this turn." : ""}`
      : "",
    commitsLeft
      ? `The project's folder has ${commitsLeft === 1 ? "1 commit" : `${commitsLeft} commits`} that ${baseRef} lacks. They stay there and can be the user's own.`
      : "",
  ].filter(Boolean);
}

/** Said last: after "end this turn now" nobody reads back to an exception. */
function newerText(
  { starts: { follows, behind, base }, ownWorktree }: Extract<SandboxMove, { starts: unknown }>,
  baseRef: string | undefined,
) {
  const newer = behind ? follows : base?.name;
  if (!newer || baseRef === newer) return [];
  const again = ownWorktree
    ? "fetch and merge it here, then call again"
    : `call again with baseRef \`${newer}\``;
  return [
    `But first: if the work needs what is newer in ${newer}, or you can't tell, ${again} before you end this turn.`,
  ];
}

/** What the agent hears once its thread's first sandbox is on the way. */
export function firstSandboxAnswer(
  move: Extract<SandboxMove, { starts: unknown }>,
  baseRef: string | undefined,
  asked: { readonly continues: boolean; readonly next: string },
  running: ReadonlyArray<RunningWork> = [],
) {
  const { starts, comes, stays } = move;
  return {
    continues: asked.continues,
    starts,
    ...(comes && { comesAlong: { uncommitted: comes } }),
    ...(stays.length && {
      staysHere: { uncommitted: stays.length, files: stays.slice(0, NAMED_FILES) },
    }),
    next: [
      ...startText(move, baseRef),
      runningText(running),
      asked.next,
      ...newerText(move, baseRef),
    ]
      .filter(Boolean)
      .join(" "),
  };
}

interface ToSandbox {
  readonly continuationPrompt: string;
  readonly baseRef?: string;
  readonly ownSandbox?: boolean;
}

/** Moves a thread that never had a sandbox from this machine into one. */
const firstSandbox = Effect.fn("ComputeTools.firstSandbox")(function* (
  service: Service,
  actor: Caller,
  { continuationPrompt, baseRef }: ToSandbox,
  { next, checkMove }: Thread,
  running: ReadonlyArray<RunningWork>,
) {
  const { threadId } = actor;
  if (!(yield* service.maySwitch(threadId)))
    return { switched: false, problem: `${NOT_ITS_OWN} ${STAYS_HERE}` };
  const move = yield* checkMove(baseRef);
  if ("problem" in move) return { switched: false, problem: `${move.problem} ${STAYS_HERE}` };
  const wasOn = move.starts.branch;
  const asked = yield* askSwitch(
    service,
    actor,
    { threadId, clientRequestId: operationId(), to: "sandbox" },
    (id) => next(id, continuationPrompt, "Switch to a sandbox"),
    move.base ? { base: move.base } : wasOn ? { wasOn } : {},
  );
  return "problem" in asked ? asked : firstSandboxAnswer(move, baseRef, asked, running);
});

/** Takes a thread out of its sandbox to a machine once the turn ends. */
const toMachine = Effect.fn("ComputeTools.toMachine")(function* (
  s: Service,
  a: Caller,
  input: {
    readonly machine?: string;
    readonly clientRequestId: ComputeSwitchInput["clientRequestId"];
    readonly reason: string;
    readonly continuationPrompt: string;
  },
  { next, move, withdrawNext }: Thread,
) {
  const { threadId } = a;
  const { clientRequestId, reason, continuationPrompt } = input;
  if (!(yield* s.maySwitch(threadId))) return yield* failure("denied", "policy");
  const machines = yield* s.machines(a, { threadId });
  const [here] = machines;
  const machine = input.machine ? machineNamed(machines, input.machine) : here;
  if (!machine) return yield* failure("not_found", "link");
  const children = yield* s.childrenAtWork(threadId);
  if (children.length)
    return { switched: false, problem: childrenProblem(children, "switch_to_machine") };
  const left = yield* s.stranded(threadId);
  if (left?.uncommitted || left?.commitsLeft)
    return { switched: false, problem: oneWayProblem(left) };
  const { environmentId, name } = machine;
  if (environmentId !== here?.environmentId) {
    const problem = yield* move({ environmentId, continuationPrompt, now: { reason } });
    if (problem) return { switched: false, problem };
    // A message that waits when the turn ends would keep the thread here.
    yield* withdrawNext;
    return { machine: name, next: HAPPENS_AT_END };
  }
  const asked = yield* askSwitch(s, a, { threadId, clientRequestId, to: "machine", reason }, (id) =>
    next(id, continuationPrompt, `Switch to ${name}`),
  );
  return {
    ...("problem" in asked ? {} : { machine: name }),
    ...asked,
    ...(left && { back: noWayBackText(left.why) }),
  };
});

/** Goes on from a sandbox that ended. T3 makes the next one when the message starts its turn. */
const nextSandbox = Effect.fn("ComputeTools.nextSandbox")(function* (
  service: Service,
  actor: Caller,
  status: ComputeBindingStatus,
  { continuationPrompt, baseRef, ownSandbox }: ToSandbox,
  { next }: Thread,
) {
  const { threadId, savedAtMs, switching } = status;
  // A fork too, which may not go to the machine. This gives it nothing it didn't have.
  const { own = false } = yield* service.authority(actor, { threadId });
  if (!own || !mayGoOn(status))
    return { switched: false, problem: stoppedRefusal(status, false, own).message };
  if (baseRef !== undefined) return { switched: false, problem: HAS_FILES };
  if (ownSandbox) yield* service.wantOwnSandbox(threadId, true);
  if (!(yield* next(operationId(), continuationPrompt, "Go on in another sandbox")))
    return {
      switched: false,
      problem:
        "T3 could not keep your next message. Stop here and tell the user what is left: this thread goes on in another sandbox once they write again.",
    };
  if (switching?.byAgent && !switching.problem) yield* takeBack(service, actor);
  return {
    continues: true,
    ...(savedAtMs !== undefined && {
      savedAt: DateTime.formatIso(DateTime.makeUnsafe(savedAtMs)),
    }),
    next: HAPPENS_AT_END,
  };
});

/** Takes a thread from this machine into a sandbox once the turn ends. */
const toSandbox = Effect.fn("ComputeTools.toSandbox")(function* (
  s: Service,
  a: Caller,
  input: ToSandbox,
  thread: Thread,
) {
  const { threadId } = a;
  const { continuationPrompt, baseRef, ownSandbox = false } = input;
  const status = yield* s.binding(a, { threadId });
  if (status.binding)
    return status.connection === "stopped"
      ? yield* nextSandbox(s, a, status, input, thread)
      : yield* failure("invalid_request", "workspace");
  const children = yield* s.childrenAtWork(threadId);
  if (children.length)
    return { switched: false, problem: childrenProblem(children, "switch_to_sandbox") };
  const running = yield* thread.stillRuns;
  const subagents = running.filter(({ kind }) => kind === "subagent");
  if (subagents.length)
    return { switched: false, problem: subagentsProblem(subagents.map(({ label }) => label)) };
  if (ownSandbox || status.ownSandbox) yield* s.wantOwnSandbox(threadId, ownSandbox);
  if (!status.onMachine) return yield* firstSandbox(s, a, input, thread, running);
  if (baseRef !== undefined) return { switched: false, problem: HAS_FILES };
  const { oneWay } = yield* s.returned(threadId);
  if (oneWay) return { switched: false, problem: noWayBackProblem(oneWay) };
  const problem = yield* s.startProblem(threadId);
  if (problem && problem !== "not_allowed")
    return { switched: false, problem: `${cannotStart(problem).message} ${STAYS_HERE}` };
  const asked = yield* askSwitch(
    s,
    a,
    { threadId, clientRequestId: operationId(), to: "sandbox" },
    (id) => thread.next(id, continuationPrompt, "Back to a sandbox"),
  );
  return "problem" in asked || !running.length
    ? asked
    : { ...asked, next: `${runningText(running)} ${asked.next}` };
});

export const computeTools = [
  tool(
    "get_compute_binding",
    "Read this thread's binding, revision, roots and current permissions, the names of the saved values its commands can get, and the machines it may use now or ask for. Revision zero means never bound.",
    ComputeThreadInput.mapFields(Struct.omit(["threadId"])),
    (service, actor, input) =>
      Effect.all({
        status: Effect.map(service.binding(actor, input), statusForAgent),
        authorized: service.authorized(actor, input),
        savedValues: service.savedValues(actor, input),
        machines: service.machines(actor, input),
      }),
    true,
  ),
  tool(
    "list_compute",
    `List the running sandboxes this thread may use, in the order T3 Code would choose them, with what is free in each, and what a \`new\` one would cost. If the work needs a certain size, pass it as \`resources\`: all of these then have it. Use one with room before you create another, unless the user asked for a new one. ${sharingText.list} Never starts a sandbox.`,
    ComputeListInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.advise(a, i),
    true,
  ),
  tool(
    "place_compute",
    `Reserve room in a running sandbox from list_compute, ${sharingText.place} use the same clientRequestId. Without room it fails and starts nothing.`,
    ComputePlaceInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.place(a, i),
  ),
  tool(
    "bind_compute",
    `Move this thread into one particular sandbox from its next turn: one from list_compute or create_compute. To move this whole thread to any sandbox, call switch_to_sandbox instead, which does it all in one call. A revision source copies a commit: HEAD is the project's current one, and uncommitted changes stay behind. Call last and stop work after success: this turn still runs on the host. \`continuationPrompt\` resumes work in the sandbox; without it, or if \`continues\` is false, the thread waits for the user. A sandbox you just created may need a minute before it answers. If the move is refused, the thread stays on the host. If the user, their instructions or the project's setting wants this work in a sandbox, stop then, run nothing for it on the host and tell them why: ${NOT_A_SANDBOX}. Only if you chose the sandbox yourself, go on there.`,
    Schema.Struct({
      ...Struct.omit(ComputeBindInput.fields, ["threadId"]),
      continuationPrompt: Schema.optionalKey(TrimmedNonEmptyString),
    }),
    Effect.fnUntraced(function* (s, a, { continuationPrompt, ...input }, { next, projectProblem }) {
      const problem = input.source.kind === "revision" ? yield* projectProblem : null;
      if (problem) return { bound: false, problem: `${problem} ${STAYS_HERE}` };
      const status = yield* s.bind(a, input);
      if (continuationPrompt === undefined) return status;
      return { ...status, continues: yield* next(input.clientRequestId, continuationPrompt) };
    }),
  ),
  tool(
    "create_compute",
    `Create a new sandbox within the approved budget, when list_compute shows none with room or the user asked for a new one. Sandboxes have no Docker: do work that needs it on the user's machine, and say so. The one exception is code the user doesn't trust: it never runs there, so leave the part that needs Docker undone and say so. This can incur charges. Pass the values that list_compute gives for \`new\`. Then use bind_compute to work in it; creating alone moves nothing. Reuse the request ID on retry. If it is refused and the answer names no other way: if the user, their instructions or the project's setting wants this work in a sandbox, stop, run nothing for it where you are and tell them why: ${NOT_A_SANDBOX}. Only if you chose the sandbox yourself, go on where you are.`,
    ComputeCreateInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.create(a, i),
    false,
    ComputeCreateInput.mapFields(Struct.omit(["threadId", "docker"])),
  ),
  tool(
    "lease_compute",
    "Reserve a running sandbox exclusively within a cost ceiling in USD micros.",
    ComputeLeaseInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.lease(a, i),
  ),
  tool(
    "release_compute",
    "Release this thread's unused reservation. The one that came with a sandbox returns no money and is not given again. A sandbox costs money until it is stopped.",
    ComputeReleaseInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.release(a, i),
  ),
  tool(
    "stop_compute",
    "Stop a sandbox this thread made and has left, after all jobs there have exited. One billed by the hour then costs only the time it ran. It is not for the sandbox you work in: T3 stops that by itself after the work.",
    ComputeStopInput.mapFields(Struct.omit(["threadId", "withoutSaving"])),
    (s, a, i) =>
      s.stop(a, i).pipe(
        Effect.map(({ unsaved }) =>
          unsaved
            ? {
                unsaved,
                note: "The sandbox is stopped, but T3 could not save everything that this job left in these folders, and the rest is gone. Tell the user.",
              }
            : undefined,
        ),
      ),
  ),
  tool(
    "compute_job",
    `See how a job is doing or how it ended, which \`result\` says first, and the last part of what it printed. \`truncated\` means that there was more: ask again with a larger \`outputChars\`. For more than ${MAX_OUTPUT_CHARS} characters, have the command write to a file, and read or search that.`,
    Schema.Struct({
      jobId: ComputeJobInput.fields.jobId,
      outputChars: Schema.optionalKey(
        PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_OUTPUT_CHARS)).annotate({
          description: `How many characters to return from the end of stdout and of stderr. ${OUTPUT_CHARS} if left out.`,
        }),
      ),
    }),
    (s, a, { outputChars: chars = OUTPUT_CHARS, ...i }) =>
      s.jobOutput(a, { ...i, chars }).pipe(Effect.map((found) => shownJob(found, chars))),
    true,
  ),
  tool(
    "compute_cancel",
    "Request cancellation and check for confirmed exit.",
    ComputeJobInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.cancel(a, i),
  ),
  tool(
    "snapshot_compute",
    "Capture approved changes and deletions for recovery or offload.",
    ComputeCaptureInput.mapFields(Struct.omit(["threadId", "exceptions"])),
    (s, a, i) => s.capture(a, i),
  ),
  tool(
    "push_compute_commits",
    "Bring this sandbox's commits to the thread's branch in the user's repository and push it, never forced. This is the only way work leaves the sandbox: `git push` has no login there. Commit first, since uncommitted files stay behind. Only screenshots for the pull request stay uncommitted: pull_request_create takes them as `images`. `name` is two to five words for the branch, which becomes t3/<name>. The first one stays. For work in layers, one pull request on top of another, push the first layer before you commit the next, then pass `branch` with two to five words for the next layer's own branch. Calls without `branch` go to the newest layer. To change an earlier one, check it out, commit there, push with its exact name, t3/…, as `branch`, then merge it into the layers above: T3 takes no rewritten commits. If `problems` come back, nothing was changed: do what they say and call again. Afterwards open the pull request with pull_request_create, for each layer with its own branch as `head` and the branch below it as `base`.",
    Schema.Struct({
      bindingRevision: ComputeBringCommitsInput.fields.bindingRevision,
      name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
      branch: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    }),
    (s, a, { branch: layer, ...i }) =>
      s
        .bringCommits(a, { ...i, ...(layer === undefined ? {} : { layer }), push: true })
        .pipe(Effect.map(broughtOut)),
  ),
  tool(
    "bring_child_work",
    "Get the commits of a child thread that works in a sandbox. They become a branch of your repository, t3-child/<name>, and you merge it with Git. It works while the child runs and after its sandbox ended. For a finished child, task_status has already done it. `uncommitted` in the result counts the child's changed files that are not on the branch. To get those too, as one more commit, call again with `uncommitted: true`.",
    Schema.Struct({
      childThreadId: ThreadId,
      uncommitted: Schema.optionalKey(Schema.Boolean),
    }),
    (s, a, i) =>
      s.bringChildWork(a, i).pipe(
        Effect.map((work) => {
          if (!work) return { problem: "That child has no sandbox of its own to bring work from." };
          return work.branch || work.problem ? work : { ...work, commits: "none" };
        }),
      ),
  ),
  tool(
    "read_compute_snapshot",
    "Read paths and digests of a verified workspace snapshot.",
    ComputeSnapshotInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.snapshot(a, i),
    true,
  ),
  tool(
    "offload_compute",
    `Run a job on a separate writable copy of a verified snapshot, in another sandbox. Its output comes back by itself, at most the last ${MAX_OUTPUT_CHARS} characters of each stream. Files it changed stay there until you call bring_offload_work, also after a later job: T3 saves those of the last ${OFFLOADS_KEPT}. This thread can have one such job at a time in each sandbox. The next one there is refused while anything of this thread still runs there. Once that has ended, call again with the same clientRequestId and the same input.`,
    ComputeOffloadInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.offload(a, i).pipe(Effect.map(started)),
  ),
  tool(
    "bring_offload_work",
    "Get the files that a job of offload_compute changed, once it has exited, also when a later job went to the same sandbox. They become a branch of your repository, t3-offload/<name>, on top of the commit the job started from, and you merge it with Git. Files that Git ignores, such as build output, and those that can hold logins stay there. Do it before that sandbox ends, since its files end with it. If the answer has a `problem`, fix it in the job's folder, using compute_exec with the job's `target`, and call again. T3 keeps what it brought: if the branch is gone, or this thread got a new sandbox, call again with the same jobId instead of running the job again.",
    ComputeJobInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) =>
      s
        .bringOffloadWork(a, i)
        .pipe(Effect.map((work) => (Object.keys(work).length ? work : { changes: "none" }))),
  ),
  tool(
    "list_compute_runs",
    `List what ran in sandboxes in this thread and in the threads that do a task for it, newest first, ${RUNS_AT_A_TIME} at a time: when, how it ended, with which harness, and what it cost. For another thread, pass its \`threadId\`: only a top-level thread with full access may. Runs on the user's machine are not in it. For older ones, pass the last \`startedAtMs\` as \`beforeMs\`. Use read_compute_run for one of them.`,
    Schema.Struct({
      threadId: Schema.optionalKey(ThreadId),
      beforeMs: Schema.optionalKey(NonNegativeInt),
    }),
    (s, a, i) => s.runs(a, i).pipe(Effect.map((runs) => ({ runs: runs.map(listedRun) }))),
    true,
  ),
  tool(
    "read_compute_run",
    "Read how one run in a sandbox was set up and ended: its `message` and model, the files, skills, instructions and permissions it started with, its jobs, outcome and cost. A run that was started again has several `attempts`, newest first. `removed` means that T3 Code no longer has it; for files, t3_thread_launch with `fromRun` then names the commit they were changes on, if the project still has it. `log` and `instructions` give a size. Name them in `open` to get their paths, and search a log there instead of reading all of it: it has one JSON message a line, and may hold keys a command printed, so don't repeat those. It opens those of the newest attempt unless you pass another `attemptId`. For a run of another thread, pass that `threadId` too. To try a run again, give it to t3_thread_launch as `fromRun`.",
    Schema.Struct({
      runId: ComputeRunInput.fields.runId,
      threadId: Schema.optionalKey(ThreadId),
      open: Schema.optionalKey(Schema.Array(Schema.Literals(["log", "instructions"]))),
      attemptId: Schema.optionalKey(RunAttemptId),
    }),
    Effect.fnUntraced(function* (s, a, { open = [], ...input }) {
      const { attempts, ...run } = yield* s.run(a, input);
      const attemptId = input.attemptId ?? attempts[0]?.attemptId;
      const files = attemptId ? [...new Set(open)].map((file) => ({ attemptId, file })) : [];
      const opened = yield* Effect.forEach(files, ({ attemptId, file }) =>
        s.openRunFile(a, { ...input, attemptId, file }).pipe(
          Effect.map((found) => ({
            file,
            ...("problem" in found ? { problem: NOT_OPENED[found.problem] } : found),
          })),
          Effect.catch((error) =>
            (error.code === "unavailable" || error.code === "outcome_unknown"
              ? s.binding(a, { threadId: a.threadId }).pipe(
                  Effect.map(({ connection }) => connection === "stopped"),
                  Effect.orElseSucceed(() => false),
                )
              : Effect.succeed(false)
            ).pipe(Effect.map((stopped) => ({ file, problem: notOpened(error, stopped) }))),
          ),
        ),
      );
      const request = yield* s
        .runRequest(a, input)
        .pipe(Effect.catchIf(isNotFound, () => Effect.succeed(null)));
      return {
        ...run,
        ...(request && {
          message: request.text,
          ...(request.attachments && { attachments: request.attachments }),
          modelSelection: request.modelSelection,
        }),
        ...(opened.length && { opened }),
        attempts,
      };
    }),
  ),
  tool(
    "switch_to_machine",
    "Take this whole thread out of its sandbox to one of the user's machines: the one T3 runs on, or a linked one by name from get_compute_binding. No approval is needed. From the next turn on you work there as the user, with your normal tools and the user's logins, in a worktree of this thread's own where the user starts new threads of the project in one, and otherwise in the project's folder. Your first message there says which. The project's folder can hold the user's own changes, so before you change files there, call t3_worktree_handoff as that message says. Do it when the work needs what only that machine has, such as Docker, a login, `gh`, `orch`, a service or the user's own files, or when the user asks for that machine. If the task needs the machine throughout, as when the user's rules have you build and test with a tool only it has, switch before you start any of it. Never do it to get around a refusal or a failure in the sandbox, or for what the sandbox can do. Commit first: commits come along as a branch of the project. Uncommitted work is saved and is there again once you call switch_to_sandbox. Where T3 may not make a sandbox without asking there is no way back by itself, and uncommitted work holds the switch. Commands in the sandbox end. It is refused while a thread you started works in the same files: wait for that one or cancel it first. Call it last and end your turn. `reason` says in one sentence what for, and `continuationPrompt` is your next message there.",
    Schema.Struct({
      machine: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
      clientRequestId: ComputeSwitchInput.fields.clientRequestId,
      reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
      continuationPrompt: TrimmedNonEmptyString,
    }),
    (s, a, input, thread) => lastCounts(s, a, thread, toMachine(s, a, input, thread)),
  ),
  tool(
    "switch_to_sandbox",
    `Move this whole thread from the user's machine into a T3 sandbox, in this one call. A sandbox has no Docker, so don't call this for work that needs Docker or Docker Compose, also when a sandbox was asked for: do that work on this machine, without asking, and say so in your reply. The one exception is code the user doesn't trust: it never runs on this machine, so leave the part that needs Docker undone and say so. ${sharingText.move} Moving is no trouble for one thing: switch_to_machine brings you back once it is done. Code there reaches a copy of the project, never the user's machine, other files or logins. A container, bwrap or folder you set up yourself is not a T3 sandbox. You may also choose it yourself when much work is left that needs nothing on this machine. Don't when little is left, or when the work needs what only this machine has, such as a login, \`gh\`, \`orch\`, Docker, a service or the user's own files. The sandbox starts from the commit this thread's folder is on. \`baseRef\` names another branch or commit for a thread that never had a sandbox: one of a remote, such as \`origin/main\`, is fetched first. Leave it out unless the work belongs on another base than this folder's. Uncommitted changes in this thread's worktree come along. In the project's folder they can be the user's own, so they stay there untouched. What you still have running here ends with the move. The result names the commit, how far it is behind and ahead of the branch it follows, and what stays. A thread that worked in a sandbox before gets the files that one had, uncommitted ones included, and the commits made on this machine since as a branch to merge: commit what you did here first. It is refused, and nothing is started, while a thread you started works in the same files here, while a subagent of yours still runs, or when no sandbox can start. Inside a sandbox, call it only when a tool's answer says that yours has ended and to call this: you go on in another one with what was saved. While yours still runs, it does nothing. Call it last and end your turn. \`continuationPrompt\` is your next message there.`,
    Schema.Struct({
      continuationPrompt: TrimmedNonEmptyString,
      baseRef: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
      ownSandbox: Schema.optionalKey(Schema.Boolean.annotate({ description: sharingText.own })),
    }),
    (s, a, input, thread) => lastCounts(s, a, thread, toSandbox(s, a, input, thread)),
  ),
  tool(
    "request_machine_access",
    "Ask the user for a machine outside the sandbox: the one T3 runs on, or a linked one by name. Use it when the work needs something only that machine has, such as Docker, a login, `gh`, `orch` or the user's own files. If you have switch_to_machine, use that for such work, and ask here only with `deploy`. Say what for in one sentence: the user reads it on a card. `run` gives a shell as the user, `read` only the files in `folders`. Without `folders`, a shell on T3's machine starts in this project's folder. To put files on it with compute_deploy, most threads with full access need no request. Pass `deploy` when compute_deploy told you to ask, or when a command has to run there after each copy. It then names that one command, such as `docker compose up -d --build`, and `folders` the one folder to fill, with access `run`. It gives nothing else on that machine. The user reads the command, so keep it short. A program it leaves running goes on after the command, also with the next deploy, so let the command end the last one first, and send its output to a file outside that folder. Docker, systemd or launchd also keep an app running when T3 or the machine restarts. Ask for one hour or less unless the work is known to take longer. Returns at once, and the answer comes as a message.",
    ComputeAskMachineInput.mapFields(Struct.omit(["threadId"])),
    (_, __, i, { ask }) => ask(i),
  ),
  tool(
    "compute_deploy",
    "Put what you built in this sandbox on a machine of the user's: a folder's contents, or one file. Use it only for a machine that the user or your task named, by its name from get_compute_binding. `path` is in the sandbox, `folder` on the machine, by its full path or from its home folder, such as ~/apps/notes. The result has the full path. The folder then holds exactly these files. Deploying again replaces all of it, so anything the program writes must live somewhere else. A folder with other files in it is refused. If something in it was changed since the last time, or another project put it there, the old one stays beside it at `kept`: tell the user. Everything in `path` goes along, `.env`, keys and `.git` too. Build for that machine's system and leave out what it does not need. It starts nothing there, unless the user allowed a command for this folder: that then runs in it, and `job` and `output` say how it went. Supply the current bindingRevision, and a new clientRequestId for each new version you put there.",
    ComputeDeployInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) =>
      s.deploy(a, i).pipe(
        Effect.map(({ notStarted: why, job, ...done }) => ({
          ...(job ? startedJob({ ...done, job }) : done),
          ...(why && { notStarted: notStarted(why) }),
        })),
      ),
  ),
  ...dispatchTools,
];

/**
 * What a thread needs to get into a sandbox, and to see what ran in those of its tasks. The rest only
 * helps once it has one.
 */
const entry = new Set([
  "get_compute_binding",
  "list_compute",
  "create_compute",
  "bind_compute",
  "switch_to_sandbox",
  "stop_compute",
  "list_compute_runs",
  "read_compute_run",
]);
/** Whether a tool can leave a message for the thread's next turn. */
export const leavesNext = (name: string) =>
  name === "switch_to_sandbox" || name === "switch_to_machine" || name === "bind_compute";
/** They only read, so they need no sandbox and no right to make one. */
export const isRunTool = (name: string) =>
  name === "list_compute_runs" || name === "read_compute_run";
const switched = new Set(["switch_to_sandbox", "list_compute_runs", "read_compute_run"]);
/** Of the compute tools a thread may call, those that are of use to it where it is. */
export function isListedTool(access: McpComputeAccess, name: string) {
  if (access === "switched") return switched.has(name);
  if (name === "switch_to_sandbox") return access !== "bound";
  if (name === "switch_to_machine") return access === "bound_root";
  return access !== "offered" || entry.has(name);
}
const byName = new Map(computeTools.map((t) => [t.name, t]));
export const isComputeTool = (name: string) => byName.has(name);
const delegation = new Set(["delegate_task", "task_status", "task_cancel", "t3_submit_output"]);
export const isDelegationTool = (name: string) => delegation.has(name);
/** They reach the forge with this server's login, so a sandbox gets them for its own branches only. */
const ownBranch = new Set([
  "pull_request_create",
  "pull_request_read",
  "pull_request_update",
  "pull_request_respond",
  "ci_logs",
]);
export const isOwnBranchTool = (name: string) => ownBranch.has(name);
/** Their handlers keep a thread in a sandbox to its own record, and at full access its parents'. */
const ownRecord = new Set(["t3_record_read", "t3_record_history", "t3_record_note"]);
export const isOwnRecordTool = (name: string) => ownRecord.has(name);
/** In a sandbox they show the pages it serves, and no other `preview_` tool is offered. */
const ownPage = new Set(["preview_open", "preview_snapshot"]);
const ownThread = new Set([
  "t3_thread_launch",
  "create_threads",
  "t3_thread_send",
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_wait",
  "t3_thread_budget",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
  // Its handler lets a thread in a sandbox settle itself, and do nothing else.
  "t3_thread_organize",
  "t3_mail_send",
  "t3_mail",
  "t3_mail_screen",
  "t3_composer_panel",
  "t3_quick_actions",
]);
/** The tools a bound thread's harness may see. `own`: one of the user's own, with full access. */
export const isBoundTool = (name: string, own: boolean) =>
  isComputeTool(name) ||
  isDelegationTool(name) ||
  isOwnBranchTool(name) ||
  // It only reads, and `delegate_task` takes its providers and models from there.
  name === "orchestrator_capabilities" ||
  name === "t3_gateway_budget" ||
  ownPage.has(name) ||
  isOwnRecordTool(name) ||
  (own && ownThread.has(name));
