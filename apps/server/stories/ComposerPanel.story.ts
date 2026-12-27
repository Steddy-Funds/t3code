import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  type OrchestrationV2ThreadProjection,
  type ThreadComposerPanelPage,
} from "@t3tools/contracts";
import { storedComposerPanel } from "@t3tools/shared/composerPanel";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const firstPanel: ThreadComposerPanelPage = {
  title: "Options",
  height: 220,
  page: { attachmentId: ChatAttachmentId.make("att-panel-first-html") },
};

const secondPanel: ThreadComposerPanelPage = {
  title: "Updated options",
  height: 260,
  page: { attachmentId: ChatAttachmentId.make("att-panel-second-html") },
};

const offeredNow = ({ thread, runs }: OrchestrationV2ThreadProjection) =>
  storedComposerPanel(thread, runs)?.panel ?? null;

describe("Spec: Composer Panel", () => {
  it.effect("keeps a panel across turn completion and replaces or clears it while running", () => {
    const story = Story.make({ name: "composer-panel-lifecycle" });
    const t1 = Thread.ref("composer-panel-lifecycle");
    return story(
      Story.runningTurn(t1, "review"),
      Story.when(Thread.offerPanel(t1, firstPanel)),
      Story.projection(t1, (p) => assert.deepEqual(offeredNow(p), firstPanel)),
      Story.when(Thread.offerPanel(t1, secondPanel)),
      Story.projection(t1, (p) => assert.deepEqual(offeredNow(p), secondPanel)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.reconcile("startup"),
      Story.projection(t1, (p) => assert.deepEqual(offeredNow(p), secondPanel)),
      Story.when(Thread.offerPanel(t1, null)),
      Story.rejected("OrchestratorDispatchError", /while the turn runs/),
    );
  });

  it.effect("clears a panel explicitly while the turn runs", () => {
    const story = Story.make({ name: "composer-panel-clear" });
    const t1 = Thread.ref("composer-panel-clear");
    return story(
      Story.runningTurn(t1, "review"),
      Story.when(Thread.offerPanel(t1, firstPanel)),
      Story.when(Thread.offerPanel(t1, null)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, (p) => {
        assert.isNull(offeredNow(p));
        assert.isNull(p.thread.composerPanel);
      }),
    );
  });

  it.effect.each([
    ["the user sends a message", "Something else", {}],
    [
      "another agent's message starts a turn",
      "News",
      { createdBy: "agent", creationSource: "server" },
    ],
  ] as const)("takes the panel away once %s", ([what, text, options]) => {
    const story = Story.make({ name: "composer-panel-gone" });
    const t1 = Thread.ref("composer-panel-gone");
    return story(
      Story.runningTurn(t1, "review"),
      Story.when(Thread.offerPanel(t1, firstPanel)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, text, options)),
      Story.turnStarts(t1, text),
      Story.projection(t1, (p) => {
        assert.isNull(offeredNow(p), what);
        assert.isNull(p.thread.composerPanel, what);
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.offerPanel(t1, firstPanel)),
      Story.rejected("OrchestratorDispatchError", /while the turn runs/),
    );
  });

  it.effect("keeps the running turn's panel until a queued agent message starts its turn", () => {
    const story = Story.make({ name: "composer-panel-queued-agent" });
    const t1 = Thread.ref("composer-panel-queued-agent");
    return story(
      Story.runningTurn(t1, "review"),
      Story.when(Thread.offerPanel(t1, firstPanel)),
      Story.when(
        Thread.queue(t1, "Agent follow-up", { createdBy: "agent", creationSource: "server" }),
      ),
      Story.projection(t1, (p) => assert.deepEqual(offeredNow(p), firstPanel)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "Agent follow-up"),
      Story.projection(t1, (p) => {
        assert.isNull(offeredNow(p));
        assert.isNull(p.thread.composerPanel);
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });
});
