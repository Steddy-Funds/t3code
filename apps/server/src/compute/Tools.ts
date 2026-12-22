import {
  ComputeAskMachineInput,
  ComputeBindInput,
  ComputeBringCommitsInput,
  ComputeCaptureInput,
  ComputeCreateInput,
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
  ComputeThreadInput,
  ComputeInlineOperation,
  type ComputeOperation,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  type ComputeCommandOutput,
  type ComputeCommits,
  type ComputeDispatchResult,
  type ComputeFailure,
  type ComputeJob,
  type ComputeJobResult,
  type ComputeRunRecord,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import { failure, MAX_OUTPUT_CHARS, OUTPUT_CHARS, outOfMemoryText } from "./Core.ts";
import { NOT_A_SANDBOX } from "./Refusals.ts";
import { RUNS_AT_A_TIME } from "./Runs.ts";
import { problemText } from "./workspace/Commits.ts";

type Caller = Extract<ComputeActor, { kind: "thread" }>;
type Service = ComputeService["Service"];
/** What a tool can do to its own thread. */
interface Thread {
  /** Queues the thread's next message. Says whether it could. */
  readonly next: (requestId: string, text: string) => Effect.Effect<boolean>;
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
) {
  const decode = Schema.decodeUnknownEffect(parameters, { onExcessProperty: "error" });
  const document = Schema.toJsonSchemaDocument(parameters, { onExcessProperty: "error" });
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
    return yield* run(service, actor, { ...args, threadId: actor.threadId }, thread);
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
function started(result: ComputeDispatchResult) {
  if (result.kind !== "job") return result;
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
        Effect.map(started),
      ),
    readOnlyKinds.has(kind.literal),
  );
});

export const computeTools = [
  tool(
    "get_compute_binding",
    "Read this thread's binding, revision, roots and current permissions, and the machines it may use now or ask for. Revision zero means never bound.",
    ComputeThreadInput.mapFields(Struct.omit(["threadId"])),
    (service, actor, input) =>
      Effect.all({
        status: service.binding(actor, input),
        authorized: service.authorized(actor, input),
        machines: service.machines(actor, input),
      }),
    true,
  ),
  tool(
    "list_compute",
    "List the running sandboxes this thread may use, in the order T3 Code would choose them, with what is free in each right now, and what a `new` one would cost. Use one with room before you create another, unless the user asked for a new one. A `shared` one runs for another thread. bind_compute with a revision source gives this thread a folder of its own there, with its own project's files. It needs no reservation, so what is free can change. Threads in one sandbox can read and change each other's files. From a sandbox of its own, a thread can send a single job to another with offload_compute. Never starts a sandbox.",
    ComputeListInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.advise(a, i),
    true,
  ),
  tool(
    "place_compute",
    "Reserve room in a running sandbox from list_compute, for a bind or an offload soon after. One marked `shared` needs no reservation. A retry must use the same clientRequestId. Without room it fails and starts nothing.",
    ComputePlaceInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.place(a, i),
  ),
  tool(
    "bind_compute",
    `Move this thread into an authorized sandbox from its next turn. A revision source copies a commit: HEAD is the project's current one, and uncommitted changes stay behind. Call last and stop work after success: this turn still runs on the host. \`continuationPrompt\` resumes work in the sandbox; without it, or if \`continues\` is false, the thread waits for the user. A sandbox you just created may need a minute before it answers. If the move is refused, the thread stays on the host: stop and tell the user why, since ${NOT_A_SANDBOX}.`,
    Schema.Struct({
      ...Struct.omit(ComputeBindInput.fields, ["threadId"]),
      continuationPrompt: Schema.optionalKey(TrimmedNonEmptyString),
    }),
    Effect.fnUntraced(function* (s, a, { continuationPrompt, ...input }, { next }) {
      const status = yield* s.bind(a, input);
      if (continuationPrompt === undefined) return status;
      return { ...status, continues: yield* next(input.clientRequestId, continuationPrompt) };
    }),
  ),
  tool(
    "create_compute",
    `Create a new sandbox within the approved budget, when list_compute shows none with room or the user asked for a new one. This can incur charges. Pass the values that list_compute gives for \`new\`. Then use bind_compute to work in its /home/t3-job/project; creating alone moves nothing. Reuse the request ID on retry. If it is refused, stop and tell the user why: ${NOT_A_SANDBOX}.`,
    ComputeCreateInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.create(a, i),
  ),
  tool(
    "lease_compute",
    "Reserve a running sandbox exclusively within a cost ceiling in USD micros.",
    ComputeLeaseInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.lease(a, i),
  ),
  tool(
    "release_compute",
    "Release this thread's unused reservation. The one that came with a sandbox is not refunded and not given again.",
    ComputeReleaseInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.release(a, i),
  ),
  tool(
    "stop_compute",
    "Stop an owned sandbox after all jobs have exited.",
    ComputeStopInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.stop(a, i),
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
    "Bring this sandbox's commits to the thread's branch in the user's repository and push it, never forced. This is the only way work leaves the sandbox: `git push` has no login there. Commit first, since uncommitted files stay behind. `name` is two to five words for the branch, which becomes t3/<name>. The first one stays. If `problems` come back, nothing was changed: do what they say and call again. Afterwards open the pull request with pull_request_create.",
    Schema.Struct({
      bindingRevision: ComputeBringCommitsInput.fields.bindingRevision,
      name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
    }),
    (s, a, i) => s.bringCommits(a, { ...i, push: true }).pipe(Effect.map(broughtOut)),
  ),
  tool(
    "bring_child_work",
    "Get the commits of a child thread that has its own sandbox. They become a branch of your repository, t3-child/<name>, and you merge it with Git. It works while the child runs and after its sandbox ended. For a finished child, task_status has already done it. `uncommitted` in the result counts the child's changed files that are not on the branch. To get those too, as one more commit, call again with `uncommitted: true`.",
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
    `Run a job on a separate writable copy of a verified snapshot. Only its output comes back, at most the last ${MAX_OUTPUT_CHARS} characters of each stream, so have it print any diff or file you need, and nothing long after it.`,
    ComputeOffloadInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.offload(a, i).pipe(Effect.map(started)),
  ),
  tool(
    "list_compute_runs",
    `List what ran in sandboxes in this thread and in the threads that do a task for it, newest first, ${RUNS_AT_A_TIME} at a time: when, how it ended, with which harness, and what it cost. Runs on the user's machine are not in it. For older ones, pass the last \`startedAtMs\` as \`beforeMs\`. Use read_compute_run for one of them.`,
    Schema.Struct({ beforeMs: Schema.optionalKey(NonNegativeInt) }),
    (s, a, i) => s.runs(a, i).pipe(Effect.map((runs) => ({ runs: runs.map(listedRun) }))),
    true,
  ),
  tool(
    "read_compute_run",
    "Read how one run in a sandbox was set up and ended: the files, skills, instructions and permissions it started with, its jobs, outcome and cost. A run that was started again has several `attempts`, newest first. `removed` means that T3 Code no longer has it. `log` and `instructions` give only a size, since the user downloads them in the thread. For a run of another thread in that list, pass its `threadId` as `childThreadId`.",
    Schema.Struct({
      runId: ComputeRunInput.fields.runId,
      childThreadId: Schema.optionalKey(ThreadId),
    }),
    (s, a, { runId, threadId, childThreadId }) =>
      s.run(a, { runId, threadId: childThreadId ?? threadId }),
    true,
  ),
  tool(
    "request_machine_access",
    "Ask the user for a machine outside the sandbox: the one T3 runs on, or a linked one by name. Use it when the work needs something only that machine has, such as a login, `gh`, `orch`, Docker or the user's own files. Say what for in one sentence: the user reads it on a card. `run` gives a shell as the user, `read` only the files in `folders`. Without `folders`, a shell on T3's machine starts in this project's folder. Ask for one hour or less unless the work is known to take longer. Returns at once, and the answer comes as a message.",
    ComputeAskMachineInput.mapFields(Struct.omit(["threadId"])),
    (_, __, i, { ask }) => ask(i),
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
  "stop_compute",
  "list_compute_runs",
  "read_compute_run",
]);
export const isEntryTool = (name: string) => entry.has(name);
const byName = new Map(computeTools.map((t) => [t.name, t]));
export const isComputeTool = (name: string) => byName.has(name);
const delegation = new Set(["delegate_task", "task_status", "task_cancel", "t3_submit_output"]);
export const isDelegationTool = (name: string) => delegation.has(name);
/** They reach the forge with this server's login, so a sandbox gets them for its own branch only. */
const ownBranch = new Set([
  "pull_request_create",
  "pull_request_read",
  "pull_request_update",
  "pull_request_respond",
  "ci_logs",
]);
export const isOwnBranchTool = (name: string) => ownBranch.has(name);
const ownThread = new Set([
  "orchestrator_capabilities",
  "t3_thread_launch",
  "create_threads",
  "t3_thread_send",
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_wait",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
]);
/** The tools a bound thread's harness may see. `own`: one of the user's own, with full access. */
export const isBoundTool = (name: string, own: boolean) =>
  isComputeTool(name) ||
  isDelegationTool(name) ||
  isOwnBranchTool(name) ||
  (own && ownThread.has(name));
