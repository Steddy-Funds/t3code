import type { ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import {
  childrenInstanceIdOf,
  type NamedInstanceInput,
  namedInstanceProblem,
} from "@t3tools/shared/namedProviderInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ChildrenInstanceUnavailableError extends Schema.TaggedError<ChildrenInstanceUnavailableError>()(
  "ChildrenInstanceUnavailableError",
  { instanceId: Schema.String, childrenInstanceId: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Provider instance ${this.instanceId} runs what agents start on ${this.childrenInstanceId}, but ${this.reason}. Nothing was started. The user can change this in Settings > Providers.`;
  }
}

export const resolveChildrenInstance = Effect.fn("childrenInstance.resolve")(function* (
  input: NamedInstanceInput,
): Effect.fn.Return<ProviderInstanceId, ChildrenInstanceUnavailableError> {
  const { settings, instanceId } = input;
  const childrenInstanceId = childrenInstanceIdOf(settings, instanceId);
  if (childrenInstanceId === instanceId) return instanceId;
  const reason = namedInstanceProblem(input, childrenInstanceId);
  if (reason === undefined) return childrenInstanceId;
  return yield* new ChildrenInstanceUnavailableError({ instanceId, childrenInstanceId, reason });
});

export const childrenModelSelection = (
  input: Omit<Parameters<typeof resolveChildrenInstance>[0], "instanceId" | "inheritedModel"> & {
    readonly selection: ModelSelection;
  },
) =>
  resolveChildrenInstance({
    ...input,
    instanceId: input.selection.instanceId,
    inheritedModel: input.selection.model,
  }).pipe(
    Effect.map((instanceId): ModelSelection =>
      instanceId === input.selection.instanceId
        ? input.selection
        : { ...input.selection, instanceId },
    ),
  );
