import type {
  ComputeStartPlace,
  OrchestrationV2AppThread,
  ThreadGatewayKey,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProjectService } from "../project/ProjectService.ts";
import { GatewayKeys } from "./GatewayKeys.ts";

export const markOfStart = Effect.fn("GatewayBudget.markOfStart")(function* (starter: {
  readonly callerId: ThreadId | undefined;
  readonly spendsSpareTokensThere?: boolean | undefined;
}) {
  const { nameForStart } = yield* GatewayKeys;
  const name = yield* nameForStart(
    starter.callerId === undefined
      ? { spendsSpareTokens: starter.spendsSpareTokensThere === true }
      : { threadId: starter.callerId },
  );
  return name === "spare"
    ? ({ gatewayKey: "spare" } satisfies { gatewayKey: ThreadGatewayKey })
    : {};
});

const NO_SPARE_KEY =
  "The machine this thread runs on has no usable key for spare tokens with its provider, so it runs on the provider's own key. Tell the user.";

export const wordOnSpareKey = Effect.fn("GatewayBudget.wordOnSpareKey")(function* (
  thread: Pick<
    OrchestrationV2AppThread,
    "gatewayKey" | "modelSelection" | "projectId" | "worktreePath"
  >,
  place: ComputeStartPlace,
) {
  if (thread.gatewayKey !== "spare") return undefined;
  const projects = yield* ProjectService;
  const project = yield* projects.getById(thread.projectId).pipe(Effect.option);
  const folder =
    place === "sandbox"
      ? undefined
      : (thread.worktreePath ?? Option.getOrUndefined(Option.flatten(project))?.workspaceRoot);
  const { choiceOf } = yield* GatewayKeys;
  const { name } = yield* choiceOf(thread.modelSelection.instanceId, "spare", folder);
  return name === "spare" ? undefined : NO_SPARE_KEY;
});
