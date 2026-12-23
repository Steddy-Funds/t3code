import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { type HostedSite, type OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as StandIn from "../../testkit/HostedCommandStandIn.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { hostedPage, printed, refused } from "../../testkit/HostedCommandStandIn.ts";
import * as HostedSites from "./HostedSites.ts";
import * as Host from "./ServedSitesHost.ts";

const mine = ThreadId.make("thread:mine");
const theirs = ThreadId.make("thread:theirs");
const parent = ThreadId.make("thread:parent");
const child = ThreadId.make("thread:child");
const grandchild = ThreadId.make("thread:grandchild");
const fork = ThreadId.make("thread:fork");
const deleted = ThreadId.make("thread:deleted");

const lineage = (
  parentThreadId: ThreadId,
  relationshipToParent: "subagent" | "fork",
): OrchestrationV2ThreadShell["lineage"] => ({
  rootThreadId: parent,
  parentThreadId,
  relationshipToParent,
});
const threads = new Map<ThreadId, Partial<OrchestrationV2ThreadShell>>([
  [parent, {}],
  [theirs, {}],
  [mine, { lineage: lineage(parent, "subagent") }],
  [child, { lineage: lineage(mine, "subagent") }],
  [grandchild, { lineage: lineage(child, "subagent") }],
  [fork, { lineage: lineage(mine, "fork") }],
  [
    deleted,
    { lineage: lineage(mine, "subagent"), deletedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z") },
  ],
]);

/** Keeps pages the way `orch site` does; `answer` replaces what one action prints. */
const harness = Effect.fnUntraced(function* (
  options: {
    readonly prefix?: ReadonlyArray<string>;
    readonly pages?: ReadonlyArray<HostedSite>;
  } = {},
) {
  const calls: Array<string> = [];
  const envs: Array<Host.HookEnv> = [];
  const listed = yield* Queue.unbounded<void>();
  const state = {
    pages: new Map((options.pages ?? []).map((page) => [page.name, page])),
    answer: undefined as ((action: string) => Effect.Effect<Host.HookRun> | undefined) | undefined,
  };
  const command = yield* StandIn.make({
    ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
    run: (args, env) =>
      Effect.suspend(() => {
        const [action = "", name = ""] = args;
        calls.push(args.join(" "));
        envs.push(env);
        const answer = state.answer?.(action);
        if (answer !== undefined) return answer;
        if (action === "list") return Effect.succeed(printed([...state.pages.values()]));
        if (action === "remove") {
          return Effect.succeed(printed({ removed: state.pages.delete(name) }));
        }
        // A page keeps the thread that first published it.
        const page = hostedPage({
          name,
          threadId: state.pages.get(name)?.threadId ?? ThreadId.make(env.T3_SITE_THREAD_ID ?? ""),
        });
        state.pages.set(name, page);
        return Effect.succeed(printed(page));
      }).pipe(Effect.ensuring(args[0] === "list" ? Queue.offer(listed, undefined) : Effect.void)),
  });
  const context = yield* Layer.build(
    HostedSites.layerWith.pipe(
      Layer.provide(command.layer),
      Layer.provide(
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: (id: ThreadId) =>
            Effect.sync(() => {
              const thread = threads.get(id);
              return thread === undefined ? null : { ...liveThreadShell(id), ...thread };
            }),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
      ),
      Layer.provide(NodeServices.layer),
    ),
  );
  return {
    sites: Context.get(context, HostedSites.HostedSites),
    state,
    calls,
    envs,
    listed,
    setPrefix: command.setPrefix,
  };
});

const publish = (overrides: Partial<HostedSites.HostedPublishInput> = {}) => ({
  threadId: mine,
  projectCwd: "/repo",
  folder: "out",
  onlyInProject: false,
  name: "report",
  ...overrides,
});

describe("HostedSites", () => {
  it.effect("publishes a folder for its thread and lists it", () =>
    Effect.gen(function* () {
      const { sites, calls, envs } = yield* harness();
      const page = yield* sites.publish(publish());
      expect(page).toEqual(hostedPage({ name: "report", threadId: mine }));
      expect(calls).toEqual(["list", "publish report /repo/out", "list"]);
      expect(envs[1]).toStrictEqual({
        T3CODE_HOME: "/t3-base",
        T3_ENVIRONMENT_ID: "environment:hosted",
        T3_SITE_THREAD_ID: mine,
        // Overrides one this server was started with.
        T3_SITE_BY: undefined,
        T3_SITE_PROJECT_CWD: "/repo",
      });
      expect(yield* sites.list).toEqual([page]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([theirs, fork, deleted, ThreadId.make("thread:unknown")])(
    "an agent neither publishes over nor takes down the page of %s, and the user may",
    (owner) =>
      Effect.gen(function* () {
        const { sites, calls, envs } = yield* harness({
          pages: [hostedPage({ name: "report", threadId: owner })],
        });
        const page = { name: "report", threadId: mine };
        expect(yield* Effect.flip(sites.publish(publish()))).toMatchObject({ reason: "invalid" });
        expect(yield* Effect.flip(sites.takeDown({ ...page, by: "agent" }))).toMatchObject({
          reason: "not-found",
        });
        expect(calls).toEqual(["list", "list"]);
        yield* sites.takeDown({ ...page, by: "user" });
        expect(calls.slice(2)).toEqual(["list", "remove report", "list"]);
        expect(envs[3]).toMatchObject({ T3_SITE_THREAD_ID: mine, T3_SITE_BY: "user" });
      }).pipe(Effect.scoped),
  );

  it.effect.each([parent, child, grandchild])(
    "an agent publishes over and takes down the page of %s, above or under its thread",
    (owner) =>
      Effect.gen(function* () {
        const { sites, calls, envs } = yield* harness({
          pages: [hostedPage({ name: "report", threadId: owner })],
        });
        yield* sites.publish(publish());
        yield* sites.takeDown({ name: "report", threadId: mine, by: "agent" });
        expect(calls).toEqual([
          "list",
          "publish report /repo/out",
          "list",
          "list",
          "remove report",
          "list",
        ]);
        expect(envs.some((env) => env.T3_SITE_BY !== undefined)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a thread without full access to the folders in its project", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      const projectCwd = `${root}/repo`;
      yield* fileSystem.makeDirectory(`${projectCwd}/out`, { recursive: true });
      yield* fileSystem.makeDirectory(`${root}/home`);
      yield* fileSystem.symlink(`${root}/home`, `${projectCwd}/link`);
      const { sites, calls } = yield* harness();
      for (const folder of ["../home", `${root}/home`, "link", "missing"]) {
        const input = publish({ projectCwd, folder, onlyInProject: true });
        expect(yield* Effect.flip(sites.publish(input))).toMatchObject({ reason: "invalid" });
      }
      expect(calls).toEqual([]);
      yield* sites.publish(publish({ projectCwd, onlyInProject: true }));
      yield* sites.publish(publish({ projectCwd, folder: "../home", name: "home" }));
      expect(calls.filter((call) => call !== "list")).toEqual([
        `publish report ${projectCwd}/out`,
        `publish home ${root}/home`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("takes no pod down, whoever asks", () =>
    Effect.gen(function* () {
      const { sites, calls } = yield* harness({
        pages: [hostedPage({ name: "app", threadId: mine, kind: "pod" })],
      });
      for (const by of ["agent", "user"] as const) {
        expect(
          yield* Effect.flip(sites.takeDown({ name: "app", threadId: mine, by })),
        ).toMatchObject({ reason: "invalid" });
      }
      expect(calls).toEqual(["list", "list"]);
    }).pipe(Effect.scoped),
  );

  it.effect("takes the thread's page down", () =>
    Effect.gen(function* () {
      const { sites, calls } = yield* harness({
        pages: [hostedPage({ name: "report", threadId: mine })],
      });
      expect(yield* sites.takeDown({ name: "report", threadId: mine, by: "agent" })).toMatchObject({
        status: "gone",
      });
      expect(calls).toEqual(["list", "remove report", "list"]);
      expect(yield* sites.list).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("passes on why the command refused, and keeps the list", () =>
    Effect.gen(function* () {
      const page = hostedPage({ name: "report", threadId: mine });
      const { sites, state } = yield* harness({ pages: [page] });
      const notYours =
        "orch site t3-hook: report belongs to T3 thread thread:theirs (build, on devbox); t3-server may not change it";
      state.answer = (action) =>
        action === "remove" ? Effect.succeed(refused(notYours)) : undefined;
      expect(
        yield* Effect.flip(sites.takeDown({ name: "report", threadId: mine, by: "user" })),
      ).toMatchObject({ reason: "invalid", detail: notYours });
      expect(yield* sites.list).toEqual([page]);
      const reserved = "orch site t3-hook: site name 'report' is reserved";
      state.answer = (action) =>
        action === "publish"
          ? Effect.succeed({ _tag: "exited", code: 2, stdout: "", stderr: `${reserved}\n` })
          : undefined;
      expect(yield* Effect.flip(sites.publish(publish()))).toMatchObject({
        reason: "failed",
        detail: `Hosted pages: \`publish\` exited 2: ${reserved}`,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("runs the command every 30 seconds, and only while someone watches", () =>
    Effect.gen(function* () {
      const { sites, calls, listed } = yield* harness({
        pages: [hostedPage({ name: "app", threadId: mine, kind: "pod", status: "asleep" })],
      });
      yield* TestClock.adjust("5 minutes");
      expect(calls).toEqual([]);
      yield* Effect.gen(function* () {
        yield* sites.changes.pipe(Stream.runDrain, Effect.forkScoped);
        yield* Queue.take(listed);
        yield* TestClock.adjust("30 seconds");
        yield* Queue.take(listed);
      }).pipe(Effect.scoped);
      yield* TestClock.adjust("5 minutes");
      expect(calls).toEqual(["list", "list"]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the last list while the command is broken", () =>
    Effect.gen(function* () {
      const page = hostedPage({ name: "report", threadId: mine });
      const { sites, state, listed } = yield* harness({ pages: [page] });
      expect(yield* sites.list).toEqual([page]);
      for (const broken of [
        printed("Traceback (most recent call last):"),
        printed({ sites: [] }),
        { _tag: "timed-out" },
        { _tag: "output-too-long" },
        { _tag: "spawn-failed", detail: "ENOENT" },
        { _tag: "exited", code: 1, stdout: "[]", stderr: "boom" },
      ] satisfies ReadonlyArray<Host.HookRun>) {
        state.answer = () => Effect.succeed(broken);
        expect(yield* sites.list).toEqual([page]);
      }
      // An entry this version cannot show does not take the others with it.
      yield* Queue.clear(listed);
      state.answer = () =>
        Effect.succeed(
          printed([
            page,
            { ...page, name: "unowned", threadId: null },
            { ...page, name: "script", url: "javascript:alert(1)" },
          ]),
        );
      expect(yield* sites.list).toEqual([page]);
    }).pipe(Effect.scoped),
  );

  it.effect("answers with the last list while the command hangs", () =>
    Effect.gen(function* () {
      const page = hostedPage({ name: "report", threadId: mine });
      const { sites, state } = yield* harness({ pages: [page] });
      yield* sites.list;
      const hanging = yield* Deferred.make<void>();
      state.answer = () => Deferred.succeed(hanging, undefined).pipe(Effect.andThen(Effect.never));
      const listing = yield* Effect.forkScoped(sites.list);
      yield* Deferred.await(hanging);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(listing)).toEqual([page]);
    }).pipe(Effect.scoped),
  );

  it.effect("does nothing without the setting, and stops when it is switched off", () =>
    Effect.gen(function* () {
      const off = yield* harness({ prefix: [] });
      expect(yield* off.sites.list).toEqual([]);
      expect(yield* Effect.flip(off.sites.publish(publish()))).toMatchObject({
        reason: "invalid",
        detail: HostedSites.HOSTED_NOT_CONFIGURED,
      });
      expect(off.calls).toEqual([]);

      const page = hostedPage({ name: "report", threadId: mine });
      const { sites, calls, setPrefix } = yield* harness({ pages: [page] });
      const seen = yield* Queue.unbounded<ReadonlyArray<HostedSite> | null>();
      yield* sites.changes.pipe(
        Stream.runForEach((hosted) => Queue.offer(seen, hosted)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(seen)).toBe(null);
      expect(yield* Queue.take(seen)).toEqual([page]);
      yield* setPrefix([]);
      expect(yield* Queue.take(seen)).toBe(null);
      yield* TestClock.adjust("5 minutes");
      expect(calls).toEqual(["list"]);
    }).pipe(Effect.scoped),
  );
});

describe("SiteHookRunner.maxOutputChars", () => {
  it.live("stops a command that prints one endless line", () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(
        Host.layerHookRunner.pipe(Layer.provide(NodeServices.layer)),
      );
      const run = yield* Context.get(context, Host.SiteHookRunner).run({
        argv: ["sh", "-c", "yes | tr -d '\\n'"],
        env: {},
        cwd: "/",
        timeout: Duration.seconds(30),
        maxOutputChars: 64 * 1024,
      });
      expect(run).toEqual({ _tag: "output-too-long" });
    }).pipe(Effect.scoped),
  );
});
