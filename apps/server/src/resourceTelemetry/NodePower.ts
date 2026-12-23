// oxlint-disable effecttsgo/node-builtin-import -- orch verifies that the server itself is its direct parent.
import * as NodeChildProcess from "node:child_process";
import {
  isUnknownUnionMember,
  type MachineStatusSnapshot,
  type NodePowerInput,
  NodePowerResult,
  NodePowerStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

// Only a missing binary or an older CLI is permanent. A failed hub identity check can recover.
const unsupported = Symbol("unsupported");
const decodeReply = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const failed = { error: "Could not read the orch allocator." };
const isStatus = Schema.is(NodePowerStatus);
const isResult = Schema.is(NodePowerResult);
const isUnavailable = Schema.is(Schema.Struct({ unavailable: Schema.Literal(true) }));

export class Orch extends Context.Service<
  Orch,
  {
    readonly run: (input?: NodePowerInput) => Effect.Effect<unknown>;
  }
>()("t3/resourceTelemetry/NodePower/Orch") {}

const run = Effect.fn("Orch.run")(function* (input?: NodePowerInput) {
  const args = input ? [input.action, input.slot] : ["status"];
  return yield* Effect.callback<unknown>((resume, signal) => {
    NodeChildProcess.execFile(
      "orch",
      ["host", "_t3-power", ...args],
      {
        signal,
        timeout: 60_000,
        maxBuffer: 512 * 1024,
      },
      (error, stdout) => {
        if (error) {
          resume(
            Effect.succeed(error.code === "ENOENT" || error.code === 2 ? unsupported : failed),
          );
          return;
        }
        resume(Effect.succeed(Option.getOrElse(decodeReply(stdout), () => failed)));
      },
    );
  });
});

export class NodePower extends Context.Service<
  NodePower,
  {
    readonly withStatus: (
      stream: Stream.Stream<MachineStatusSnapshot>,
    ) => Stream.Stream<MachineStatusSnapshot>;
    readonly command: (input: NodePowerInput) => Effect.Effect<NodePowerResult>;
  }
>()("t3/resourceTelemetry/NodePower") {}

const make = Effect.gen(function* () {
  const orch = yield* Orch;
  const scope = yield* Effect.scope;
  const latest = yield* SubscriptionRef.make<NodePowerStatus | undefined>(undefined);
  const lock = yield* Semaphore.make(1);
  const refresh = Effect.fn("NodePower.refresh")(function* () {
    const result = yield* orch.run();
    const next =
      result === unsupported || isUnavailable(result)
        ? undefined
        : isStatus(result)
          ? result
          : failed;
    yield* SubscriptionRef.set(latest, next);
    return result === unsupported ? unsupported : next;
  }, lock.withPermits(1));
  yield* Effect.gen(function* () {
    while (true) {
      const status = yield* refresh();
      if (status === unsupported) return;
      yield* Effect.sleep(status === undefined ? "2 minutes" : "30 seconds");
    }
  }).pipe(Effect.forkScoped);

  const change = Effect.fn("NodePower.change")(function* (input: NodePowerInput) {
    const status = yield* refresh();
    if (!status || status === unsupported || isUnknownUnionMember(status))
      return { error: "Node power is unavailable." };
    if ("error" in status) return status;
    const node = status.nodes.find((item) => item.slot === input.slot);
    const wake = input.action === "wake";
    if (
      !node ||
      (wake ? node.state !== "asleep" : node.state !== "awake" && node.state !== "waking")
    )
      return { error: "Node state changed. Check the current state." };
    if (wake && (status.capped || node.held))
      return { error: "The budget guard has blocked this wake." };
    const result = yield* orch.run(input);
    if (input.action !== "preview") yield* refresh();
    return isResult(result) && !isUnknownUnionMember(result)
      ? result
      : { error: "Orch did not confirm the operation." };
  });
  // Keep the handoff to the allocator alive if the initiating client disconnects.
  const command = Effect.fn("NodePower.command")(function* (input: NodePowerInput) {
    return yield* change(input).pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join));
  });
  const status = SubscriptionRef.changes(latest).pipe(Stream.changes);
  return NodePower.of({
    command,
    withStatus: (stream) =>
      Stream.zipLatestWith(stream, status, (snapshot, nodePower) =>
        nodePower === undefined ? snapshot : { ...snapshot, nodePower },
      ),
  });
});

export const layer = Layer.effect(NodePower, make);
export const layerLive = layer.pipe(Layer.provide(Layer.succeed(Orch, { run })));
