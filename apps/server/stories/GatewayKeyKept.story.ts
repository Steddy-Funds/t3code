import { assert, describe, it } from "@effect/vitest";
import type { GatewayKeyName } from "@t3tools/contracts";
import { gatewayKeyDigest } from "@t3tools/provider-core/server/ProviderAdapter";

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
const chat = Thread.ref("kept-key-chat");

const keptStory = (
  name: string,
  isKept: () => boolean,
  gatewayCause: (instanceId: string) => RefusalCause = () => ourBudget,
) =>
  Story.make({
    name,
    continueThreadsAfterServerUpdate: false,
    gatewayCause,
    gatewayKeys: {},
    providers: {
      codex: {
        takeGatewayKey: ({ runtimePolicy }) =>
          Effect.sync(() => (isKept() ? "the old key" : gatewayKeyDigest(runtimePolicy))),
      },
    },
  });

const keysOfRuns = (keys: ReadonlyArray<GatewayKeyName>) =>
  Story.projection(chat, ({ runs }) =>
    assert.deepEqual(
      runs.map(({ gatewayKey }) => gatewayKey ?? "own"),
      keys,
    ),
  );

const setKept = (change: () => void) => Story.projection(chat, change);

const agentsTurn = [
  Story.when(Thread.create(chat, byAgent)),
  Story.when(Thread.send(chat, "Do the work", byAgent)),
  ...Story.turnStarts(chat, /Do the work/),
  Story.emit(Provider.turnCompleted(chat)),
];

describe("Spec: a turn whose session kept its old gateway key", () => {
  it.effect("has that key's name before it ends, and the next turn the new one's", () => {
    let isKept = false;
    return keptStory("kept-key-named", () => isKept)(
      ...agentsTurn,
      setKept(() => {
        isKept = true;
      }),
      Story.when(Thread.send(chat, "From a person")),
      Story.turnStarts(chat, "From a person"),
      keysOfRuns(["own", "own"]),
      Story.emit(Provider.turnCompleted(chat)),
      setKept(() => {
        isKept = false;
      }),
      Story.when(Thread.send(chat, "One more")),
      Story.turnStarts(chat, "One more"),
      Story.emit(Provider.turnCompleted(chat)),
      keysOfRuns(["own", "own", "user"]),
      Story.projection(chat, ({ runs }) =>
        assert.deepEqual(
          runs.map(({ keptGatewayKey }) => keptGatewayKey),
          [undefined, true, undefined],
        ),
      ),
    );
  });

  it.effect(
    "is known as stopped by the agents' budget, and the user's threads go on starting",
    () => {
      let isKept = false;
      const theirs = Thread.ref("kept-key-theirs");
      return keptStory(
        "kept-key-refused",
        () => isKept,
        (instanceId) => (instanceId === "codex" ? ourBudget : { by: "unknown" }),
      )(
        ...agentsTurn,
        setKept(() => {
          isKept = true;
        }),
        Story.when(Thread.send(chat, "From a person")),
        Story.turnStarts(chat, "From a person"),
        Story.emit(Provider.turnFailed(chat, refused)),
        setKept(() => {
          isKept = false;
        }),
        Story.projection(chat, ({ turnItems }) =>
          assert.deepEqual(
            turnItems.flatMap((item) => (item.type === "error" ? [item.failure?.outage] : [])),
            ["key_budget"],
          ),
        ),
        ...Story.runningTurn(theirs, "In another thread of the user's"),
        Story.emit(Provider.turnCompleted(theirs)),
        Story.when(Thread.send(chat, "One more")),
        Story.turnStarts(chat, "One more"),
        Story.emit(Provider.turnCompleted(chat)),
        keysOfRuns(["own", "own", "user"]),
      );
    },
  );

  it.effect("counts alone when the one before it was answered on the old key too", () => {
    let isKept = false;
    return keptStory("kept-key-answered-before", () => isKept)(
      ...agentsTurn,
      setKept(() => {
        isKept = true;
      }),
      Story.when(Thread.send(chat, "Answered on the old key")),
      Story.turnStarts(chat, "Answered on the old key"),
      Story.emit(Provider.turnCompleted(chat)),
      Story.when(Thread.send(chat, "Refused on it")),
      Story.turnStarts(chat, "Refused on it"),
      Story.when(Thread.queue(chat, "Waiting")),
      Story.emit(Provider.turnFailed(chat, refused)),
      setKept(() => {
        isKept = false;
      }),
      Story.advance("61 seconds"),
      Story.turnStarts(chat, "Waiting"),
      Story.emit(Provider.turnCompleted(chat)),
      keysOfRuns(["own", "own", "own", "user"]),
    );
  });

  it.effect.each([
    [
      "all of it once the session is free",
      false,
      ["completed", "failed", "completed", "completed"],
      ["own", "own", "user", "user"],
    ],
    [
      "one line while it isn't, and then none before the budget opens",
      true,
      ["completed", "failed", "failed", "queued"],
      ["own", "own", "own"],
    ],
  ] as const)(
    "holds the user's queue for a minute when the old key's budget refuses it, then starts %s",
    ([, staysKept, statuses, keys]) => {
      let isKept = false;
      return keptStory(`kept-key-queue-${staysKept}`, () => isKept)(
        ...agentsTurn,
        setKept(() => {
          isKept = true;
        }),
        Story.when(Thread.send(chat, "First from a person")),
        Story.turnStarts(chat, "First from a person"),
        Story.when(Thread.queue(chat, "Second from a person")),
        Story.when(Thread.queue(chat, "Third from a person")),
        Story.emit(Provider.turnFailed(chat, refused)),
        setKept(() => {
          isKept = staysKept;
        }),
        Story.advance("50 seconds"),
        Story.runs(chat, ["completed", "failed", "queued", "queued"]),
        Story.advance("11 seconds"),
        Story.turnStarts(chat, "Second from a person"),
        Story.emit(staysKept ? Provider.turnFailed(chat, refused) : Provider.turnCompleted(chat)),
        ...(staysKept
          ? [
              Story.advance("10 minutes"),
              Story.when(Thread.resumeQueue(chat)),
              Story.rejected("OrchestratorDispatchError", /Continue the limited thread/),
            ]
          : [
              Story.turnStarts(chat, "Third from a person"),
              Story.emit(Provider.turnCompleted(chat)),
            ]),
        Story.runs(chat, statuses),
        Story.projection(chat, ({ runs }) =>
          assert.deepEqual(
            runs.filter(({ status }) => status !== "queued").map((run) => run.gatewayKey ?? "own"),
            [...keys],
          ),
        ),
      );
    },
  );
});
