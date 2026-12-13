import { describe, expect, it } from "@effect/vitest";
import type { NodePowerInput, NodePowerStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";

import * as NodePower from "./NodePower.ts";

const fleet = (
  state: "awake" | "asleep" | "waking",
  capped = false,
  held = false,
): NodePowerStatus => ({
  nodes: [{ slot: "aws-w1", state, held }],
  capUsd: 100,
  spentUsd: capped ? 100 : 25,
  capped,
});

const fake = (status: unknown, calls: NodePowerInput[], response: unknown = { ok: true }) =>
  NodePower.layer.pipe(
    Layer.provide(
      Layer.succeed(NodePower.Orch, {
        run: (input) =>
          Effect.sync(() => {
            if (!input) return status;
            calls.push(input);
            return response;
          }),
      }),
    ),
  );

describe("Node power", () => {
  it.effect(
    "backs off after unavailable and resumes the ordinary poll when the hub recovers",
    () => {
      let polls = 0;
      const orch = Layer.succeed(NodePower.Orch, {
        run: () => Effect.sync(() => (++polls === 1 ? { unavailable: true } : fleet("awake"))),
      });
      return Effect.gen(function* () {
        yield* NodePower.NodePower;
        yield* TestClock.adjust("30 seconds");
        expect(polls).toBe(1);
        yield* TestClock.adjust("90 seconds");
        expect(polls).toBe(2);
        yield* TestClock.adjust("30 seconds");
        expect(polls).toBe(3);
      }).pipe(Effect.provide(NodePower.layer.pipe(Layer.provide(orch))));
    },
  );

  it.effect("permits confirmation when the worker link cannot list threads", () =>
    Effect.gen(function* () {
      const service = yield* NodePower.NodePower;
      expect(yield* service.command({ action: "preview", slot: "aws-w1" })).toEqual({
        threadsUnavailable: true,
      });
    }).pipe(Effect.provide(fake(fleet("awake"), [], { threadsUnavailable: true }))),
  );

  it.effect.each([
    ["wake", fleet("asleep")],
    ["sleep", fleet("awake")],
    ["sleep", fleet("waking")],
    ["preview", fleet("waking")],
  ] as const)("passes a valid %s to orch", ([action, status]) => {
    const calls: NodePowerInput[] = [];
    return Effect.gen(function* () {
      const service = yield* NodePower.NodePower;
      const input = { action, slot: "aws-w1" };
      expect(yield* service.command(input)).toEqual({ ok: true });
      expect(calls).toEqual([input]);
    }).pipe(Effect.provide(fake(status, calls)));
  });

  it.effect.each([
    ["orch missing", { unavailable: true }],
    ["malformed reply", {}],
    ["cap reached", fleet("asleep", true)],
    ["outside zero", fleet("asleep", false, true)],
    ["state changed", fleet("awake")],
  ] as const)("refuses to wake when %s", ([, status]) => {
    const calls: NodePowerInput[] = [];
    return Effect.gen(function* () {
      const service = yield* NodePower.NodePower;
      expect(yield* service.command({ action: "wake", slot: "aws-w1" })).toHaveProperty("error");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(fake(status, calls)));
  });

  it.effect("returns the worker's threads without requesting a drain", () => {
    const calls: NodePowerInput[] = [];
    const response = { threads: ["Compile", "Verify"] };
    return Effect.gen(function* () {
      const service = yield* NodePower.NodePower;
      expect(yield* service.command({ action: "preview", slot: "aws-w1" })).toEqual(response);
      expect(calls.map((call) => call.action)).toEqual(["preview"]);
    }).pipe(Effect.provide(fake(fleet("awake"), calls, response)));
  });

  it.effect("relays an orch refusal and rejects an unknown slot", () => {
    const calls: NodePowerInput[] = [];
    const refusal = { error: "A job is running." };
    return Effect.gen(function* () {
      const service = yield* NodePower.NodePower;
      expect(yield* service.command({ action: "sleep", slot: "aws-w2" })).toHaveProperty("error");
      expect(calls).toEqual([]);
      expect(yield* service.command({ action: "sleep", slot: "aws-w1" })).toEqual(refusal);
    }).pipe(Effect.provide(fake(fleet("awake"), calls, refusal)));
  });
});
