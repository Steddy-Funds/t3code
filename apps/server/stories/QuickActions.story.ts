import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  type ComposerAction,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { storedQuickActions } from "@t3tools/shared/quickActions";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const merge: ComposerAction = { id: "merge", label: "Merge it", says: "Yes, merge the change." };
const wait: ComposerAction = { id: "wait", label: "Wait" };
const offer = [merge, wait];

const offeredNow = ({ thread, runs }: OrchestrationV2ThreadProjection) =>
  storedQuickActions(thread, runs)?.actions ?? null;

const userTexts = ({ messages }: OrchestrationV2ThreadProjection) =>
  messages.filter((message) => message.role === "user").map((message) => message.text);

describe("Spec: Quick Actions", () => {
  it.effect("sends a click once as the user's message, with what they had typed", () => {
    const story = Story.make({ name: "quick-action-click" });
    const t1 = Thread.ref("quick-action-click");
    const commandId = CommandId.make("command:click");
    const sent = "Yes, merge the change.\n\nAfter lunch.";
    return story(
      Story.runningTurn(t1, "review"),
      Story.when(Thread.offerActions(t1, offer)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.reconcile("startup"),
      Story.projection(t1, (p) => assert.deepEqual(offeredNow(p), offer)),

      Story.when(Thread.clickAction(t1, merge, { offer, typed: "After lunch.", commandId })),
      Story.turnStarts(t1, sent),
      Story.projection(t1, (p) => {
        assert.isNull(offeredNow(p));
        const message = p.messages.find((candidate) => candidate.text === sent);
        assert.equal(message?.createdBy, "user");
        assert.deepEqual(message?.context?.quickAction, merge);
        assert.equal(message?.context?.typedLength, "After lunch.".length);
      }),

      Story.when(Thread.clickAction(t1, merge, { offer, typed: "After lunch.", commandId })),
      Story.when(Thread.clickAction(t1, merge, { offer })),
      Story.rejected("OrchestratorQuickActionNotOfferedError"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
      Story.projection(t1, (p) => assert.deepEqual(userTexts(p), ["review", sent])),
    );
  });

  it.effect(
    "sends nothing for a click on an earlier offer, also when the agent offers the same words again",
    () => {
      const story = Story.make({ name: "quick-action-replaced" });
      const t1 = Thread.ref("quick-action-replaced");
      const replaced = offer.map((action) => ({ ...action, id: `${action.id}:again` }));
      return story(
        Story.runningTurn(t1, "review"),
        Story.when(Thread.offerActions(t1, offer), Thread.offerActions(t1, replaced)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.clickAction(t1, merge, { offer })),
        Story.rejected("OrchestratorQuickActionNotOfferedError"),
        Story.runs(t1, ["completed"]),
        Story.projection(t1, (p) => assert.deepEqual(offeredNow(p), replaced)),
        Story.when(Thread.clickAction(t1, replaced[0]!, { offer: replaced })),
        Story.turnStarts(t1, "Yes, merge the change."),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );

  it.effect("keeps what a click approved when the turn ends before the agent reads it", () => {
    const story = Story.make({ name: "quick-action-unread" });
    const t1 = Thread.ref("quick-action-unread");
    return story(
      Story.runningTurn(t1, "review"),
      Story.when(Thread.offerActions(t1, offer)),
      Story.when(Thread.clickAction(t1, merge, { offer, steers: true })),
      Story.call(Provider.steerTurn, { threadId: t1, text: "Yes, merge the change." }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
      Story.turnStarts(t1, "Yes, merge the change."),
      Story.projection(t1, ({ messages }) =>
        assert.deepEqual(
          messages.flatMap((message) => message.context?.quickAction ?? []),
          [merge],
        ),
      ),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });

  it.effect.each([
    ["the user sends a message", "Something else", {}],
    [
      "another agent's message starts a turn",
      "News",
      { createdBy: "agent", creationSource: "server" },
    ],
  ] as const)("takes the actions away once %s", ([what, text, options]) => {
    const story = Story.make({ name: "quick-action-gone" });
    const t1 = Thread.ref("quick-action-gone");
    return story(
      Story.runningTurn(t1, "review"),
      Story.when(Thread.offerActions(t1, offer)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, text, options)),
      Story.turnStarts(t1, text),
      Story.projection(t1, (p) => assert.isNull(offeredNow(p), what)),
      Story.when(Thread.clickAction(t1, merge, { offer })),
      Story.rejected("OrchestratorQuickActionNotOfferedError"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.offerActions(t1, offer)),
      Story.rejected("OrchestratorDispatchError", /while the turn runs/),
    );
  });
});
