import {
  ComputeBindInput,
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
  ComputeReplaceInput,
  ComputeRunInput,
  ComputeSnapshotInput,
  ComputeStopInput,
  ComputeTerminalInput,
  ComputeThreadInput,
  ComputeOperation,
  type ComputeFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import { failure } from "./Core.ts";

type Caller = Extract<ComputeActor, { kind: "thread" }>;
type Service = ComputeService["Service"];
type Run<A> = (
  service: Service,
  actor: Caller,
  input: A & { threadId: ThreadId },
) => Effect.Effect<unknown, ComputeFailure>;

function tool<A>(name: string, description: string, parameters: Schema.Decoder<A>, run: Run<A>) {
  const decode = Schema.decodeUnknownEffect(parameters, { onExcessProperty: "error" });
  const document = Schema.toJsonSchemaDocument(parameters, { onExcessProperty: "error" });
  const inputSchema = { ...document.schema, $defs: document.definitions, type: "object" as const };
  const invoke = Effect.fn("ComputeTools.invoke")(function* (
    service: Service,
    actor: Caller,
    payload: unknown,
  ) {
    const args = yield* decode(payload).pipe(
      Effect.mapError(() => failure("invalid_request", "protocol")),
    );
    return yield* run(service, actor, { ...args, threadId: actor.threadId });
  });
  return { name, description, inputSchema, invoke };
}

const dispatchHelp: Record<ComputeOperation["kind"], string> = {
  read: "Read a file in the workspace. Select base64 for a binary file.",
  list: "List one workspace directory.",
  search: "Find literal text under a workspace directory. Omit regex. Use a glob to filter paths.",
  write:
    "Write a workspace file. Use expectedDigest to reject a concurrent edit or null for a new file.",
  patch: "Apply a unified diff under cwd. Use a/ and b/ paths.",
  exec: "Run a shell command. Set detached for a background job.",
  git: "Run Git with the given argument vector.",
  test: "Run a test command in the workspace.",
  service: "Start a service and reserve its loopback port for previews.",
  terminal: "Open a terminal. Use compute_terminal_action with the resulting job ID.",
  preview: "Select a service job and its reserved port for a preview.",
  skill: "Read a file from an installed skill by name and relative path.",
};

const decodeDispatch = Schema.decodeUnknownEffect(ComputeDispatchInput);
const dispatchFields = Struct.omit(ComputeDispatchInput.fields, ["operation", "threadId"]);
const ops = [
  ...ComputeFileOperation.members,
  ...ComputeProcessOperation.members,
  ComputeOperation.members[0].members[1],
  ComputeOperation.members[2],
];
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
    "Read this thread's binding, revision, roots and current permissions. Revision zero means never bound.",
    ComputeThreadInput.mapFields(Struct.omit(["threadId"])),
    (service, actor, input) =>
      Effect.all({
        status: service.binding(actor, input),
        authorized: service.authorized(actor, input),
      }),
  ),
  tool(
    "list_compute",
    "List eligible running sandboxes, recent usage, reservations and costs. Never starts a worker.",
    ComputeListInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.list(a, i),
  ),
  tool(
    "place_compute",
    "Reserve existing capacity. A retry must use the same clientRequestId. No capacity means no start.",
    ComputePlaceInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.place(a, i),
  ),
  tool(
    "bind_compute",
    "Bind this thread to an authorized sandbox for its next turn. Stop work after success.",
    ComputeBindInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.bind(a, i),
  ),
  tool(
    "create_compute",
    "Explicitly create a new sandbox under an approved budget. This can incur charges. Reuse the request ID on retry.",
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
    "Release this thread's unused reservation.",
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
    "compute_terminal_action",
    "Send input, resize, attach or close the original terminal job.",
    ComputeTerminalInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.terminal(a, i),
  ),
  tool(
    "snapshot_compute",
    "Capture approved changes and deletions for recovery or offload.",
    ComputeCaptureInput.mapFields(Struct.omit(["threadId", "exceptions"])),
    (s, a, i) => s.capture(a, i),
  ),
  tool(
    "read_compute_snapshot",
    "Read paths and digests of a verified workspace snapshot.",
    ComputeSnapshotInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.snapshot(a, i),
  ),
  tool(
    "offload_compute",
    "Run a job on a separate writable copy of a verified snapshot.",
    ComputeOffloadInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.offload(a, i),
  ),
  tool(
    "replace_compute",
    "Replace a worker from a verified snapshot. Ask the user to decide any recovery gap.",
    ComputeReplaceInput.mapFields(Struct.omit(["threadId", "acceptRecoveryGap"])),
    (s, a, i) => s.replace(a, i),
  ),
  tool(
    "read_compute_run",
    "Read the workspace, skills, policy and outcome recorded for this thread's run.",
    ComputeRunInput.mapFields(Struct.omit(["threadId"])),
    (s, a, i) => s.runRecord(a, i),
  ),
  ...dispatchTools,
];

const byName = new Map(computeTools.map((t) => [t.name, t]));
export const isComputeTool = (name: string) => byName.has(name);
const delegation = new Set(["delegate_task", "task_status", "task_cancel"]);
/** The tools a bound thread's harness may see. */
export const isBoundTool = (name: string) => isComputeTool(name) || delegation.has(name);
export const toolDefinitions = computeTools.map(({ name, description, inputSchema }) => ({
  name,
  description,
  inputSchema,
}));
export const invokeComputeTool = (s: Service, actor: Caller, name: string, payload: unknown) =>
  byName.get(name)?.invoke(s, actor, payload) ??
  Effect.fail(failure("unsupported_surface", "native_tools"));
