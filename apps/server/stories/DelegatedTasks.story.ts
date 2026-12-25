import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const finishes = (child: ReturnType<typeof Thread.ref>, result: string) => [
  Story.emit(Provider.assistantMessage(child, result)),
  Story.emit(Provider.turnCompleted(child)),
];

describe("Spec: Delegated Completion Delivery", () => {
  const story = Story.make({ name: "delegated-completion" });

  const referenceStory = Story.make({
    name: "delegated-references",
    providers: { codex: { prefersMessageReferences: true } },
  });

  const taskReference = /^.*task_status .*"taskId":"node:delegated-task:[^"]+"}$/;

  it.effect("waits for an unread child steer before waking the parent", () => {
    const parent = Thread.ref("steer-parent");
    const child = Thread.ref("steer-child");
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /DIFF_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "review the follow-up")),
      Story.turnStarts(child, "review the follow-up"),
      Story.when(Thread.steer(child, "check the tests too")),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(child, { status: "pending" })),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, "check the tests too"),
      Story.projection(parent, (p) => {
        assert.lengthOf(p.subagents, 2);
        assert.isNull(p.subagents[1]?.result);
      }),
      Story.emit(Provider.assistantMessage(child, "TESTS_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /TESTS_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect(
    "wakes an idle parent when an async delegated child finishes and marks delivery delivered",
    () => {
      const parent = Thread.ref("wake-parent");
      const child = Thread.ref("wake-child");
      return referenceStory(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /review diff/),

        // Parent finishes its own turn while the child is still running.
        Story.emit(Provider.turnCompleted(parent)),

        // Child produces its answer and completes -> continuation worker automatically wakes parent.
        Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, taskReference),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "completed");
          assert.equal(task.result, "FOUND_BUG_42");
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "batches sibling completions into one queued wake, rewrites on partial ack, and cancels once all are acked",
    () => {
      const parent = Thread.ref("batch-parent");
      const first = Thread.ref("batch-first");
      const second = Thread.ref("batch-second");
      return referenceStory(
        Story.runningTurn(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),

        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),

        // First child finishes while parent is running; provider declines live steer -> queues wake.
        Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(Provider.steerTurn, { threadId: parent, text: taskReference }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Second child finishes while wake is queued -> batched into the same queued wake.
        Story.emit(Provider.assistantMessage(second, "RESULT_TWO")),
        Story.emit(Provider.turnCompleted(second)),

        Story.runs(parent, ["running", "queued"]),

        // Acknowledging the first child rewrites the queued wake to contain only the second child.
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.projection(parent, (p) => {
          const queuedWake = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queuedWake);
          const wakeMessage = p.messages.find((m) => m.id === queuedWake.userMessageId);
          assert.isDefined(wakeMessage);
          assert.notInclude(wakeMessage.text, "RESULT_ONE");
          assert.include(wakeMessage.text, "RESULT_TWO");
        }),

        // Acknowledging the second child cancels the queued wake completely.
        Story.when(Thread.acknowledgeDelegated(parent, second)),
        Story.runs(parent, ["running", "cancelled"]),
        Story.projection(parent, (p) => {
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),

        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as idempotent no-ops and never revives disposed",
    () => {
      const parent = Thread.ref("idempotent-parent");
      const child = Thread.ref("idempotent-child");
      return story(
        Story.runningTurn(parent, "start task"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "DONE_JOB")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /DONE_JOB/),
        Story.emit(Provider.turnCompleted(parent)),

        // Repeated acknowledge stays acknowledged.
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "acknowledged");
        }),

        // Repeated dispose stays disposed, and a stale acknowledge after dispose never revives it.
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect(
    "interrupting a completion wake disposes both cohorts and ignores late child results",
    () => {
      const parent = Thread.ref("interrupt-wake-parent");
      const round1 = Thread.ref("interrupt-wake-round1");
      const round2 = Thread.ref("interrupt-wake-round2");
      return story(
        Story.runningTurn(parent, "kick off round 1"),
        Story.when(Thread.delegate(parent, "round 1", { as: round1, completionWake: "always" })),
        Story.turnStarts(round1, /round 1/),
        Story.emit(Provider.turnCompleted(parent)),

        // Round 1 finishes -> wake run starts on parent and delegates round 2.
        Story.emit(Provider.assistantMessage(round1, "ROUND_1_DONE")),
        Story.emit(Provider.turnCompleted(round1)),
        Story.turnStarts(parent, /ROUND_1_DONE/),
        Story.when(Thread.delegate(parent, "round 2", { as: round2, completionWake: "always" })),
        Story.turnStarts(round2, /round 2/),

        // User interrupts the wake run -> both cohorts are stopped and both tasks are disposed.
        Story.when(Thread.interrupt(parent)),
        Story.turnInterrupts(parent),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.runs[1]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
          assert.equal(p.subagents[1]?.completionDelivery?.state, "disposed");
        }),

        // Round 2 finishes later -> records result while staying disposed and never wakes parent.
        Story.emit(Provider.assistantMessage(round2, "LATE_ROUND_2")),
        Story.emit(Provider.turnCompleted(round2)),
        Story.runs(parent, ["completed", "interrupted"]),
        Story.projection(parent, (p) => {
          const late = p.subagents[1];
          assert.equal(late?.status, "completed");
          assert.equal(late?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect("a child result a load pause left unread arrives once, after the resume", () => {
    const parent = Thread.ref("load-pause-unread-parent");
    const child = Thread.ref("load-pause-unread-child");
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent, text: /FOUND_BUG_42/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steeredWakeUpdated(parent, "pending")),

      Story.when(Thread.loadPause(parent)),
      Story.call(Provider.interruptTurn, { threadId: parent }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(parent)),
      Story.runs(parent, ["interrupted", "queued:held"]),

      Story.when(Thread.loadResume(parent)),
      Story.turnStarts(parent, /Continue where you left off\./),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, /FOUND_BUG_42/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["interrupted", "completed", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  it.effect("a wake a load pause cut before its prompt landed is retried after the resume", () => {
    const parent = Thread.ref("load-pause-wake-parent");
    const child = Thread.ref("load-pause-wake-child");
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FOUND_BUG_42/),

      Story.when(Thread.loadPause(parent)),
      Story.call(Provider.interruptTurn, { threadId: parent }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(parent, { promptDropped: true })),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "claimed");
      }),
      // The retry's backoff ends while the thread is paused, so the wake waits, held.
      Story.advance("5 seconds"),
      Story.runs(parent, ["completed", "interrupted", "queued:held"]),

      Story.when(Thread.loadResume(parent)),
      Story.turnStarts(parent, /Continue where you left off\./),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, /FOUND_BUG_42/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "interrupted", "completed", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  const wokenByFirst = (
    parent: ReturnType<typeof Thread.ref>,
    children: ReadonlyArray<ReturnType<typeof Thread.ref>>,
  ) => [
    ...Story.runningTurn(parent, "delegate the reviews"),
    ...children.flatMap((child) => [
      Story.when(Thread.delegate(parent, "review", { as: child, completionWake: "always" })),
      ...Story.turnStarts(child),
    ]),
    Story.emit(Provider.turnCompleted(parent)),
  ];

  const deliveryStates = (
    parent: ReturnType<typeof Thread.ref>,
    expected: ReadonlyArray<string | undefined>,
  ) =>
    Story.projection(parent, (p) =>
      assert.deepEqual(
        p.subagents.map((task) => task.completionDelivery?.state),
        [...expected],
      ),
    );

  const deliveredOnce = (parent: ReturnType<typeof Thread.ref>, results: ReadonlyArray<string>) =>
    Story.projection(parent, (p) => {
      for (const result of results) {
        assert.lengthOf(
          p.messages.filter(
            (message) => message.delegatedCompletion !== undefined && message.text.includes(result),
          ),
          1,
          result,
        );
      }
      for (const run of p.runs) {
        assert.isNull(run.delegatedCompletion?.delivery ?? null);
        assert.isUndefined(run.delegatedCompletion?.joiningWake);
      }
    });

  it.effect("a child that finishes in the turn another child started reaches that turn", () => {
    const parent = Thread.ref("same-turn-parent");
    const first = Thread.ref("same-turn-first");
    const second = Thread.ref("same-turn-second");
    const third = Thread.ref("same-turn-third");
    return story(
      wokenByFirst(parent, [first, second, third]),
      finishes(first, "RESULT_ONE"),
      Story.turnStarts(parent, /RESULT_ONE/),

      finishes(second, "RESULT_TWO"),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
      finishes(third, "RESULT_THREE"),
      deliveryStates(parent, ["claimed", "claimed", "pending"]),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_THREE/ }),
      Story.succeed(Provider.steerTurn),
      Story.runs(parent, ["completed", "running"]),

      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("1 minute"),
      Story.runs(parent, ["completed", "completed"]),
      deliveryStates(parent, ["delivered", "delivered", "delivered"]),
      deliveredOnce(parent, ["RESULT_ONE", "RESULT_TWO", "RESULT_THREE"]),
    );
  });

  it.effect(
    "a child that finishes while another child's turn is starting reaches that turn",
    () => {
      const parent = Thread.ref("same-moment-parent");
      const first = Thread.ref("same-moment-first");
      const second = Thread.ref("same-moment-second");
      return story(
        wokenByFirst(parent, [first, second]),
        finishes(first, "RESULT_ONE"),
        Story.call(Provider.startTurn, { threadId: parent, text: /RESULT_ONE/ }),
        finishes(second, "RESULT_TWO"),
        deliveryStates(parent, ["claimed", "pending"]),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(parent)),

        Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("1 minute"),
        Story.runs(parent, ["completed", "completed"]),
        deliveryStates(parent, ["delivered", "delivered"]),
        deliveredOnce(parent, ["RESULT_ONE", "RESULT_TWO"]),
      );
    },
  );

  it.effect(
    "a child whose result misses the end of another child's turn starts the next turn",
    () => {
      const parent = Thread.ref("turn-end-parent");
      const first = Thread.ref("turn-end-first");
      const second = Thread.ref("turn-end-second");
      return story(
        wokenByFirst(parent, [first, second]),
        finishes(first, "RESULT_ONE"),
        Story.turnStarts(parent, /RESULT_ONE/),
        finishes(second, "RESULT_TWO"),
        Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.runs(parent, ["completed", "running", "queued"]),
        Story.emit(Provider.turnCompleted(parent)),

        Story.turnStarts(parent, /RESULT_TWO/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("1 minute"),
        Story.runs(parent, ["completed", "completed", "completed"]),
        deliveryStates(parent, ["delivered", "delivered"]),
        deliveredOnce(parent, ["RESULT_ONE", "RESULT_TWO"]),
      );
    },
  );

  it.effect(
    "a result still on its way into another child's turn survives that turn failing",
    () => {
      const parent = Thread.ref("failed-turn-parent");
      const first = Thread.ref("failed-turn-first");
      const second = Thread.ref("failed-turn-second");
      return story(
        wokenByFirst(parent, [first, second]),
        finishes(first, "RESULT_ONE"),
        Story.turnStarts(parent, /RESULT_ONE/),
        finishes(second, "RESULT_TWO"),
        Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
        Story.emit(Provider.turnFailed(parent, { message: "Connection lost" })),

        Story.turnStarts(parent, /RESULT_TWO/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("1 minute"),
        Story.runs(parent, ["completed", "failed", "completed"]),
        deliveryStates(parent, ["delivered", "delivered"]),
        deliveredOnce(parent, ["RESULT_ONE", "RESULT_TWO"]),
      );
    },
  );

  it.effect("a result already read on its way into a failing turn doesn't block the next", () => {
    const parent = Thread.ref("read-early-parent");
    const first = Thread.ref("read-early-first");
    const second = Thread.ref("read-early-second");
    const third = Thread.ref("read-early-third");
    return story(
      wokenByFirst(parent, [first, second, third]),
      finishes(first, "RESULT_ONE"),
      Story.turnStarts(parent, /RESULT_ONE/),
      finishes(second, "RESULT_TWO"),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
      Story.when(Thread.acknowledgeDelegated(parent, second)),
      Story.emit(Provider.turnFailed(parent, { message: "Connection lost" })),
      Story.advance("1 second"),

      finishes(third, "RESULT_THREE"),
      Story.turnStarts(parent, /RESULT_THREE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("1 minute"),
      Story.runs(parent, ["completed", "failed", "completed"]),
      deliveryStates(parent, ["delivered", "acknowledged", "delivered"]),
      deliveredOnce(parent, ["RESULT_ONE", "RESULT_TWO", "RESULT_THREE"]),
    );
  });

  it.effect("a result already read when its steer is declined starts no turn of its own", () => {
    const parent = Thread.ref("read-declined-parent");
    const first = Thread.ref("read-declined-first");
    const second = Thread.ref("read-declined-second");
    const third = Thread.ref("read-declined-third");
    return story(
      wokenByFirst(parent, [first, second, third]),
      finishes(first, "RESULT_ONE"),
      Story.turnStarts(parent, /RESULT_ONE/),
      finishes(second, "RESULT_TWO"),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
      finishes(third, "RESULT_THREE"),
      deliveryStates(parent, ["claimed", "claimed", "pending"]),
      Story.when(Thread.acknowledgeDelegated(parent, second)),
      deliveryStates(parent, ["claimed", "acknowledged", "claimed"]),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.advance("1 second"),

      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_THREE/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("1 minute"),
      Story.runs(parent, ["completed", "completed"]),
      deliveryStates(parent, ["delivered", "acknowledged", "delivered"]),
      deliveredOnce(parent, ["RESULT_ONE", "RESULT_TWO", "RESULT_THREE"]),
    );
  });

  it.effect(
    "a result cut off by a failing turn moves on though saving that turn's end fails",
    () => {
      const parent = Thread.ref("lost-end-parent");
      const first = Thread.ref("lost-end-first");
      const second = Thread.ref("lost-end-second");
      let failuresLeft = 2;
      const failingEndStory = Story.make({
        name: "delegated-failing-turn-end",
        wrapProjectionStore: (store) => ({
          ...store,
          getCheckpointRefresh: (threadId, runId) => {
            if (failuresLeft > 0 && runId.endsWith("ordinal:2")) {
              failuresLeft -= 1;
              return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
            }
            return store.getCheckpointRefresh(threadId, runId);
          },
        }),
      });
      return failingEndStory(
        wokenByFirst(parent, [first, second]),
        finishes(first, "RESULT_ONE"),
        Story.turnStarts(parent, /RESULT_ONE/),
        finishes(second, "RESULT_TWO"),
        Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
        Story.emit(Provider.turnFailed(parent, { message: "Connection lost" })),
        Story.runs(parent, ["completed", "failed", "starting"]),
        Story.advance("1 second"),
        Story.advance("1 second"),

        Story.turnStarts(parent, /RESULT_TWO/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("1 minute"),
        Story.runs(parent, ["completed", "failed", "completed"]),
        deliveryStates(parent, ["delivered", "delivered"]),
        deliveredOnce(parent, ["RESULT_ONE", "RESULT_TWO"]),
      );
    },
  );

  it.effect("a settled_only result waits for the turn's end while others keep joining it", () => {
    const parent = Thread.ref("mixed-parent");
    const first = Thread.ref("mixed-first");
    const patient = Thread.ref("mixed-patient");
    const third = Thread.ref("mixed-third");
    const fourth = Thread.ref("mixed-fourth");
    return story(
      Story.runningTurn(parent, "delegate the reviews"),
      ...[first, patient, third, fourth].flatMap((child) => [
        Story.when(
          Thread.delegate(parent, "review", {
            as: child,
            completionWake: child === patient ? "settled_only" : "always",
          }),
        ),
        ...Story.turnStarts(child),
      ]),
      Story.emit(Provider.turnCompleted(parent)),
      finishes(first, "RESULT_ONE"),
      Story.turnStarts(parent, /RESULT_ONE/),
      finishes(patient, "RESULT_TWO"),
      finishes(third, "RESULT_THREE"),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_THREE/ }),
      finishes(fourth, "RESULT_FOUR"),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: parent, text: /^(?!.*RESULT_TWO).*RESULT_FOUR/s }),
      Story.succeed(Provider.steerTurn),
      deliveryStates(parent, ["claimed", "pending", "delivered", "delivered"]),
      Story.emit(Provider.turnCompleted(parent)),

      Story.turnStarts(parent, /RESULT_TWO/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("1 minute"),
      Story.runs(parent, ["completed", "completed", "completed"]),
      deliveryStates(parent, ["delivered", "delivered", "delivered", "delivered"]),
      deliveredOnce(parent, ["RESULT_ONE", "RESULT_TWO", "RESULT_THREE", "RESULT_FOUR"]),
    );
  });

  it.effect("a dropped wake is delivered again, and the result steered into it is not", () => {
    const parent = Thread.ref("dropped-wake-parent");
    const first = Thread.ref("dropped-wake-first");
    const second = Thread.ref("dropped-wake-second");
    return story(
      wokenByFirst(parent, [first, second]),
      finishes(first, "RESULT_ONE"),
      Story.turnStarts(parent, /RESULT_ONE/),
      finishes(second, "RESULT_TWO"),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnInterrupted(parent, { promptDropped: true })),
      deliveryStates(parent, ["claimed", "delivered"]),
      Story.shell(parent, (_, index) => assert.isTrue(index?.mayBeLive)),

      Story.advance("5 seconds"),
      Story.turnStarts(parent, /^(?!.*RESULT_TWO).*RESULT_ONE/s),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("1 minute"),
      Story.runs(parent, ["completed", "interrupted", "completed"]),
      deliveryStates(parent, ["delivered", "delivered"]),
      deliveredOnce(parent, ["RESULT_TWO"]),
    );
  });

  it.effect("stopping a wake drops the result it carried and the one steered into it", () => {
    const parent = Thread.ref("stopped-wake-parent");
    const first = Thread.ref("stopped-wake-first");
    const second = Thread.ref("stopped-wake-second");
    return story(
      wokenByFirst(parent, [first, second]),
      finishes(first, "RESULT_ONE"),
      Story.turnStarts(parent, /RESULT_ONE/),
      finishes(second, "RESULT_TWO"),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.interrupt(parent)),
      Story.turnInterrupts(parent),
      Story.advance("1 minute"),
      Story.runs(parent, ["completed", "interrupted"]),
      deliveryStates(parent, ["disposed", "delivered"]),
      deliveredOnce(parent, ["RESULT_ONE", "RESULT_TWO"]),
    );
  });

  it.effect("a result that arrives after a stop keeps the note of what that stop cut off", () => {
    const parent = Thread.ref("reopened-parent");
    const child = Thread.ref("reopened-child");
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.when(Thread.interrupt(parent)),
      Story.turnInterrupts(parent),
      finishes(child, "RESULT_ONE"),
      Story.when(Thread.send(child, "review the follow-up")),
      Story.turnStarts(child, "review the follow-up"),
      finishes(child, "RESULT_TWO"),
      Story.turnStarts(parent, /RESULT_TWO/),
      Story.projection(parent, (p) => {
        assert.isTrue(p.runs[0]?.delegatedCompletion?.reopenedAfterStop);
      }),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect("waits for a child's self-queued run before settling and waking the parent", () => {
    const parent = Thread.ref("self-queued-parent");
    const child = Thread.ref("self-queued-child");
    return story(
      Story.runningTurn(parent, "delegate multi-step child"),
      Story.when(Thread.delegate(parent, "step 1", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /step 1/),
      Story.emit(Provider.turnCompleted(parent)),

      // Child queues a follow-up on its own thread before finishing step 1.
      Story.when(Thread.queue(child, "step 2")),
      Story.emit(Provider.assistantMessage(child, "INTERMEDIATE_STEP_1")),
      Story.emit(Provider.turnCompleted(child)),

      // Step 2 starts on child; parent's delegated task is still running (not settled on step 1).
      Story.turnStarts(child, "step 2"),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "completed");
      }),

      // Once step 2 finishes, child settles and wakes parent with step 2's final answer.
      Story.emit(Provider.assistantMessage(child, "FINAL_STEP_2")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FINAL_STEP_2/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
    );
  });
});

/**
 * High-consequence regression guards migrated from DelegatedCompletionDelivery & RestartContinuation.
 */
describe("Regressions: Delegated Completion & Restart Recovery", () => {
  const autoContinueStory = Story.make({
    name: "delegated-restart-regressions-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "delegated-restart-regressions-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "[PR #15323] holds a restart-cancelled child for its continuation's result before waking the parent",
    () => {
      const parent = Thread.ref("hold-child-parent");
      const child = Thread.ref("hold-child-worker");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate resilient worker"),
        Story.when(Thread.delegate(parent, "deep audit", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /deep audit/),
        Story.emit(Provider.turnCompleted(parent)),

        // Server restarts while child is running -> child continues; parent does NOT prematurely settle it.
        Story.reconcile("startup"),
        Story.turnStarts(child),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "running");
          assert.equal(p.runs.length, 1);
        }),

        // Continuation finishes -> parent wakes with the continuation's result.
        Story.emit(Provider.assistantMessage(child, "RESUMED_AUDIT_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /RESUMED_AUDIT_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect("[PR #15323] settles a restart-cancelled child when continuation is disabled", () => {
    const parent = Thread.ref("no-cont-child-parent");
    const child = Thread.ref("no-cont-child-worker");
    return noContinueStory(
      Story.runningTurn(parent, "delegate worker"),
      Story.when(Thread.delegate(parent, "work", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /work/),
      Story.emit(Provider.turnCompleted(parent)),

      // Restart with continuation disabled cancels child -> child settles and wakes parent.
      Story.reconcile("startup"),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "running");
      }),
    );
  });

  it.effect("results still reach a running turn after a restart cut a wake already read", () => {
    const parent = Thread.ref("read-wake-parent");
    const first = Thread.ref("read-wake-first");
    const second = Thread.ref("read-wake-second");
    const third = Thread.ref("read-wake-third");
    const fourth = Thread.ref("read-wake-fourth");
    return autoContinueStory(
      Story.runningTurn(parent, "delegate the reviews"),
      ...[first, second, third, fourth].flatMap((child) => [
        Story.when(Thread.delegate(parent, "review", { as: child, completionWake: "always" })),
        ...Story.turnStarts(child),
      ]),
      Story.emit(Provider.turnCompleted(parent)),
      finishes(first, "RESULT_ONE"),
      Story.turnStarts(parent, /RESULT_ONE/),
      finishes(second, "RESULT_TWO"),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.acknowledgeDelegated(parent, first)),

      Story.reconcile("startup"),
      Story.turnStarts(third),
      Story.turnStarts(fourth),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      finishes(third, "RESULT_THREE"),
      Story.turnStarts(parent, /RESULT_THREE/),
      finishes(fourth, "RESULT_FOUR"),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_FOUR/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("1 minute"),
      Story.projection(parent, (p) => {
        assert.deepEqual(
          p.subagents.map((task) => task.completionDelivery?.state),
          ["acknowledged", "delivered", "delivered", "delivered"],
        );
        assert.isUndefined(p.runs[0]?.delegatedCompletion?.joiningWake);
      }),
    );
  });

  it.effect("a restart delivers a settled_only result that waited for a wake already read", () => {
    const parent = Thread.ref("waiting-parent");
    const first = Thread.ref("waiting-first");
    const second = Thread.ref("waiting-second");
    const patient = Thread.ref("waiting-patient");
    return noContinueStory(
      Story.runningTurn(parent, "delegate the reviews"),
      ...[first, second, patient].flatMap((child) => [
        Story.when(
          Thread.delegate(parent, "review", {
            as: child,
            completionWake: child === patient ? "settled_only" : "always",
          }),
        ),
        ...Story.turnStarts(child),
      ]),
      Story.emit(Provider.turnCompleted(parent)),
      finishes(first, "RESULT_ONE"),
      Story.turnStarts(parent, /RESULT_ONE/),
      finishes(second, "RESULT_TWO"),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
      Story.succeed(Provider.steerTurn),
      finishes(patient, "RESULT_THREE"),
      Story.when(Thread.acknowledgeDelegated(parent, first)),

      Story.reconcile("startup"),
      Story.turnStarts(parent, /RESULT_THREE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("1 minute"),
      Story.projection(parent, (p) =>
        assert.deepEqual(
          p.subagents.map((task) => task.completionDelivery?.state),
          ["acknowledged", "delivered", "delivered"],
        ),
      ),
    );
  });

  it.effect("a restart delivers a cut wake again, and not the result steered into it", () => {
    const parent = Thread.ref("cut-wake-parent");
    const first = Thread.ref("cut-wake-first");
    const second = Thread.ref("cut-wake-second");
    return noContinueStory(
      Story.runningTurn(parent, "delegate the reviews"),
      Story.when(Thread.delegate(parent, "review one", { as: first, completionWake: "always" })),
      Story.turnStarts(first),
      Story.when(Thread.delegate(parent, "review two", { as: second, completionWake: "always" })),
      Story.turnStarts(second),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
      Story.emit(Provider.turnCompleted(first)),
      Story.turnStarts(parent, /RESULT_ONE/),
      Story.emit(Provider.assistantMessage(second, "RESULT_TWO")),
      Story.emit(Provider.turnCompleted(second)),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
      Story.succeed(Provider.steerTurn),

      Story.reconcile("startup"),
      Story.turnStarts(parent, /^(?!.*RESULT_TWO).*RESULT_ONE/s),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("1 minute"),
      Story.runs(parent, ["completed", "cancelled", "completed"]),
      Story.projection(parent, (p) => {
        assert.deepEqual(
          p.subagents.map((task) => task.completionDelivery?.state),
          ["delivered", "delivered"],
        );
        assert.isUndefined(p.runs[0]?.delegatedCompletion?.joiningWake);
      }),
    );
  });

  it.effect(
    "stopping a delegated child with a queued message does not report the task ended until discarded",
    () => {
      const parent = Thread.ref("stop-race-parent");
      const child = Thread.ref("stop-race-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),

        // User queues a follow-up in the child pane, then presses Stop there.
        Story.when(
          Thread.queue(child, "Actually, do it this way"),
          Thread.interrupt(child, { holdQueue: true }),
        ),
        Story.turnInterrupts(child),
        Story.runs(child, ["interrupted", "queued:held"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.notInclude(["completed", "failed", "cancelled", "interrupted"], task.status);
          assert.isFalse(
            p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
          );
        }),

        // Discarding the held message leaves the stopped run as the task's result.
        Story.when(Thread.cancelQueued(child)),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "interrupted");
        }),
      );
    },
  );

  it.effect(
    "stopping a usage-limited delegated child with a queued agent follow-up settles the parent task",
    () => {
      const parent = Thread.ref("stop-limit-agent-parent");
      const child = Thread.ref("stop-limit-agent-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),

        // An agent follow-up (no delegatedTaskId) is queued while the child hits its usage limit.
        Story.when(
          Thread.queue(child, "Check one more case", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.emit(
          Provider.turnFailed(child, {
            message: "Usage limit reached",
            class: "usage_limit",
            code: "usage_limit",
            resetInMs: 60 * 60_000,
          }),
        ),
        Story.runs(child, ["failed", "queued"]),

        // Stopping the child holds the queued agent run, so the parent must receive the failure.
        Story.when(Thread.stop(child)),
        Story.runs(child, ["failed", "queued:held"]),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "failed");
          assert.isTrue(
            p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
          );
        }),
      );
    },
  );

  const limitReached = {
    message: "Usage limit reached",
    class: "usage_limit",
    code: "usage_limit",
    resetInMs: 5 * 60_000,
  } as const;

  const fromParent = (parent: ReturnType<typeof Thread.ref>) =>
    ({ createdBy: "agent", creationSource: "mcp", senderThreadId: parent }) as const;

  for (const [name, failure, queue] of [
    ["a usage limit", limitReached, ["failed", "queued"]],
    ["an ordinary error", { message: "Connection lost" }, ["failed", "queued:held"]],
  ] as const) {
    it.effect(`tells the parent once when ${name} stops a child before a queued message`, () => {
      const parent = Thread.ref("stopped-queue-parent");
      const child = Thread.ref("stopped-queue-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.queue(child, "Check one more case")),
        Story.emit(Provider.turnFailed(child, failure)),
        Story.runs(child, queue),

        Story.turnStarts(parent, new RegExp(failure.message)),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "failed");
          assert.include(p.subagents[0]?.result, failure.message);
          assert.include(p.subagents[0]?.result, "1 message");
        }),

        Story.reconcile("startup"),
        Story.runs(child, ["failed", "queued:held"]),
        Story.runs(parent, ["completed", "completed"]),
      );
    });
  }

  it.effect("sends a message left behind a child's limit once the child goes on", () => {
    const parent = Thread.ref("goes-on-parent");
    const child = Thread.ref("goes-on-child");
    return noContinueStory(
      Story.runningTurn(parent, "Delegate the work"),
      Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.queue(child, "Check one more case", fromParent(parent))),
      Story.emit(Provider.turnFailed(child, limitReached)),
      Story.turnStarts(parent, /Usage limit reached/),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.send(child, "Go on", fromParent(parent))),
      Story.advance("6 minutes"),
      Story.turnStarts(child, /Go on/),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, /Check one more case/),
      Story.turnStarts(parent),
    );
  });

  it.effect("fails a follow-up left behind a turn that failed before it", () => {
    const parent = Thread.ref("behind-followup-parent");
    const child = Thread.ref("behind-followup-child");
    return noContinueStory(
      Story.runningTurn(parent, "Delegate the work"),
      Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /WORK_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "First follow-up", fromParent(parent))),
      Story.turnStarts(child, /First follow-up/),
      Story.when(Thread.queue(child, "Second follow-up", fromParent(parent))),
      Story.emit(Provider.turnFailed(child, limitReached)),
      Story.turnStarts(parent, /Usage limit reached/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) =>
        assert.deepEqual(
          p.subagents.map((task) => task.status),
          ["completed", "failed", "failed"],
        ),
      ),
    );
  });

  it.effect("keeps a follow-up open while the failed child waits for its own agent", () => {
    const parent = Thread.ref("held-followup-parent");
    const child = Thread.ref("held-followup-child");
    const worker = Thread.ref("held-followup-worker");
    return noContinueStory(
      Story.runningTurn(parent, "Delegate the work"),
      Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /WORK_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "First follow-up", fromParent(parent))),
      Story.turnStarts(child, /First follow-up/),
      Story.when(Thread.delegate(child, "Build it", { as: worker, completionWake: "always" })),
      Story.turnStarts(worker),
      Story.when(Thread.queue(child, "Second follow-up", fromParent(parent))),
      Story.emit(Provider.turnFailed(child, { message: "Connection lost" })),
      Story.runs(child, ["completed", "failed", "queued:held"]),
      Story.projection(parent, (p) =>
        assert.deepEqual(
          p.subagents.map((task) => task.result !== null),
          [true, false, false],
        ),
      ),
      Story.emit(Provider.assistantMessage(worker, "BUILT")),
      Story.emit(Provider.turnCompleted(worker)),
      Story.turnStarts(child, /BUILT/),
      Story.emit(Provider.assistantMessage(child, "FIRST_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, /Second follow-up/),
      Story.turnStarts(parent, /FIRST_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "SECOND_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /SECOND_DONE/),
    );
  });

  it.effect("fails a follow-up whose agent's result a later failed turn left unread", () => {
    const parent = Thread.ref("unread-followup-parent");
    const child = Thread.ref("unread-followup-child");
    const worker = Thread.ref("unread-followup-worker");
    return noContinueStory(
      Story.runningTurn(parent, "Delegate the work"),
      Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /WORK_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "First follow-up", fromParent(parent))),
      Story.turnStarts(child, /First follow-up/),
      Story.when(Thread.delegate(child, "Build it", { as: worker, completionWake: "always" })),
      Story.turnStarts(worker),
      Story.emit(Provider.assistantMessage(child, "WAITING_FOR_THE_WORKER")),
      Story.emit(Provider.turnCompleted(child)),
      Story.when(Thread.send(child, "Second follow-up", fromParent(parent))),
      Story.turnStarts(child, /Second follow-up/),
      Story.emit(Provider.assistantMessage(worker, "BUILT")),
      Story.emit(Provider.turnCompleted(worker)),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.emit(Provider.turnFailed(child, { message: "Connection lost" })),
      Story.projection(parent, (p) => {
        assert.deepEqual(
          p.subagents.map((task) => task.status),
          ["completed", "failed", "failed"],
        );
        assert.include(p.subagents[1]?.result, "1 result");
      }),
      Story.turnStarts(parent, /Connection lost/),
    );
  });

  it.effect("tells the parent when a limit also blocks a message for another provider", () => {
    const parent = Thread.ref("two-providers-parent");
    const child = Thread.ref("two-providers-child");
    const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };
    const twoProviders = Story.make({
      name: "delegated-two-providers",
      defaultModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      continueThreadsAfterServerUpdate: false,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
    });
    return twoProviders(
      Story.runningTurn(parent, "Delegate the work"),
      Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.queue(child, "Check one more case", fromParent(parent))),
      Story.when(Thread.queue(child, "Look at it as Claude", { modelSelection: claude })),
      Story.emit(Provider.turnFailed(child, limitReached)),
      Story.runs(child, ["failed", "queued", "queued"]),
      Story.turnStarts(parent, /Usage limit reached/),
      Story.projection(parent, (p) => assert.include(p.subagents[0]?.result, "2 messages")),
    );
  });

  for (const [name, ask] of [
    ["an approval", Provider.approvalRequest],
    ["an answer", Provider.userInputRequest],
  ] as const) {
    it.effect(`keeps a child working that waits for ${name} before a queued message`, () => {
      const parent = Thread.ref("asks-parent");
      const child = Thread.ref("asks-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.turnFailed(child, { message: "Connection lost" })),
        Story.turnStarts(parent, /Connection lost/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(child, "Go on")),
        Story.turnStarts(child, /Go on/),
        Story.emit(ask(child, { id: "request:asks" })),
        Story.when(Thread.queue(child, "Check one more case")),
        Story.projection(parent, (p) => {
          const open = p.subagents.filter((task) => task.result === null);
          assert.lengthOf(open, 2);
          assert.isTrue(open.every((task) => task.completedAt === null));
        }),
      );
    });
  }

  it.effect("keeps a child working whose queue goes on after its failed turn", () => {
    const parent = Thread.ref("queue-goes-on-parent");
    const child = Thread.ref("queue-goes-on-child");
    return noContinueStory(
      Story.runningTurn(parent, "Delegate the work"),
      Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.queue(child, "Check one more case")),
      Story.emit(
        Provider.turnFailed(child, { message: "Prompt refused", class: "validation_error" }),
      ),
      Story.turnStarts(child, /Check one more case/),
      Story.runs(parent, ["completed"]),
      Story.emit(Provider.assistantMessage(child, "CASE_CHECKED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /CASE_CHECKED/),
    );
  });

  for (const [name, failure] of [
    ["a usage limit", limitReached],
    ["an ordinary error", { message: "Connection lost" }],
  ] as const) {
    it.effect(`tells the thread above when ${name} leaves a child's result unread`, () => {
      const root = Thread.ref("unread-result-root");
      const coordinator = Thread.ref("unread-result-coordinator");
      const first = Thread.ref("unread-result-first");
      const second = Thread.ref("unread-result-second");
      return noContinueStory(
        Story.runningTurn(root, "Delegate the goal"),
        Story.when(
          Thread.delegate(root, "Coordinate", { as: coordinator, completionWake: "always" }),
        ),
        Story.turnStarts(coordinator),
        Story.emit(Provider.turnCompleted(root)),
        Story.when(
          Thread.delegate(coordinator, "Build one", { as: first, completionWake: "always" }),
        ),
        Story.turnStarts(first),
        Story.when(
          Thread.delegate(coordinator, "Build two", { as: second, completionWake: "always" }),
        ),
        Story.turnStarts(second),
        Story.emit(Provider.assistantMessage(first, "ONE_BUILT")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(Provider.steerTurn, { threadId: coordinator }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.runs(coordinator, ["running", "queued"]),
        Story.emit(Provider.turnFailed(coordinator, failure)),

        Story.runs(root, ["completed"]),
        Story.projection(root, (p) => assert.equal(p.subagents[0]?.status, "running")),

        Story.emit(Provider.assistantMessage(second, "TWO_BUILT")),
        Story.emit(Provider.turnCompleted(second)),
        Story.turnStarts(root, new RegExp(failure.message)),
        Story.emit(Provider.turnCompleted(root)),
        Story.projection(root, (p) => {
          assert.equal(p.subagents[0]?.status, "failed");
          assert.include(p.subagents[0]?.result, "2 results");
        }),
        Story.reconcile("startup"),
        Story.runs(root, ["completed", "completed"]),
      );
    });
  }

  for (const [name, failure] of [
    ["a usage limit", limitReached],
    ["an ordinary error", { message: "Connection lost" }],
  ] as const) {
    it.effect(`a restart tells the parent of a child that ${name} stopped before it`, () => {
      const parent = Thread.ref("untold-parent");
      const child = Thread.ref("untold-child");
      let parentUnreadable = false;
      const untoldStory = Story.make({
        name: "delegated-untold",
        continueThreadsAfterServerUpdate: false,
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: Effect.fn("test.getThreadRecords")(
            function* (threadId, fields, filter) {
              if (parentUnreadable && filter?.subagentChildThreadIds !== undefined) {
                return yield* new ProjectionStore.ProjectionStoreReadError({ threadId });
              }
              return yield* store.getThreadRecords(threadId, fields, filter);
            },
          ),
        }),
      });
      return untoldStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.queue(child, "Check one more case")),
        Story.projection(parent, () => {
          parentUnreadable = true;
        }),
        Story.emit(Provider.turnFailed(child, failure)),
        Story.runs(parent, ["completed"]),
        Story.projection(parent, () => {
          parentUnreadable = false;
        }),

        Story.reconcile("startup"),
        Story.turnStarts(parent, new RegExp(failure.message)),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("1 minute"),
        Story.runs(parent, ["completed", "completed"]),
        Story.runs(child, ["failed", "queued:held"]),
      );
    });
  }

  it.effect("a turn sent after a refusal lets the held delegated starts go", () => {
    const parent = Thread.ref("held-parent");
    const child = Thread.ref("held-child");
    const refused = Thread.ref("held-refused");
    const before = Thread.ref("held-before");
    const after = Thread.ref("held-after");
    return noContinueStory(
      Story.runningTurn(parent, "Delegate the work"),
      Story.runningTurn(before, "Started before the limit"),
      Story.runningTurn(refused, "Runs into the limit"),
      Story.emit(
        Provider.turnFailed(refused, {
          message: "Request rejected (429)",
          class: "usage_limit",
          code: "usage_limit",
          resetInMs: 4 * 60 * 60_000,
        }),
      ),
      Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
      Story.advance("10 seconds"),
      Story.runs(child, ["starting"]),
      Story.projection(child, (p) => assert.isDefined(p.runs[0]?.limitedUntil)),

      // Sent before the refusal, so it says nothing about what the provider takes now.
      Story.emit(Provider.turnRunning(before, 100, 20)),
      Story.emit(Provider.turnCompleted(before)),
      // A local command completes without an answer from the model.
      Story.runningTurn(after, "/status"),
      Story.emit(Provider.turnCompleted(after)),
      Story.advance("10 seconds"),
      Story.runs(child, ["starting"]),

      Story.when(Thread.send(after, "Say hello")),
      Story.turnStarts(after),
      Story.emit(Provider.turnRunning(after, 100, 20)),
      Story.emit(Provider.turnCompleted(after)),
      Story.turnStarts(child),
      Story.projection(child, (p) => assert.isUndefined(p.runs[0]?.limitedUntil)),
    );
  });

  it.effect("a delegated child that fails to start reaches its parent after a failed read", () => {
    const parent = Thread.ref("terminal-retry-parent");
    const child = Thread.ref("terminal-retry-child");
    const childError = "Failed to initialize session: No space left on device";
    let failNextRead = false;
    const retryStory = Story.make({
      name: "delegated-terminal-retry",
      providers: { codex: { driver: "codex", scriptEnsureThread: true } },
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: Effect.fn("test.getThreadRecords")(function* (threadId, fields, filter) {
          if (failNextRead && filter?.subagentChildThreadIds !== undefined) {
            failNextRead = false;
            return yield* new ProjectionStore.ProjectionStoreReadError({ threadId });
          }
          return yield* store.getThreadRecords(threadId, fields, filter);
        }),
      }),
    });
    return retryStory(
      Story.when(Thread.create(parent), Thread.send(parent, "Delegate a review")),
      Story.call(Provider.ensureThread, { threadId: parent }),
      Story.succeed(Provider.ensureThread),
      Story.turnStarts(parent, "Delegate a review"),

      Story.when(
        Thread.delegate(parent, "Review the change", { as: child, completionWake: "always" }),
      ),
      Story.call(Provider.ensureThread, { threadId: child }),
      Story.projection(parent, () => {
        failNextRead = true;
      }),
      // Child startup attempts fail until retries exhaust, and the first parent lookup fails once.
      Story.fail(Provider.ensureThread, Provider.ensureThreadError(new Error(childError))),
      ...[1, 2, 4, 8].flatMap((seconds) => [
        Story.advance(`${seconds} seconds`),
        Story.call(Provider.ensureThread, { threadId: child }),
        Story.fail(Provider.ensureThread, Provider.ensureThreadError(new Error(childError))),
      ]),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("30 seconds"),

      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.isFalse(failNextRead, "the injected read failed once");
        const task = p.subagents[0];
        assert.isDefined(task);
        assert.equal(task.status, "failed");
        assert.equal(task.result, childError);
        assert.isTrue(
          p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
        );
      }),
    );
  });

  it.effect(
    "retries a delegated completion wake after backoff when the delivery run fails before its prompt lands",
    () => {
      const parent = Thread.ref("wake-retry-parent");
      const child = Thread.ref("wake-retry-child");
      const startStory = Story.make({ name: "delegated-wake-start-retry" });
      return startStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        // First wake run fails before the provider accepts the prompt.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(Provider.startTurn, Provider.startError("transient session busy")),

        // Still claimed (not falsely marked delivered) while waiting for backoff.
        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "claimed");
        }),

        // After 5s backoff, the retry wake starts and delivers the child result.
        Story.advance("5 seconds"),
        Story.turnStarts(parent, /CHECKS_PASSED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "failed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "stops retrying a delegated completion wake after the retry budget is exhausted",
    () => {
      const parent = Thread.ref("wake-retry-cap-parent");
      const child = Thread.ref("wake-retry-cap-child");
      const capStory = Story.make({ name: "delegated-wake-start-retry-cap" });
      return capStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        // Attempt 1 fails -> 5s backoff.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 1", { refusedBeforePrompt: true }),
        ),
        Story.advance("5 seconds"),

        // Attempt 2 fails -> 30s backoff.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 2", { refusedBeforePrompt: true }),
        ),
        Story.advance("30 seconds"),

        // Attempt 3 fails -> budget exhausted, no further retry.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 3", { refusedBeforePrompt: true }),
        ),
        Story.advance("10 minutes"),

        Story.runs(parent, ["completed", "failed", "failed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "does not retry a delegated completion wake that failed after the provider accepted its prompt",
    () => {
      const parent = Thread.ref("wake-delivered-fail-parent");
      const child = Thread.ref("wake-delivered-fail-child");
      const deliveredFailStory = Story.make({ name: "delegated-wake-delivered-fail" });
      return deliveredFailStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, /CHECKS_PASSED/),
        Story.emit(Provider.turnFailed(parent, { message: "mid-turn provider failure" })),
        Story.advance("1 minute"),

        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );
});
