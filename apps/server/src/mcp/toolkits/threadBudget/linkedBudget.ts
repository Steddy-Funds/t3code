import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type ThreadBudgetRead,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { usdText } from "../../../budget/budgetText.ts";
import { ThreadBudgets } from "../../../budget/ThreadBudgets.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { UserClock } from "../../../userClock/UserClock.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { mayUseMachine } from "../../ThreadPlace.ts";
import { budgetRefused, requireBudgetCaller, sentDue } from "./calls.ts";
import { parseOptionalDue } from "./due.ts";
import { ThreadBudgetToolkit, type ThreadBudgetToolInput } from "./tools.ts";

type Input = Omit<ThreadBudgetToolInput, "environmentId">;

const ROUNDING_USD = 0.01;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const roomFrom = Effect.fn("threadBudget.roomFrom")(function* (
  budgets: ThreadBudgets["Service"],
  threadId: ThreadId,
) {
  let roomUsd = Infinity;
  let at: ThreadId | undefined = threadId;
  while (at !== undefined) {
    const { budget, nearestAbove }: ThreadBudgetRead = yield* budgets
      .read(at)
      .pipe(Effect.mapError(budgetRefused));
    roomUsd = Math.min(roomUsd, Math.max(0, budget?.leftUsd ?? Infinity));
    at = nearestAbove?.threadId;
  }
  return roomUsd;
});

const raisedUsd = (
  { action, usd, hard }: Input,
  current: Pick<NonNullable<ThreadBudgetRead["budget"]>, "usd" | "stopUsd" | "hard">,
) => {
  if (action === "go_on")
    return usd !== undefined && current.stopUsd !== null && usd > current.stopUsd ? usd : null;
  const next = usd ?? current.usd;
  const isRaise =
    next !== null &&
    ((current.usd !== null && next > current.usd) || (current.hard && hard === false));
  return isRaise ? next : null;
};

export const linkedBudget = Effect.gen(function* () {
  const budgets = yield* ThreadBudgets;
  const clock = yield* UserClock;
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);

  const fitsRoomHere = Effect.fn("threadBudget.fitsRoomHere")(function* (
    callerThreadId: ThreadId,
    input: Input,
    environmentId: EnvironmentId,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (Option.isNone(forwarding) || !mayUseMachine(scope, environmentId)) return;
    const roomUsd = yield* roomFrom(budgets, callerThreadId);
    if (roomUsd === Infinity) return;
    const { budget } = yield* forwarding.value.call(
      scope,
      ThreadBudgetToolkit.tools.t3_thread_budget,
      environmentId,
      { action: "read", threadId: input.threadId },
    );
    const nextUsd = budget && raisedUsd(input, budget);
    if (budget === null || nextUsd === null) return;
    const mostUsd = budget.usedUsd + roomUsd;
    if (nextUsd > mostUsd + ROUNDING_USD)
      return yield* invalid(
        `The budget above has ${usdText(roomUsd)} left, so this can go up to ${usdText(mostUsd)}. Nothing was changed.`,
      );
  });

  return Effect.fn("threadBudget.linkedBudget")(function* (
    input: Input,
    environmentId: EnvironmentId,
  ) {
    if (input.action === "read") return input;
    const by = yield* requireBudgetCaller(yield* McpInvocationContext.McpInvocationContext);
    const dueAt = yield* parseOptionalDue(clock, input.due);
    if (input.action === "go_on" && input.usd === undefined && dueAt === undefined)
      return yield* invalid(
        "For a thread on another machine, pass how far it may go: usd, due or both. Nothing was changed.",
      );
    if (dueAt !== undefined)
      yield* budgets
        .first(by, { parentThreadId: by.threadId, dueAt })
        .pipe(Effect.mapError(budgetRefused));
    if (input.threadId !== undefined && (input.usd !== undefined || input.hard === false))
      yield* fitsRoomHere(by.threadId, input, environmentId);
    return { ...input, ...sentDue(dueAt) };
  });
});
