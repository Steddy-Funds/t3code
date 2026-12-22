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
  RunAttemptId,
  TrimmedNonEmptyString,
  type ComputeCommits,
  type ComputeFailure,
  type ComputeRunRecord,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import { failure } from "./Core.ts";
import { NOT_A_SANDBOX } from "./Refusals.ts";
import { RUNS_AT_A_TIME, type ComputeRunOpened } from "./Runs.ts";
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

function tool<A>(name: string, description: string, parameters: Schema.Decoder<A>, run: Run<A>) {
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
    // Only a tool that reads other threads has a `threadId` to give. The rest refuse one.
    return yield* run(service, actor, { threadId: actor.threadId, ...args }, thread);
  });
  return { name, description, inputSchema, invoke };
}

const dispatchHelp: Record<Exclude<ComputeOperation["kind"], "terminal">, string> = {
  read: "Read a file in the workspace, or one attached to a message. Select base64 for a binary file.",
  list: "List one workspace directory.",
  search: "Find literal text under a workspace directory. Use a glob to filter paths.",
  write:
    "Write a workspace file. Use expectedDigest to reject a concurrent edit or null for a new file.",
  patch: "Apply a unified diff under cwd. Use a/ and b/ paths.",
  exec: "Run a shell command. Set detached for a background job.",
  git: "Run Git with the given argument vector.",
  test: "Run a test command in the workspace.",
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
      ),
  );
});

export const computeTools = [
  tool(
    "get_compute_binding",
    "Read this thread's binding, revision, roots and current permissions, the names of the saved values its commands can get, and the machines it may use now or ask for. Revision zero means never bound.",
    ComputeThreadInput.mapFields(Struct.omit(["threadId"])),
    (service, actor, input) =>
      Effect.all({
        status: service.binding(actor, input),
        authorized: service.authorized(actor, input),
        savedValues: service.savedValues(actor, input),
        machines: service.machines(actor, input),
      }),
  ),
  tool(
    "list_compute",
    "List the running sandboxes this thread may use, in the order T3 Code would choose them, with what is free in each right now, and what a `new` one would cost. Use one with room before you create another, unless the user asked for a new one. A `shared` one runs for another thread. bind_compute with a revision source gives this thread a folder of its own there, with its own project's files. It needs no reservation, so what is free can change. Threads in one sandbox can read and change each other's files. From a sandbox of its own, a thread can send a single job to another with offload_compute. Never starts a sandbox.",
    ComputeListInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.advise(a, i),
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
    `Create a new sandbox within the approved budget, when list_compute shows none with room, the user asked for a new one, or the work needs Docker and none there has it. This can incur charges. Pass the values that list_compute gives for \`new\`. Add \`docker: true\` only for work that needs Docker or Docker Compose: only this thread and its subagents can use such a sandbox, and a thread that already works in a sandbox can't get one this way. Then use bind_compute to work in its /home/t3-job/project; creating alone moves nothing. Reuse the request ID on retry. If it is refused, stop and tell the user why: ${NOT_A_SANDBOX}.`,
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
    "Check a job on its original worker.",
    ComputeJobInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.job(a, i),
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
  ),
  tool(
    "offload_compute",
    "Run a job on a separate writable copy of a verified snapshot. Only its output comes back, so have it print any diff or file you need.",
    ComputeOffloadInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.offload(a, i),
  ),
  tool(
    "list_compute_runs",
    `List what ran in sandboxes in this thread and in the threads that do a task for it, newest first, ${RUNS_AT_A_TIME} at a time: when, how it ended, with which harness, and what it cost. For another thread, pass its \`threadId\`: only a top-level thread with full access may. Runs on the user's machine are not in it. For older ones, pass the last \`startedAtMs\` as \`beforeMs\`. Use read_compute_run for one of them.`,
    Schema.Struct({
      threadId: Schema.optionalKey(ThreadId),
      beforeMs: Schema.optionalKey(NonNegativeInt),
    }),
    (s, a, i) => s.runs(a, i).pipe(Effect.map((runs) => ({ runs: runs.map(listedRun) }))),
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
    "request_machine_access",
    "Ask the user for a machine outside the sandbox: the one T3 runs on, or a linked one by name. Use it when the work needs something only that machine has, such as a login, `gh`, `orch` or the user's own files. Say what for in one sentence: the user reads it on a card. `run` gives a shell as the user, `read` only the files in `folders`. Without `folders`, a shell on T3's machine starts in this project's folder. Ask for one hour or less unless the work is known to take longer. Returns at once, and the answer comes as a message.",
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
/** They only read, so they need no sandbox and no right to make one. */
export const isRunTool = (name: string) =>
  name === "list_compute_runs" || name === "read_compute_run";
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
  // It only reads, and `delegate_task` takes its providers and models from there.
  name === "orchestrator_capabilities" ||
  (own && ownThread.has(name));
