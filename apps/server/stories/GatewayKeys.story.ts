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
    ...gatewayKeys
  }: {
    isBusy?: () => boolean;
    areReadable?: () => boolean;
    managingThreadId?: ThreadId;
  } = {},
) =>
  Story.make({
    name,
    continueThreadsAfterServerUpdate: false,
    gatewayCause: () => ourBudget,
    gatewayKeys,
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

  it.effect("keeps the user's threads going while the agents' closed budget holds a start", () => {
    const held = Thread.ref("keys-held");
    const theirs = Thread.ref("keys-theirs");
    return keyStory("keys-closed")(
      ...agentsTurn(chat),
      Story.emit(Provider.turnFailed(chat, refused)),
      Story.advance("1 second"),
      Story.when(Thread.create(held, byAgent)),
      Story.when(Thread.send(held, "More work", byAgent)),
      Story.runs(held, ["starting"]),
      ...Story.runningTurn(theirs, "From a person"),
      Story.emit(Provider.turnCompleted(theirs)),
      Story.advance("5 minutes"),
      Story.runs(held, ["starting"]),
      Story.projection(held, ({ runs }) => assert.isTrue(runs[0]?.limitedByBudget)),
      Story.when(Thread.queue(held, "From a person")),
      Story.turnStarts(held, "From a person"),
      Story.emit(Provider.turnCompleted(held)),
      Story.turnStarts(held, /More work/),
      Story.emit(Provider.turnCompleted(held)),
      keysOfRuns(held, ["user", "user"]),
      keysOfRuns(theirs, ["user"]),
    );
  });

  it.effect(
    "tells the user's thread that its agent is paused, though both use the same model",
    () =>
      keyStory("keys-pause-told")(
        Story.when(Thread.create(chat)),
        Story.when(Thread.send(chat, "Delegate the work")),
        Story.turnStarts(chat, "Delegate the work"),
        Story.when(
          Thread.delegate(chat, "Do the long work", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(chat)),
        Story.emit(Provider.turnFailed(child, refused)),
        Story.advance("5 seconds"),
        Story.turnStarts(chat, /is paused/),
        keysOfRuns(child, ["own"]),
        keysOfRuns(chat, ["user", "user"]),
      ),
  );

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

  it.effect("is the one a turn really ran on, also once the user's can't be read any more", () => {
    let areReadable = true;
    return keyStory("keys-unreadable", { isBusy: () => true, areReadable: () => areReadable })(
      Story.when(Thread.create(chat)),
      Story.when(Thread.send(chat, "From a person")),
      Story.turnStarts(chat, "From a person"),
      Story.emit(Provider.turnCompleted(chat)),
      Story.projection(chat, () => {
        areReadable = false;
      }),
      Story.advance("6 seconds"),
      Story.when(Thread.send(chat, "One more")),
      Story.turnStarts(chat, "One more"),
      Story.emit(Provider.turnCompleted(chat)),
      keysOfRuns(chat, ["user", "own"]),
    );
  });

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
