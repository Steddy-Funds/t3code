import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  type HostedSite,
  type RuntimeMode,
  type ServedSite,
  ServedSiteId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProjectService from "../../../project/ProjectService.ts";
import * as HostedSites from "../../../servedSites/HostedSites.ts";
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

const page = (name: string, owner: ThreadId): HostedSite => ({
  name,
  threadId: owner,
  kind: "page",
  url: `https://${name}.example.dev`,
  status: "live",
});

const harness = (
  linkOrigin?: {
    sessionId: string;
    label: string;
    access: "approval-required";
  },
  runtimeMode: RuntimeMode = "full-access",
) => {
  const calls: Array<string> = [];
  const mine = site("mine", threadId);
  const dependencies = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:sites"),
      requestNamespace: "provider:sites",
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
    Layer.mock(ServedSites.ServedSites)({
      publish: (input) =>
        Effect.sync(() => {
          calls.push("publish");
          return { ...mine, projectCwd: input.projectCwd };
        }),
      list: Effect.succeed([mine, site("theirs", otherThreadId)]),
      stop: () => Effect.sync(() => (calls.push("stop"), mine)),
    }),
    Layer.mock(HostedSites.HostedSites)({
      list: Effect.succeed([page("report", threadId), page("secret", otherThreadId)]),
      publish: (input) =>
        Effect.sync(() => {
          const limit = input.onlyInProject ? ", nowhere else" : "";
          calls.push(`publish ${input.folder} from ${input.projectCwd}${limit}`);
          return page(input.name ?? "docs", input.threadId);
        }),
      takeDown: (input) =>
        Effect.sync(() => {
          calls.push(`take down ${input.name} as ${input.by} of ${input.threadId}`);
          return page(input.name, input.threadId);
        }),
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
    expect(listed.at(-1)?.result).toEqual({
      sites: [expect.objectContaining({ id: "mine" })],
      hosted: [page("report", threadId)],
    });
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

it.effect("lets only a full-access thread publish a folder outside its project", () =>
  Effect.gen(function* () {
    const { calls, dependencies, toolkit } = harness(undefined, "approval-required");
    const kit = yield* toolkit;
    yield* kit
      .handle("t3_site_publish", { folder: "/home/someone" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(calls).toEqual(["publish /home/someone from /worktree, nowhere else"]);
  }),
);

it.effect("publishes a folder and takes it down again by its name", () =>
  Effect.gen(function* () {
    const { calls, dependencies, toolkit } = harness();
    const kit = yield* toolkit;
    const published = yield* kit
      .handle("t3_site_publish", { folder: "out", name: "report" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    const removed = yield* kit
      .handle("t3_site_stop", { siteId: ServedSiteId.make("report") })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(published.at(-1)?.result).toEqual(page("report", threadId));
    expect(removed.at(-1)?.result).toMatchObject({ name: "report" });
    expect(calls).toEqual([
      "publish out from /worktree",
      `take down report as agent of ${threadId}`,
    ]);
  }),
);

it.effect("an agent cannot name another thread, or the user, as the one that asks", () =>
  Effect.gen(function* () {
    const { calls, dependencies, toolkit } = harness();
    const kit = yield* toolkit;
    const posing = { by: "user", threadId: otherThreadId, T3_SITE_BY: "user" };
    const published = yield* kit
      .handle("t3_site_publish", { folder: "out", name: "secret", ...posing })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    yield* kit
      .handle("t3_site_stop", { siteId: ServedSiteId.make("secret"), ...posing })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(published.at(-1)?.result).toMatchObject({ threadId });
    expect(calls).toEqual([
      "publish out from /worktree",
      `take down secret as agent of ${threadId}`,
    ]);
  }),
);

it.effect("refuses a publish that names no port or folder, or mixes the two", () =>
  Effect.gen(function* () {
    const { calls, dependencies, toolkit } = harness();
    const kit = yield* toolkit;
    for (const input of [
      {},
      { port: 3000, folder: "out" },
      { folder: "out", visibility: "public" as const },
    ]) {
      const answer = yield* kit
        .handle("t3_site_publish", input)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(answer.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    }
    expect(calls).toEqual([]);
  }),
);
