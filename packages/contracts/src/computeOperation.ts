import * as Schema from "effect/Schema";

import {
  NonBlankString,
  NonNegativeInt,
  PortSchema,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ComputeClientRequestId,
  ComputeDigest,
  ComputeExitProof,
  ComputeHoldId,
  ComputeJob,
  ComputeJobId,
  ComputePath,
  ComputeTargetRef,
  type ComputeRawPermission,
  type ComputeSandboxPermission,
} from "./compute.ts";

const InputText = Schema.String.check(Schema.isMaxLength(1024 * 1024));
const Command = NonBlankString.check(Schema.isMaxLength(131072));
const Encoding = Schema.Literals(["utf8", "base64"]);
const PathField = { path: ComputePath };
const RunFields = {
  command: Command,
  cwd: ComputePath,
  timeoutMs: Schema.optionalKey(PositiveInt),
};
const Dimensions = {
  columns: PositiveInt.check(Schema.isLessThanOrEqualTo(4096)),
  rows: PositiveInt.check(Schema.isLessThanOrEqualTo(4096)),
};

export const ComputeFileOperation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("read"),
    ...PathField,
    encoding: Schema.optionalKey(Encoding),
    offset: Schema.optionalKey(NonNegativeInt),
    length: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({ kind: Schema.Literal("list"), ...PathField }),
  Schema.Struct({
    kind: Schema.Literal("search"),
    ...PathField,
    query: Command,
    glob: Schema.optionalKey(ComputePath),
    regex: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("write"),
    ...PathField,
    content: InputText,
    encoding: Encoding,
    expectedDigest: Schema.optionalKey(Schema.NullOr(ComputeDigest)),
  }),
  Schema.Struct({ kind: Schema.Literal("patch"), cwd: ComputePath, patch: InputText }),
]);
export type ComputeFileOperation = typeof ComputeFileOperation.Type;

export const ComputeProcessOperation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("git"),
    cwd: ComputePath,
    args: Schema.Array(Schema.String.check(Schema.isMaxLength(32768))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(1024),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("exec"),
    ...RunFields,
    stdin: Schema.optionalKey(InputText),
    detached: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ kind: Schema.Literal("test"), ...RunFields }),
  Schema.Struct({ kind: Schema.Literal("service"), ...RunFields, port: PortSchema }),
  Schema.Struct({ kind: Schema.Literal("terminal"), cwd: ComputePath, ...Dimensions }),
]);
export type ComputeProcessOperation = typeof ComputeProcessOperation.Type;

export const ComputeInlineOperation = Schema.Union([
  ComputeFileOperation,
  Schema.Struct({ kind: Schema.Literal("skill"), name: TrimmedNonEmptyString, ...PathField }),
]);
export type ComputeInlineOperation = typeof ComputeInlineOperation.Type;

export const ComputeOperation = Schema.Union([
  ComputeInlineOperation,
  ComputeProcessOperation,
  Schema.Struct({ kind: Schema.Literal("preview"), serviceJobId: ComputeJobId, port: PortSchema }),
]);
export type ComputeOperation = typeof ComputeOperation.Type;

export function computeSandboxPermission(operation: ComputeOperation): ComputeSandboxPermission {
  switch (operation.kind) {
    case "list":
    case "search":
    case "read":
      return "read";
    case "patch":
    case "write":
      return "write";
    case "test":
      return "exec";
    case "skill":
      return "skills";
    default:
      return operation.kind;
  }
}

// Git, shell aliases, services and PTYs can all execute arbitrary programs.
export function computeRawPermission(operation: ComputeOperation): ComputeRawPermission | null {
  switch (operation.kind) {
    case "list":
    case "search":
    case "read":
      return "read";
    case "patch":
    case "write":
      return "write";
    case "git":
    case "test":
    case "terminal":
    case "service":
    case "exec":
      return "exec";
    case "preview":
    case "skill":
      return null;
  }
}

export const ComputeDispatchInput = Schema.Struct({
  threadId: ThreadId,
  bindingRevision: NonNegativeInt,
  clientRequestId: ComputeClientRequestId,
  target: Schema.optionalKey(ComputeTargetRef),
  holdId: Schema.optionalKey(ComputeHoldId),
  operation: ComputeOperation,
}).check(
  Schema.makeFilter(({ bindingRevision, target }) => bindingRevision > 0 || target !== undefined, {
    expected: "a binding or an explicit target",
  }),
);
export type ComputeDispatchInput = typeof ComputeDispatchInput.Type;

export const ComputeJobInput = Schema.Struct({ threadId: ThreadId, jobId: ComputeJobId });
export type ComputeJobInput = typeof ComputeJobInput.Type;

// Subsequent frames name the original job only. There is no second target selector.
export const ComputeTerminalAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("input"), data: InputText }),
  Schema.Struct({ kind: Schema.Literal("resize"), ...Dimensions }),
  Schema.Struct({ kind: Schema.Literal("attach"), after: NonNegativeInt }),
  Schema.Struct({ kind: Schema.Literal("close") }),
]);
export type ComputeTerminalAction = typeof ComputeTerminalAction.Type;
export const ComputeTerminalInput = Schema.Struct({
  ...ComputeJobInput.fields,
  action: ComputeTerminalAction,
});
export type ComputeTerminalInput = typeof ComputeTerminalInput.Type;

export const ComputeFileResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("content"),
    content: InputText,
    encoding: Encoding,
    digest: ComputeDigest,
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("entries"),
    entries: Schema.Array(
      Schema.Struct({
        ...PathField,
        type: Schema.Literals(["file", "directory", "symlink"]),
      }),
    ).check(Schema.isMaxLength(4096)),
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("matches"),
    matches: Schema.Array(
      Schema.Struct({
        ...PathField,
        line: PositiveInt,
        text: Schema.String.check(Schema.isMaxLength(4096)),
      }),
    ).check(Schema.isMaxLength(1024)),
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("changed"),
    paths: Schema.Array(ComputePath).check(Schema.isMaxLength(4096)),
  }),
]);
export type ComputeFileResult = typeof ComputeFileResult.Type;

export const ComputeCommandOutput = Schema.Struct({
  stdout: InputText,
  stderr: InputText,
  truncated: Schema.Boolean,
});
export type ComputeCommandOutput = typeof ComputeCommandOutput.Type;

export const ComputeDispatchResult = Schema.Union([
  ComputeFileResult,
  Schema.Struct({
    kind: Schema.Literal("job"),
    job: ComputeJob,
    output: Schema.optionalKey(ComputeCommandOutput),
  }),
  Schema.Struct({
    kind: Schema.Literal("preview"),
    serviceJobId: ComputeJobId,
    port: PortSchema,
    previewId: TrimmedNonEmptyString,
  }),
]);
export type ComputeDispatchResult = typeof ComputeDispatchResult.Type;

export const ComputeJobEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("output"),
    sequence: NonNegativeInt,
    channel: Schema.Literals(["stdout", "stderr", "pty"]),
    data: InputText,
  }),
  Schema.Struct({
    kind: Schema.Literal("exit"),
    sequence: NonNegativeInt,
    exit: ComputeExitProof,
  }),
]);
export type ComputeJobEvent = typeof ComputeJobEvent.Type;
