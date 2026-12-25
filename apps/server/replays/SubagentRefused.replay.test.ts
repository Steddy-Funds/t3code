import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  RunAttemptId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type ProviderReplayTranscript,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import {
  materializeReplayTranscriptWorkspace,
  readProviderReplayTranscript,
} from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";

import { ClaudeOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import { CodexOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as DelegateLaunches from "../src/orchestration-v2/DelegateLaunches.ts";
import { provideDeterministicTestRuntime } from "../testkit/DeterministicRuntime.ts";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  materializeFixtureInput,
} from "../testkit/fixtures/shared.ts";
import { runOrchestratorV2Scenario } from "../testkit/OrchestratorScenario.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";

const FIXTURE = "subagent_refused";
const PROMPT =
  "Ask one subagent to read note.txt. If it fails, reply with exactly: the subagent failed";
const TURN_END = "result:after-refusal";

const queueLaunchDuringRefusedTurn = Effect.fn("queueLaunchDuringRefusedTurn")(
  function* <Transcript extends ProviderReplayTranscript, Error>(
    harness: ProviderReplayHarness.OrchestratorV2ProviderReplayHarness<Transcript, Error>,
    modelSelection: ModelSelection,
    transcriptFile: string,
  ) {
    const workspace = yield* checkpointWorkspace(FIXTURE);
    const recorded = yield* readProviderReplayTranscript(
      new URL(`../testkit/fixtures/${FIXTURE}/${transcriptFile}`, import.meta.url),
    );
    const transcript = yield* harness.decodeTranscript(
      materializeReplayTranscriptWorkspace(recorded, workspace),
    );
    const materialized = yield* materializeFixtureInput({
      scenario: FIXTURE,
      fixtureInput: { steps: [{ type: "message", text: PROMPT }] },
      driver: harness.driver,
      modelSelection,
    });
    const threadId = materialized.projectionThreadIds[0]!;
    const runId = (yield* IdAllocator.IdAllocatorV2).derive.run({ threadId, ordinal: 1 });
    const scenario = {
      name: `${FIXTURE}/${harness.driver}`,
      transcript,
      runtimePolicyOverride: { cwd: workspace },
    };
    const replayGate = makeProviderReplayGate([TURN_END]);
    return yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* runOrchestratorV2Scenario({
        ...scenario,
        commands: materialized.commands,
        steps: [
          ...materialized.steps.filter((step) => step.type !== "await_thread_idle"),
          {
            type: "await_run_turn_item",
            threadId,
            runId,
            itemType: "assistant_message",
            itemStatus: "completed",
          },
        ],
      });
      const launch = yield* launches
        .acquire(
          modelSelection.instanceId,
          ThreadId.make("thread:other-parent"),
          RunAttemptId.make("attempt:queued-launch"),
          { capacity: 4, release: Effect.void },
          modelSelection.model,
        )
        .pipe(
          Effect.flatMap(({ valid }) => valid),
          Effect.forkChild,
        );
      const { projections } = yield* runOrchestratorV2Scenario(
        {
          ...scenario,
          commands: [],
          steps: [
            { type: "release_replay_gate", label: TURN_END },
            { type: "await_thread_idle", threadId },
          ],
          projectionThreadIds: [threadId],
        },
        { replayGate },
      );
      const started = yield* Fiber.join(launch).pipe(
        Effect.timeoutOption("2 seconds"),
        TestClock.withLive,
      );
      return { projection: projections.get(threadId)!, started };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          scenario,
          harness.makeProviderAdapterRegistryLayer(transcript, { replayGate }),
          {
            settings: ProviderReplayHarness.enabledInstanceSettings({
              driver: harness.driver,
              modelSelection,
            }),
          },
        ),
      ),
    );
  },
  (effect) => provideDeterministicTestRuntime(effect),
  Effect.provide(
    IdAllocator.layer.pipe(
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  ),
  Effect.scoped,
);

function assertTurnEndedAndLaunchStarted({
  projection,
  started,
}: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly started: Option.Option<boolean>;
}) {
  assert.deepEqual(
    projection.subagents.map(({ status }) => status),
    ["failed"],
  );
  assert.deepEqual(
    projection.runs.map(({ status }) => status),
    ["completed"],
  );
  assert.deepEqual(started, Option.some(true));
}

describe("a subagent refused for its budget inside a turn that ends normally", () => {
  it.effect("lets the instance's next queued launch start on Claude", () =>
    queueLaunchDuringRefusedTurn(
      ClaudeOrchestratorReplayHarness,
      CLAUDE_MODEL_SELECTION,
      "claude_transcript.ndjson",
    ).pipe(Effect.map(assertTurnEndedAndLaunchStarted)),
  );

  it.effect("lets the instance's next queued launch start on Codex", () =>
    queueLaunchDuringRefusedTurn(
      CodexOrchestratorReplayHarness,
      CODEX_MODEL_SELECTION,
      "codex_transcript.ndjson",
    ).pipe(Effect.map(assertTurnEndedAndLaunchStarted)),
  );
});
