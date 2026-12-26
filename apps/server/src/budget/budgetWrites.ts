// oxlint-disable effecttsgo/node-builtin-import -- randomUUID only makes command and budget ids unique; nothing replays or seeds them
import {
  CommandId,
  type ThreadBudget,
  ThreadBudgetError,
  ThreadBudgetId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "node:crypto";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { basisOf } from "./budgetChange.ts";

export const newBudgetId = () => ThreadBudgetId.make(`budget:${NodeCrypto.randomUUID()}`);

export type WriteBudget = (
  threadId: ThreadId,
  current: ThreadBudget | null,
  next: ThreadBudget | null,
) => Effect.Effect<void, ThreadBudgetError>;

export const writeBudgetWith =
  ({ dispatch }: Pick<Orchestrator.OrchestratorV2["Service"], "dispatch">): WriteBudget =>
  (threadId, current, budget) =>
    dispatch({
      type: "thread.budget.write",
      commandId: CommandId.make(`server:thread-budget:${NodeCrypto.randomUUID()}`),
      threadId,
      basedOn: basisOf(current),
      budget,
    }).pipe(
      Effect.asVoid,
      Effect.mapError(
        (cause) =>
          new ThreadBudgetError({
            reason: "budgetChanged",
            detail: "The budget changed meanwhile. Read it again.",
            cause,
          }),
      ),
    );
