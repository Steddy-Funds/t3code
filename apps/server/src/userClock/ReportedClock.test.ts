import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type UserClock as Clock,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ReportedClock from "./ReportedClock.ts";
import * as UserClock from "./UserClock.ts";

const user = { scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] };
const onlooker = { scopes: [AuthOrchestrationReadScope] };

const newYork: Clock = { timeZone: "America/New_York", hour12: true };
const london: Clock = { timeZone: "Europe/London", hour12: false };
const tokyo: Clock = { timeZone: "Asia/Tokyo", hour12: false };

const testServer = (
  name: string,
  test: (server: ReportedClock.ReportedClock["Service"]) => Effect.Effect<void>,
) =>
  it.effect(name, () =>
    ReportedClock.make.pipe(Effect.flatMap(test), Effect.provide(SqlitePersistence.layerMemory)),
  );

testServer("is the clock of the device that connected last until the user types", (server) =>
  Effect.gen(function* () {
    expect(yield* server.current).toBeNull();
    const laptop = yield* server.connect(user);
    const phone = yield* server.connect(user);
    yield* laptop.shows("laptop", newYork);
    yield* phone.shows("phone", london);
    expect(yield* server.current).toEqual(london);

    yield* laptop.shows("laptop", newYork);
    expect(yield* server.current).toEqual(london);
  }),
);

testServer("is the clock of the device the user typed on last", (server) =>
  Effect.gen(function* () {
    const laptop = yield* server.connect(user);
    const phone = yield* server.connect(user);
    yield* laptop.shows("laptop", newYork);
    yield* phone.shows("phone", london);

    yield* laptop.typedOn;
    expect(yield* server.current).toEqual(newYork);
    yield* phone.shows("phone", tokyo);
    yield* (yield* server.connect(user)).shows("tablet", tokyo);
    expect(yield* server.current).toEqual(newYork);

    yield* phone.typedOn;
    expect(yield* server.current).toEqual(tokyo);
  }),
);

testServer("follows the user's device to another zone and format while it is connected", (server) =>
  Effect.gen(function* () {
    const laptop = yield* server.connect(user);
    yield* laptop.shows("laptop", newYork);
    yield* laptop.typedOn;
    yield* laptop.shows("laptop", london);
    expect(yield* server.current).toEqual(london);
    yield* laptop.shows("laptop", { ...london, hour12: true });
    expect(yield* server.current).toEqual({ ...london, hour12: true });
  }),
);

testServer("counts what was typed before the device said which clock it shows", (server) =>
  Effect.gen(function* () {
    const laptop = yield* server.connect(user);
    yield* laptop.shows("laptop", newYork);
    yield* laptop.typedOn;
    const phone = yield* server.connect(user);
    yield* phone.typedOn;
    expect(yield* server.current).toEqual(newYork);
    yield* phone.shows("phone", tokyo);
    expect(yield* server.current).toEqual(tokyo);
  }),
);

testServer("stays with the device typed on last when another one reports late", (server) =>
  Effect.gen(function* () {
    const laptop = yield* server.connect(user);
    yield* laptop.shows("laptop", newYork);
    const phone = yield* server.connect(user);
    yield* phone.typedOn;
    yield* laptop.typedOn;
    yield* phone.shows("phone", tokyo);
    expect(yield* server.current).toEqual(newYork);

    const tablet = yield* server.connect(user);
    yield* tablet.typedOn;
    yield* (yield* server.connect(user)).typedOn;
    yield* tablet.shows("tablet", london);
    expect(yield* server.current).toEqual(london);
  }),
);

testServer(
  "leaves the clock alone for an older client and for a session that only reads",
  (server) =>
    Effect.gen(function* () {
      const watching = yield* server.connect(onlooker);
      yield* watching.shows("watching", tokyo);
      yield* watching.typedOn;
      expect(yield* server.current).toBeNull();

      const laptop = yield* server.connect(user);
      yield* laptop.shows("laptop", newYork);
      const older = yield* server.connect(user);
      yield* older.shows("older", undefined);
      yield* older.typedOn;
      yield* watching.shows("watching", london);
      yield* watching.typedOn;
      expect(yield* server.current).toEqual(newYork);
    }),
);

it.effect("knows the user's device again after a restart", () =>
  Effect.gen(function* () {
    const before = yield* ReportedClock.make;
    const laptop = yield* before.connect(user);
    yield* laptop.shows("laptop", newYork);
    yield* laptop.typedOn;

    const after = yield* ReportedClock.make;
    expect(yield* after.current).toEqual(newYork);
    yield* (yield* after.connect(user)).shows("phone", tokyo);
    expect(yield* after.current).toEqual(newYork);
    yield* (yield* after.connect(user)).shows("laptop", london);
    expect(yield* after.current).toEqual(london);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

testServer("knows no clock while the user's device names a zone nobody knows", (server) =>
  Effect.gen(function* () {
    const clock = UserClock.make(server.current);
    const laptop = yield* server.connect(user);
    yield* laptop.shows("laptop", { timeZone: "Mars/Olympus_Mons", hour12: false });
    expect(yield* clock.current).toBeNull();
    const refusal = yield* clock.at("23:59").pipe(Effect.result);
    expect(refusal).toMatchObject({ failure: { _tag: "UserClockUnknownError" } });
    yield* laptop.shows("laptop", newYork);
    expect(yield* clock.current).toEqual(newYork);
  }),
);
