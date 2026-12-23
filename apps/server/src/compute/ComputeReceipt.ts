import {
  ComputeAdapterId,
  ComputeBindingStatus,
  ComputeClientRequestId,
  ComputeDigest,
  ComputeFailure,
  ComputeGrantId,
  ComputeHoldId,
  ComputeJobId,
  ComputeOperationId,
  ComputePath,
  ComputeResourceRequest,
  ComputeSandboxTarget,
  ComputeTargetRef,
  NonNegativeInt,
  PortSchema,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { ComputeService } from "./ComputeService.ts";

export const ComputeReceiptKey = Schema.Struct({
  namespace: ComputeDigest,
  threadId: Schema.NullOr(ThreadId),
  verb: Schema.Literals([
    "place",
    "bind",
    "unbind",
    "grant",
    "revoke",
    "setBudget",
    "configureAdapter",
    "saveProvider",
    "removeProvider",
    "orderProviders",
    "allowLink",
    "create",
    "lease",
    "release",
    "stop",
    "dispatch",
    "capture",
    "offload",
    "replace",
  ] as const satisfies ReadonlyArray<keyof ComputeService["Service"]>),
  clientRequestId: ComputeClientRequestId,
});
export type ComputeReceiptKey = typeof ComputeReceiptKey.Type;

export const ComputeQuote = Schema.Struct({
  source: Schema.Literals(["included", "budget"]),
  policyRevision: PositiveInt,
  resources: ComputeResourceRequest,
  ttlSeconds: PositiveInt,
  hourlyMicros: NonNegativeInt,
  reservedMicros: NonNegativeInt,
  /** The part of `reservedMicros` that its start cost beyond the plan, and when it was reserved. */
  start: Schema.optionalKey(Schema.Struct({ micros: PositiveInt, atMs: NonNegativeInt })),
  validUntilMs: PositiveInt,
});
export type ComputeQuote = typeof ComputeQuote.Type;

// Store identities for replay, never shell input, output, provider credentials or upload URLs.
export const ComputeReceipt = Schema.Struct({
  ...ComputeReceiptKey.fields,
  operationId: ComputeOperationId,
  requestDigest: ComputeDigest,
  state: Schema.Literals(["reserved", "dispatched", "succeeded", "failed", "unknown"]),
  createdAtMs: NonNegativeInt,
  updatedAtMs: NonNegativeInt,
  quote: Schema.optionalKey(ComputeQuote),
  /** The money of its quote is still reserved, until what it was used for has verifiably ended. */
  unsettled: Schema.optionalKey(Schema.Literal(true)),
  peerSession: Schema.optionalKey(ComputeDigest),
  /** The linked machine that a sandbox of this one's own providers is made for. */
  link: Schema.optionalKey(TrimmedNonEmptyString),
  createdTarget: Schema.optionalKey(ComputeSandboxTarget),
  /** Of a create that came over a link. */
  lentTo: Schema.optionalKey(
    Schema.Struct({
      machine: Schema.String,
      adapterId: ComputeAdapterId,
      validUntilMs: NonNegativeInt,
    }),
  ),
  adapterId: Schema.optionalKey(ComputeAdapterId),
  product: Schema.optionalKey(TrimmedNonEmptyString),
  docker: Schema.optionalKey(Schema.Literal(true)),
  /** Asked for by the thread itself, so it gets Docker again when it goes on after this one. */
  dockerAsked: Schema.optionalKey(Schema.Literal(true)),
  target: Schema.optionalKey(ComputeTargetRef),
  holdId: Schema.optionalKey(ComputeHoldId),
  jobId: Schema.optionalKey(ComputeJobId),
  servicePort: Schema.optionalKey(PortSchema),
  /** A command its agent waits for, unlike one it left in the background. */
  foreground: Schema.optionalKey(Schema.Boolean),
  /** A person's own command, for which their thread need not be in a sandbox. */
  byUser: Schema.optionalKey(Schema.Boolean),
  /** Stopped with the turn that waited for it, so its agent still has to hear of that. */
  endedWithTurn: Schema.optionalKey(Schema.Boolean),
  changedPaths: Schema.optionalKey(Schema.Array(ComputePath).check(Schema.isMaxLength(4096))),
  grantId: Schema.optionalKey(ComputeGrantId),
  binding: Schema.optionalKey(ComputeBindingStatus),
  /** An agent's own first move. If it fails, its thread is back on this server. */
  ownMove: Schema.optionalKey(Schema.Boolean),
  /** Its thread went on without this create's answer. */
  givenUp: Schema.optionalKey(Schema.Boolean),
  snapshotDigest: Schema.optionalKey(ComputeDigest),
  failure: Schema.optionalKey(ComputeFailure),
});
export type ComputeReceipt = typeof ComputeReceipt.Type;

export const ComputeSettlement = Schema.Struct({
  threadId: ThreadId,
  sequence: PositiveInt,
  settledAtMs: Schema.NullOr(NonNegativeInt),
});
export type ComputeSettlement = typeof ComputeSettlement.Type;
