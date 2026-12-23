import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderTurn,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  layer as tokenBurnRatesLayer,
  makeTokenBurnMeter,
  TOKEN_BURN_SAMPLE_INTERVAL_MS,
  TokenBurnRatesService,
} from "./TokenBurnRates.ts";

const MINUTE = TOKEN_BURN_SAMPLE_INTERVAL_MS;
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const subagent = ThreadId.make("subagent");

const turn = (
  id: string,
  usage: { readonly input: number; readonly output: number } | null,
  status: OrchestrationV2ProviderTurn["status"] = "running",
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(id),
  providerThreadId: ProviderThreadId.make("provider-thread"),
  nodeId: NodeId.make("node"),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status,
  startedAt: null,
  completedAt: null,
  ...(usage === null
    ? {}
    : {
        tokenUsage: {
          usedTokens: usage.input + usage.output,
          inputTokens: usage.input,
          outputTokens: usage.output,
          updatedAt: "2026-11-11T00:00:00.000Z",
        },
      }),
});

describe("token burn meter", () => {
  it("counts each request once as its output streams in, a subagent's too", () => {
    const meter = makeTokenBurnMeter();
    meter.sample(0);
    // Request 1 starts, streams, and is reported again unchanged.
    meter.record(threadA, turn("t1", { input: 1_000, output: 5 }));
    meter.record(threadA, turn("t1", { input: 1_000, output: 200 }));
    meter.record(threadA, turn("t1", { input: 1_000, output: 200 }));
    // Request 2 re-reads a larger context.
    meter.record(threadA, turn("t1", { input: 1_300, output: 8 }));
    meter.record(threadA, turn("t1", { input: 1_300, output: 100 }));
    // The terminal update carries no request usage.
    meter.record(threadA, turn("t1", null, "completed"));
    // Another turn's requests count separately.
    meter.record(threadB, turn("t2", { input: 500, output: 50 }));
    // A subagent's request snapshots fill its input in late, then repeat it.
    const request = (requestId: string, inputTokens: number, outputTokens: number) =>
      meter.recordSubagentRequest(subagent, { requestId, inputTokens, outputTokens });
    request("m1", 0, 5);
    request("m1", 2_000, 40);
    request("m1", 2_000, 40);
    request("m2", 2_100, 10);

    expect(meter.sample(MINUTE)).toEqual([
      { threadId: subagent, tokensPerMinute: 2_040 + 2_110 },
      { threadId: threadA, tokensPerMinute: 1_200 + 1_400 },
      { threadId: threadB, tokensPerMinute: 550 },
    ]);
  });

  it("averages over the last five one-minute samples and drops idle threads", () => {
    const meter = makeTokenBurnMeter();
    meter.sample(0);
    meter.record(threadA, turn("t1", { input: 6_000, output: 0 }));
    for (let minute = 1; minute <= 5; minute++) {
      expect(meter.sample(minute * MINUTE)).toEqual([
        { threadId: threadA, tokensPerMinute: 6_000 / minute },
      ]);
    }
    // The burst leaves the window once the zero-minute sample ages out.
    expect(meter.sample(6 * MINUTE)).toEqual([]);
    meter.record(threadA, turn("t1", { input: 9_000, output: 1_000 }));
    expect(meter.sample(7 * MINUTE)).toEqual([{ threadId: threadA, tokensPerMinute: 2_000 }]);
  });
});

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };

it.effect("counts every request of a thread nobody has open, stored or not", () =>
  Effect.gen(function* () {
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const codex = makeCapturingCodexAdapter(capturedTurns, {
      response: "ok",
      modelSelection,
      holdTurn: Effect.void,
    });
    const adapter = {
      ...codex,
      openSession: (input: Parameters<typeof codex.openSession>[0]) =>
        codex.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            // Three model requests at once, so storage holds the second back and never writes it.
            events: session.events.pipe(
              Stream.flatMap((event) =>
                Stream.fromIterable<ProviderAdapterEvent>(
                  event.type === "provider_turn.updated" && event.providerTurn.status === "running"
                    ? [1_000, 2_000, 3_000].map((inputTokens) => ({
                        ...event,
                        providerTurn: {
                          ...event.providerTurn,
                          tokenUsage: {
                            usedTokens: inputTokens + 10,
                            inputTokens,
                            outputTokens: 10,
                            updatedAt: "2026-11-11T00:00:00.000Z",
                          },
                        },
                      }))
                    : [event],
                ),
              ),
            ),
          })),
        ),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const burnRates = yield* TokenBurnRatesService;
      const storedInputs = yield* orchestrator.streamDomainEvents.pipe(
        Stream.takeUntil(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        ),
        Stream.runFold(
          () => new Set<number | undefined>(),
          (inputs, event) =>
            event.type === "provider-turn.updated"
              ? inputs.add(event.payload.tokenUsage?.inputTokens)
              : inputs,
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId: threadA,
        projectId: ProjectId.make("project:burn-rate"),
        title: "Background thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send"),
        threadId: threadA,
        messageId: MessageId.make("message:send"),
        text: "go",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      expect((yield* Fiber.join(storedInputs)).has(2_000)).toBe(false);

      yield* TestClock.adjust(MINUTE);
      const [rates] = yield* burnRates.changes.pipe(
        Stream.filter((sample) => sample.threads.length > 0),
        Stream.take(1),
        Stream.runCollect,
      );
      expect(rates?.threads).toEqual([{ threadId: threadA, tokensPerMinute: 6_030 }]);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "burn-rate-unviewed" },
          ProviderAdapterRegistry.layerSingle(adapter),
        ).pipe(Layer.provideMerge(tokenBurnRatesLayer)),
      ),
    );
  }),
);
