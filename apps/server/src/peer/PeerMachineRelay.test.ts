import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type LinkedMachineFrame,
  type LinkedMachineReadError,
  LinkedMachineStatus,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Tool, Toolkit } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMachineRelay from "./PeerMachineRelay.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const box = descriptorOf("environment-box", "Box", { machineResources: true });

const status: LinkedMachineStatus = {
  verdict: "stressed",
  reason: { rule: "load", value: 3.2, threshold: 2, heldForMs: 60_000 },
  sampleAgeMs: 1200,
  totals: {
    cpuUtilization: 0.81,
    cpuCount: 4,
    load: { one: 3.4, five: 3.2, fifteen: 2.1 },
    memoryTotalBytes: 16_000_000_000,
    memoryAvailableBytes: 4_000_000_000,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    memoryPressure: null,
  },
  perCore: [90, 80, 70, 85],
};

/** The box's `t3_machine_read`, as strict about its arguments as the real one. */
const toolkit = Toolkit.make(
  Tool.make("t3_machine_read", {
    description: "Reads this machine's load.",
    parameters: Schema.Struct({
      environmentId: Schema.optionalKey(Schema.String),
      processes: Schema.optionalKey(Schema.Struct({ limit: Schema.optionalKey(Schema.Int) })),
      threadId: Schema.optionalKey(Schema.String),
      show: Schema.optionalKey(Schema.Boolean),
    }),
    success: Schema.Struct({
      ...LinkedMachineStatus.fields,
      buckets: Schema.Array(Schema.Struct({ name: Schema.String })),
      runningThreads: Schema.Array(Schema.Struct({ title: Schema.String })),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

interface Seen {
  readonly params: unknown;
  readonly modes: string;
}

const serveBox = (answer: (call: number) => Effect.Effect<void, OrchestratorMcpFailure>) =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<ReadonlyArray<Seen>>([]);
    const handlers = McpToolAccess.toLayer(toolkit, {
      t3_machine_read: McpToolAccess.reads((params) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
          const calls = yield* Ref.updateAndGet(seen, (current) => [
            ...current,
            { params, modes: `${ceiling.runtimeMode}/${ceiling.interactionMode}` },
          ]);
          yield* answer(calls.length);
          return {
            ...status,
            buckets: [{ name: "Postgres" }],
            runningThreads: [{ title: "A private thread title" }],
          };
        }),
      ),
    });
    const peer = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
    return { peer, seen };
  });

const linkingRelay = () =>
  Layer.build(
    PeerMachineRelay.layer.pipe(
      Layer.provideMerge(layerLinkingEnvironment(descriptorOf("environment-a", "A"))),
    ),
  );

it.effect("reads the linked machine's status with nothing else asked of it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { peer, seen } = yield* serveBox(() => Effect.void);
      const context = yield* linkingRelay();
      yield* linkTo(Context.get(context, PeerLinks.PeerLinks), peer, "full-access");
      const relay = Context.get(context, PeerMachineRelay.PeerMachineRelay);

      const frames = yield* relay
        .subscribe({ environmentId: box.environmentId })
        .pipe(Stream.take(1), Stream.runCollect);

      // The box's buckets and thread titles stay there.
      expect(frames).toEqual([{ type: "status", status }]);
      // No `environmentId`, so the box never reads on to a machine it links to; the narrowest
      // modes, so a full-access link's session does nothing more on this call's behalf.
      expect(yield* Ref.get(seen)).toEqual([{ params: {}, modes: "approval-required/plan" }]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps reading after a read the linked machine refused", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { peer } = yield* serveBox((call) =>
        call === 1
          ? Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: "No sample." }),
            )
          : Effect.void,
      );
      const context = yield* linkingRelay();
      yield* linkTo(Context.get(context, PeerLinks.PeerLinks), peer);
      const relay = Context.get(context, PeerMachineRelay.PeerMachineRelay);

      const frames = yield* Queue.unbounded<LinkedMachineFrame>();
      yield* relay.subscribe({ environmentId: box.environmentId, intervalMs: 5000 }).pipe(
        Stream.runForEach((frame) => Queue.offer(frames, frame)),
        Effect.forkScoped,
      );

      expect(yield* Queue.take(frames)).toEqual({
        type: "unavailable",
        message: "Box did not answer.",
      });
      // The next read waits out the interval, then answers.
      yield* TestClock.adjust("5 seconds");
      expect(yield* Queue.take(frames)).toEqual({ type: "status", status });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stops reading once the linked machine refuses the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { peer, seen } = yield* serveBox(() =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This credential belongs to another environment.",
          }),
        ),
      );
      const context = yield* linkingRelay();
      yield* linkTo(Context.get(context, PeerLinks.PeerLinks), peer);
      const relay = Context.get(context, PeerMachineRelay.PeerMachineRelay);

      const exit = yield* relay
        .subscribe({ environmentId: box.environmentId })
        .pipe(Stream.runCollect, Effect.exit);

      expect(failureReason(exit)).toBe("rejected");
      expect(yield* Ref.get(seen)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("shares one read among everyone watching the same machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { peer, seen } = yield* serveBox(() => Effect.void);
      const context = yield* linkingRelay();
      yield* linkTo(Context.get(context, PeerLinks.PeerLinks), peer);
      const relay = Context.get(context, PeerMachineRelay.PeerMachineRelay);
      const first = relay.subscribe({ environmentId: box.environmentId }).pipe(Stream.take(1));

      const frames = yield* Effect.forEach([first, first, first], Stream.runCollect, {
        concurrency: "unbounded",
      });

      expect(frames.flat()).toHaveLength(3);
      expect(yield* Ref.get(seen)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reads no machine this environment does not link to", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* linkingRelay();
      const relay = Context.get(context, PeerMachineRelay.PeerMachineRelay);

      const exit = yield* relay
        .subscribe({ environmentId: EnvironmentId.make("environment-elsewhere") })
        .pipe(Stream.runCollect, Effect.exit);

      expect(failureReason(exit)).toBe("unknown_link");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reads nothing while Linked environments is off here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { seen } = yield* serveBox(() => Effect.void);
      const context = yield* Layer.build(
        PeerMachineRelay.layer.pipe(
          Layer.provideMerge(
            layerLinkingEnvironment(
              descriptorOf("environment-a", "A"),
              undefined,
              undefined,
              ServerSettings.layerTest(
                {},
                {
                  organization: "Example Corp",
                  lockedSettings: [],
                  limits: { linkedEnvironments: false },
                },
              ),
            ),
          ),
        ),
      );
      const relay = Context.get(context, PeerMachineRelay.PeerMachineRelay);

      const exit = yield* relay
        .subscribe({ environmentId: box.environmentId })
        .pipe(Stream.runCollect, Effect.exit);

      expect(failureReason(exit)).toBe("disabled");
      expect(yield* Ref.get(seen)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

function failureReason(exit: Exit.Exit<unknown, LinkedMachineReadError>) {
  return Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
    ? exit.cause.reasons[0].error.reason
    : null;
}
