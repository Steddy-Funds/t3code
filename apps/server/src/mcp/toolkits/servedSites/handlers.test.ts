import { expect, it } from "@effect/vitest";
import {
  ComputeJobId,
  EnvironmentId,
  ProviderInstanceId,
  type RuntimeMode,
  type ServedSite,
  ServedSiteId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { layerStub, layerUnbound } from "../../../compute/ComputeService.testkit.ts";
import type { ComputeService } from "../../../compute/ComputeService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServedSites from "../../../servedSites/ServedSites.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServedSitesHandlers from "./handlers.ts";
import { ServedSitesToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:sites-caller");
const otherThreadId = ThreadId.make("thread:sites-other");

const site = (id: string, owner: ThreadId): ServedSite => ({
  id: ServedSiteId.make(id),
  name: id,
  threadId: owner,
  projectCwd: "/repo",
  localPort: 3000,
  pids: [{ pid: 4242, startTimeMs: 0 }],
  visibility: "tailnet",
  tailnetUrl: "https://box.tailnet.ts.net:3000",
  publicUrl: null,
  servePort: 3000,
  stopCommand: null,
  status: "live",
  removedReason: null,
  lastError: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  removedAt: null,
});

const harness = (
  linkOrigin?: {
    sessionId: string;
    label: string;
    access: "approval-required";
  },
  runtimeMode: RuntimeMode = "full-access",
  boundary: Pick<McpInvocationContext.McpInvocationScope, "compute"> = {},
  layerCompute: Layer.Layer<ComputeService, Layer.Error<typeof layerUnbound>> = layerUnbound,
) => {
  const calls: Array<string> = [];
  const mine = site("mine", threadId);
  const dependencies = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:sites"),
      requestNamespace: "provider:sites",
      ...boundary,
      thread: {
        threadId,
        providerSessionId: "provider:sites",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed({
          ...liveThreadShell(id, { runtimeMode }),
          worktreePath: "/worktree",
          linkOrigin,
        }),
    }),
    Layer.mock(ProjectService.ProjectService)({}),
    layerCompute,
    Layer.mock(ServedSites.ServedSites)({
      publish: (input) =>
        Effect.sync(() => {
          calls.push("publish");
          return { ...mine, projectCwd: input.projectCwd };
        }),
      list: Effect.succeed([mine, site("theirs", otherThreadId)]),
      stop: () => Effect.sync(() => (calls.push("stop"), mine)),
    }),
  );
  const toolkit = ServedSitesToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ServedSitesHandlers.layer).pipe(
        Layer.provide(dependencies),
      ),
    ),
  );
  return { calls, dependencies, toolkit };
};

it.effect("a linked caller can neither publish nor stop this machine's sites", () =>
  Effect.gen(function* () {
    const { calls, dependencies, toolkit } = harness({
      sessionId: "link:laptop",
      label: "Laptop",
      access: "approval-required",
    });
    const kit = yield* toolkit;
    const published = yield* kit
      .handle("t3_site_publish", { port: 3000 })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    const stopped = yield* kit
      .handle("t3_site_stop", { siteId: ServedSiteId.make("mine") })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(published.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    expect(stopped.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    expect(calls).toEqual([]);
  }),
);

it.effect("publishes from the caller's worktree and lists only the caller's sites", () =>
  Effect.gen(function* () {
    const { calls, dependencies, toolkit } = harness();
    const kit = yield* toolkit;
    const published = yield* kit
      .handle("t3_site_publish", { port: 3000 })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    const listed = yield* kit
      .handle("t3_site_list", {})
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(published.at(-1)?.result).toMatchObject({ projectCwd: "/worktree" });
    expect(listed.at(-1)?.result).toEqual({ sites: [expect.objectContaining({ id: "mine" })] });
    expect(calls).toEqual(["publish"]);
  }),
);

it.effect("stops only the caller's own sites", () =>
  Effect.gen(function* () {
    const { calls, dependencies, toolkit } = harness();
    const kit = yield* toolkit;
    const theirs = yield* kit
      .handle("t3_site_stop", { siteId: ServedSiteId.make("theirs") })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    const mine = yield* kit
      .handle("t3_site_stop", { siteId: ServedSiteId.make("mine") })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(theirs.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect(mine.at(-1)?.result).toMatchObject({ id: "mine" });
    expect(calls).toEqual(["stop"]);
  }),
);

it.effect("a thread in a sandbox reaches no process, port or command of the machine", () =>
  Effect.gen(function* () {
    const { calls, dependencies, toolkit } = harness(undefined, "full-access", {
      compute: "bound_root",
    });
    const kit = yield* toolkit;
    const failed = <A extends { readonly isFailure: boolean }, E, R, E2, R2>(
      call: Effect.Effect<Stream.Stream<A, E, R>, E2, R2>,
    ) =>
      call.pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.isFailure),
      );
    const results = yield* Effect.all([
      failed(kit.handle("t3_site_publish", { port: 3000, pids: [4242] })),
      failed(kit.handle("t3_site_publish", { port: 3000, stopCommand: "make down" })),
      // The thread left its sandbox after the call was let through.
      failed(kit.handle("t3_site_publish", { port: 3000 })),
      failed(kit.handle("t3_site_stop", { siteId: ServedSiteId.make("mine") })),
    ]).pipe(Effect.provide(dependencies));
    expect(results).toEqual([true, true, true, true]);
    expect(calls).toEqual([]);
  }),
);

it.effect("publishes a page of a sandbox only for a full-access thread", () =>
  Effect.gen(function* () {
    const publish = Effect.fnUntraced(function* (runtimeMode: RuntimeMode) {
      const service = { threadId, serviceJobId: ComputeJobId.make("job"), port: 3000 };
      const { dependencies, toolkit } = harness(
        undefined,
        runtimeMode,
        { compute: "bound" },
        layerStub({
          authority: () =>
            Effect.succeed({ runtimeMode, interactionMode: "default", ownModes: true } as never),
          service: () => Effect.succeed(service),
        }),
      );
      const results = yield* (yield* toolkit)
        .handle("t3_site_publish", { port: 3000 })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return results.at(-1)?.result;
    });
    expect(yield* publish("full-access")).toMatchObject({ id: "mine" });
    expect(yield* publish("auto")).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("The user can switch it to Full access"),
    });
  }),
);

it.effect("takes a stop command only from a full-access thread", () =>
  Effect.gen(function* () {
    const { calls, dependencies, toolkit } = harness(undefined, "auto-accept-edits");
    const kit = yield* toolkit;
    const withCommand = yield* kit
      .handle("t3_site_publish", { port: 3000, stopCommand: "make down" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    const without = yield* kit
      .handle("t3_site_publish", { port: 3000 })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(withCommand.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect(without.at(-1)?.result).toMatchObject({ id: "mine" });
    expect(calls).toEqual(["publish"]);
  }),
);
