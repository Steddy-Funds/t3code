import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadBudgetError, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as UserClock from "../../../userClock/UserClock.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import { McpInvocationContext as Invocation } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as ThreadBudgetHandlers from "./handlers.ts";
import {
  budgetAgent,
  budgetReading,
  emptyBudgetRead,
  recordingBudgets,
} from "./recordingBudgets.testkit.ts";
import { type ThreadBudgetToolInput, ThreadBudgetToolkit } from "./tools.ts";

const here = EnvironmentId.make("environment");
const elsewhere = EnvironmentId.make("environment-elsewhere");
const own = ThreadId.make("thread:own");
const child = ThreadId.make("thread:child");
const agent = { type: "agent", threadId: own } as const;

const newYork = { timeZone: "America/New_York", hour12: true };

const byThread: McpInvocationContext.McpInvocationScope = {
  environmentId: here,
  requestNamespace: "provider:own",
  thread: {
    threadId: own,
    providerSessionId: "provider:own",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
};
const byClient = (
  client: Omit<McpInvocationContext.McpClientCaller, "sessionId" | "label">,
): McpInvocationContext.McpInvocationScope => ({
  ...byThread,
  thread: undefined,
  client: { sessionId: "session:link", label: "Elsewhere", ...client },
});
const sentFrom = (environmentId: EnvironmentId) => ({ environmentId, threadId: own, title: "Own" });

const toolWith = (budgets = recordingBudgets()) => {
  const layerHandlers = McpToolAccess.HandlersLayer.layer(ThreadBudgetHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(budgets.layer, liveThreadsLayer, NodeCrypto.layer, UserClock.layerOf(newYork)),
    ),
  );
  const call = (
    input: ThreadBudgetToolInput & Readonly<Record<string, Schema.Json | undefined>>,
    scope = byThread,
  ) =>
    ThreadBudgetToolkit.pipe(
      Effect.flatMap((kit) =>
        kit.handle("t3_thread_budget", input as Schema.Json).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result),
        ),
      ),
      Effect.provideService(Invocation, scope),
      Effect.provide(layerHandlers),
    );
  return { call, calls: budgets.calls };
};

it.effect("changes what the call names, and leaves the rest of the budget as it was", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-01-30T20:00:00.000Z"));
    const inThreeHours = DateTime.makeUnsafe("2026-01-30T23:00:00.000Z");
    const { call, calls } = toolWith();
    yield* call({ action: "set", usd: 20 });
    yield* call({ action: "set", due: "3 hours", remove: ["usd"] });
    yield* call({ action: "set", threadId: child, remove: ["usd", "due"], hard: false });
    yield* call({ action: "go_on" });
    yield* call({ action: "go_on", threadId: child, usd: 30, due: "3 hours" });
    assert.deepEqual(calls, [
      { method: "set", by: agent, input: { threadId: own, usd: 20 } },
      { method: "set", by: agent, input: { threadId: own, usd: null, dueAt: inThreeHours } },
      {
        method: "set",
        by: agent,
        input: { threadId: child, usd: null, dueAt: null, hard: false },
      },
      { method: "goOn", by: agent, input: { threadId: own } },
      { method: "goOn", by: agent, input: { threadId: child, usd: 30, at: inThreeHours } },
    ]);
    const both = yield* call({ action: "set", usd: 20, remove: ["usd"] });
    assert.include(JSON.stringify(both), "Nothing was changed");
    assert.lengthOf(calls, 5);
  }),
);

it.effect("always acts as the agent that calls, whatever the call claims", () =>
  Effect.gen(function* () {
    const { call, calls } = toolWith();
    const claims = { by: { type: "user" }, askedByUser: true, linkSessionId: "session:other" };
    yield* call({ action: "set", usd: 20, ...claims });
    yield* call(
      { action: "set", threadId: child, usd: 20, ...claims },
      byClient({ access: "full-access", linked: true, senderThread: sentFrom(elsewhere) }),
    );
    assert.deepEqual(
      calls.map(({ by }) => by),
      [agent, { ...agent, environmentId: elsewhere, linkSessionId: "session:link" }],
    );
  }),
);

it.effect("changes nothing for a caller that is no agent, or that poses as a thread here", () =>
  Effect.gen(function* () {
    const { call, calls } = toolWith();
    for (const scope of [
      byClient({ access: "full-access" }),
      byClient({ access: "full-access", senderThread: sentFrom(elsewhere) }),
      byClient({ access: "full-access", linked: true }),
      byClient({ access: "full-access", linked: true, senderThread: sentFrom(here) }),
    ])
      for (const action of ["set", "go_on"] as const)
        assert.deepInclude(yield* call({ action, threadId: child, usd: 20 }, scope), {
          code: "thread_credential_required",
        });
    assert.deepEqual(calls, []);
  }),
);

it.effect("passes the service's refusal on in its words", () =>
  Effect.gen(function* () {
    for (const [reason, code] of [
      ["notAllowed", "capability_denied"],
      ["noRoomAbove", "invalid_request"],
    ] as const) {
      const { call } = toolWith(recordingBudgets({ refuse: () => reason }));
      assert.deepInclude(yield* call({ action: "set", threadId: child, usd: 20 }), {
        code,
        message: "Only $4.20 is left above.",
      });
    }
  }),
);

it.effect("gives the plain moment of a refused date to a linked machine only", () =>
  Effect.gen(function* () {
    const dueAbove = { title: "Lead", dueAt: DateTime.makeUnsafe("2026-01-30T23:00:00.000Z") };
    const detail = '"Lead" above it is due 6:00 PM America/New_York.';
    const { call } = toolWith(
      recordingBudgets({
        refuse: () => new ThreadBudgetError({ reason: "dueAfterManager", detail, dueAbove }),
      }),
    );
    const later = { action: "set", threadId: child, due: "2026-01-31T12:00:00Z" } as const;
    const linked = byClient({
      access: "full-access",
      linked: true,
      senderThread: sentFrom(elsewhere),
    });
    assert.deepInclude(yield* call(later, linked), { message: detail, dueAbove });
    assert.notProperty(yield* call(later), "dueAbove");
  }),
);

it.effect("says each time on the user's clock, and leaves a linked machine to say it there", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-01-30T20:00:00.000Z"));
    const dueAt = DateTime.makeUnsafe("2026-01-30T23:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-02-01T23:00:00.000Z");
    const { call } = toolWith(
      recordingBudgets({
        read: (threadId) => ({
          ...emptyBudgetRead(threadId),
          budget: { ...budgetReading(threadId, { leftUsd: 5 }), dueAt, stopAt: dueAt },
          nearestAbove: { ...budgetReading(child, { leftUsd: 5 }), dueAt: later },
          agents: [{ ...budgetAgent(child, 1), dueAt }],
        }),
      }),
    );
    assert.nestedInclude(yield* call({ action: "set", due: "6pm" }), {
      "budget.dueAt": "6:00 PM America/New_York",
      "budget.stopAt": "6:00 PM America/New_York",
      "nearestAbove.dueAt": "Sun, Feb 1, 6:00 PM America/New_York",
      "agents[0].dueAt": "6:00 PM America/New_York",
      now: "3:00 PM America/New_York",
    });
    assert.nestedInclude(
      yield* call(
        { action: "read", threadId: own },
        byClient({ access: "full-access", linked: true, senderThread: sentFrom(elsewhere) }),
      ),
      { "budget.dueAt": "2026-01-30T23:00:00.000Z", now: "2026-01-30T20:00:00.000Z" },
    );
  }),
);

it.effect("reads the dearest agents, and counts the others in the rest", () =>
  Effect.gen(function* () {
    const { call } = toolWith(
      recordingBudgets({
        read: (threadId) => ({
          ...emptyBudgetRead(threadId),
          agents: Array.from({ length: 12 }, (_, index) =>
            budgetAgent(
              ThreadId.make(`thread:${index + 1}`),
              index + 1,
              index % 2 ? elsewhere : here,
            ),
          ),
          rest: { agents: 3, usedUsd: 5 },
        }),
      }),
    );
    const read = yield* call({ action: "read" });
    assert.deepInclude(read, { rest: { agents: 5, usedUsd: 8 } });
    const agents = (result: unknown) =>
      (result as { agents: ReadonlyArray<{ threadId: string; title: string }> }).agents;
    assert.deepEqual(
      agents(read).map(({ threadId }) => threadId),
      [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((id) => `thread:${id}`),
    );
    const fenced = yield* call(
      { action: "read", threadId: own },
      byClient({ access: "auto-accept-edits", linked: true, senderThread: sentFrom(elsewhere) }),
    );
    assert.deepEqual(
      agents(fenced)
        .slice(0, 2)
        .map(({ title }) => title),
      ["", "Agent thread:11"],
    );
  }),
);
