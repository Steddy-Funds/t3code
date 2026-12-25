import { assert, describe, it } from "@effect/vitest";
import type { GatewayKeyName, ThreadId } from "@t3tools/contracts";

import * as Effect from "effect/Effect";

import type { RefusalCause } from "../src/gatewayBudget/GatewayKeyBudget.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const MINUTE_MS = 60_000;
const refused = {
  message: "You've hit your usage limit.",
  class: "usage_limit",
  resetInMs: 30 * MINUTE_MS,
} as const;
const ourBudget: RefusalCause = { by: "keyBudget", opensAt: 30 * MINUTE_MS };
const byAgent = { createdBy: "agent", creationSource: "mcp" } as const;

const chat = Thread.ref("keys-chat");
const child = Thread.ref("keys-child");

const keyStory = (
  name: string,
  {
    isBusy = () => false,
    managingThreadId,
  }: { isBusy?: () => boolean; managingThreadId?: ThreadId } = {},
) =>
  Story.make({
    name,
    continueThreadsAfterServerUpdate: false,
    gatewayCause: () => ourBudget,
    gatewayKeys: managingThreadId === undefined ? {} : { managingThreadId },
    providers: {
      codex: {
        capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
        hasPendingBackgroundWork: Effect.sync(isBusy),
      },
    },
  });

const keysOfRuns = (threadId: ThreadId, keys: ReadonlyArray<GatewayKeyName>) =>
  Story.projection(threadId, ({ runs }) =>
    assert.deepEqual(
      runs.map(({ gatewayKey }) => gatewayKey ?? "own"),
      keys,
    ),
  );

const namedAsTheyStart = (threadId: ThreadId, keys: ReadonlyArray<GatewayKeyName>) =>
  Story.events(threadId, (events) => {
    const first = new Map<string, GatewayKeyName>();
    for (const event of events)
      if (
        (event.type === "run.created" || event.type === "run.updated") &&
        event.payload.status === "starting" &&
        !first.has(event.payload.id)
      )
        first.set(event.payload.id, event.payload.gatewayKey ?? "own");
    assert.deepEqual([...first.values()], keys);
  });

const agentsTurn = (threadId: ThreadId) => [
  Story.when(Thread.create(threadId, byAgent)),
  Story.when(Thread.send(threadId, "Do the work", byAgent)),
  ...Story.turnStarts(threadId, /Do the work/),
];

describe("Spec: the gateway key of a thread", () => {
  it.effect("changes at the user's first message, which runs at once in a paused thread", () =>
    keyStory("keys-paused")(
      ...agentsTurn(chat),
      Story.emit(Provider.turnFailed(chat, refused)),
      keysOfRuns(chat, ["own"]),
      Story.when(Thread.send(chat, "From a person")),
      Story.turnStarts(chat, "From a person"),
      Story.emit(Provider.turnCompleted(chat)),
      keysOfRuns(chat, ["own", "user"]),
      Story.when(Thread.send(chat, "From an agent", byAgent)),
      Story.turnStarts(chat, /From an agent/),
      keysOfRuns(chat, ["own", "user", "user"]),
      namedAsTheyStart(chat, ["own", "user", "user"]),
    ),
  );

  it.effect(
    "lets a user's message that waited in the queue start when the budget stops the turn",
    () =>
      keyStory("keys-queued")(
        ...agentsTurn(chat),
        Story.when(Thread.queue(chat, "From a person")),
        Story.emit(Provider.turnFailed(chat, refused)),
        Story.turnStarts(chat, "From a person"),
        Story.emit(Provider.turnCompleted(chat)),
        keysOfRuns(chat, ["own", "user"]),
        namedAsTheyStart(chat, ["own", "user"]),
      ),
  );

  it.effect("stays while work runs in the background, and changes at the next turn without", () => {
    let isBusy = true;
    return keyStory("keys-busy", { isBusy: () => isBusy })(
      ...agentsTurn(chat),
      Story.emit(Provider.turnCompleted(chat)),
      Story.when(Thread.send(chat, "From a person")),
      Story.turnStarts(chat, "From a person"),
      Story.emit(Provider.turnCompleted(chat)),
      Story.projection(chat, () => {
        isBusy = false;
      }),
      Story.when(Thread.send(chat, "One more")),
      Story.turnStarts(chat, "One more"),
      Story.emit(Provider.turnCompleted(chat)),
      keysOfRuns(chat, ["own", "own", "user"]),
    );
  });

  it.effect.each([
    [true, "own"],
    [false, "user"],
  ] as const)(
    "after the user restarts an agent's turn, with work behind it: %s, is %s",
    ([isBusy, key]) =>
      keyStory("keys-restart", { isBusy: () => isBusy })(
        ...agentsTurn(chat),
        Story.when(Thread.restart(chat, "From a person")),
        ...Story.turnInterrupts(chat),
        ...Story.turnStarts(chat, "From a person"),
        keysOfRuns(chat, [key]),
      ),
  );

  it.effect(
    "holds the user's queue behind work on a closed key, and starts it when the work ends",
    () => {
      let isBusy = true;
      return keyStory("keys-busy-queue", { isBusy: () => isBusy })(
        ...agentsTurn(chat),
        Story.when(Thread.queue(chat, "First from a person")),
        Story.when(Thread.queue(chat, "Second from a person")),
        Story.emit(Provider.turnFailed(chat, refused)),
        Story.runs(chat, ["failed", "queued", "queued"]),
        Story.projection(chat, () => {
          isBusy = false;
        }),
        Story.advance("6 seconds"),
        Story.runTurns((threadId) => [Provider.turnCompleted(threadId)]),
        keysOfRuns(chat, ["own", "user", "user"]),
        Story.runs(chat, ["failed", "completed", "completed"]),
      );
    },
  );

  it.effect("is spare for a child of the managing thread, whoever writes in it", () =>
    keyStory("keys-spare", { managingThreadId: chat })(
      ...agentsTurn(chat),
      Story.when(Thread.delegate(chat, "Do the long work", { as: child })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(chat)),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(chat),
      Story.emit(Provider.turnCompleted(chat)),
      Story.when(Thread.send(child, "From a person")),
      Story.turnStarts(child, "From a person"),
      Story.projection(child, ({ thread }) => assert.equal(thread.gatewayKey, "spare")),
      keysOfRuns(child, ["spare", "spare"]),
      keysOfRuns(chat, ["user", "user"]),
    ),
  );
});
