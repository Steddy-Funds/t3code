// Replays documented provider envelopes (docs.docker.com sbx 0.48+, docs.boat.dev API v1) through
// stand-in CLIs and HTTP. The Boat CLI's list envelope is assumed to match its API. Nothing here
// contacts a provider, so none of it is evidence about a live one.
// oxlint-disable effecttsgo/node-builtin-import -- The stand-ins are real executables, so every spawned command is recorded.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ComputeAdapterId,
  ComputeOperationId,
  EnvironmentId,
  type ComputeFailure,
  type ComputeProvider,
  type ComputeProvision,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { ComputeRoute } from "./ComputePorts.ts";
import { digest } from "./Core.ts";
import { make } from "./Drivers.ts";

const environmentId = EnvironmentId.make("host");
const KEY = "boat_secret_value";
const GIB = 1024 ** 3;
const live = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const boatRow = (id: string, state: string) => ({
  id: `bx_${id}`,
  name: "same name",
  state,
  type: "default",
  createdAt: "2026-12-20T10:00:00Z",
  env: { TOKEN: KEY },
});
const lastPage = { nextCursor: null, hasMore: false, limit: 200 };

type Reply = readonly [status: number, body: unknown] | "lost";
interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

const host = Effect.fn(function* (
  options: { readonly key?: string; readonly reply?: (sent: Sent) => Reply } = {},
) {
  const folder = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-compute-drivers-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const file = (name: string) => NodePath.join(folder, name);
  const write = (name: string, value: unknown) =>
    Effect.promise(() =>
      NodeFSP.writeFile(file(name), typeof value === "string" ? value : JSON.stringify(value)),
    );
  const script = (name: string, body: string) =>
    Effect.promise(() =>
      NodeFSP.writeFile(
        file(name),
        `#!/bin/sh\ncd '${folder}'\necho "${name} $*" >> calls\n${body}\n`,
        { mode: 0o755 },
      ),
    );
  yield* script(
    "sbx",
    `case "$2" in
      daemon) cat daemon.json ;;
      ls) cat sbx.json ;;
      create)
        [ -e refuse ] && exit 1
        state=running; [ -e asleep ] && state=stopped
        printf '[{"id":"sb-new","name":"%s","status":"%s","created_at":"2026-12-21T22:00:00Z"}]' "$5" $state > sbx.json
        [ ! -e lost ] ;;
      stop) sed -i 's/running/stopped/' sbx.json ;;
      settings) cat browser.json ;;
      exec)
        [ -e boot ] || exit 125
        cat boot >&2
        read -r line && echo "released $line" >> calls
        exit 1 ;;
    esac`,
  );
  yield* script("boat", 'case "$3" in list) cat boat.json ;; *) exit 1 ;; esac');
  yield* write("daemon.json", { status: "running", socket: "/run/sandboxd.sock" });
  yield* write("browser.json", { key: "browser.enabled", value: false });
  yield* write("sbx.json", []);
  yield* write("boat.json", { ok: true, type: "sandbox.list", sandboxes: [], pageInfo: lastPage });
  yield* Effect.promise(() => NodeFSP.writeFile(file("calls"), ""));

  const sent: Sent[] = [];
  const http = HttpClient.make((request: HttpClientRequest.HttpClientRequest, url) => {
    const call = { method: request.method, url: url.toString(), headers: request.headers };
    sent.push(call);
    const reply = options.reply?.(call) ?? [404, {}];
    return reply === "lost"
      ? Effect.never
      : Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json(reply[1], { status: reply[0] })),
        );
  });
  /** Builds the drivers again on the same state folder, as a restarted server would. */
  const start = make({
    sbx: file("sbx"),
    boat: file("boat"),
    worker: new TextEncoder().encode("worker"),
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provide(ServerConfig.layerTest(folder, folder)),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: options.key ? { BOAT_API_KEY: options.key } : {} }),
    ),
  );
  const calls = Effect.promise(async () =>
    (await NodeFSP.readFile(file("calls"), "utf8")).split("\n").filter((line) => line !== ""),
  );
  /** Resolves once `line` is logged after the first `skip` calls. */
  const called = (line: string, skip = 0) =>
    Effect.callback<void>((resume) => {
      const check = () => {
        const all = NodeFS.readFileSync(file("calls"), "utf8").split("\n");
        if (all.slice(skip).includes(line)) resume(Effect.sync(() => watcher.close()));
      };
      const watcher = NodeFS.watch(file("calls"), check);
      check();
      return Effect.sync(() => watcher.close());
    });
  const list = Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = NodePath.join(stateDir, "compute-sandboxes.json");
    return {
      read: Effect.promise(() => NodeFSP.readFile(path, "utf8")),
      write: (contents: string) =>
        Effect.promise(async () => {
          await NodeFSP.mkdir(stateDir, { recursive: true });
          await NodeFSP.writeFile(path, contents);
        }),
    };
  });
  return {
    start,
    write,
    script,
    calls,
    called,
    sent,
    list: yield* list.pipe(Effect.provide(ServerConfig.layerTest(folder, folder))),
  };
});

type Drivers = Effect.Success<ReturnType<typeof make>>;
const routeTo = Effect.fn(function* (drivers: Drivers, provider: ComputeProvider) {
  return {
    adapter: yield* drivers.enrolled(environmentId, provider),
    operationId: ComputeOperationId.make("route"),
    namespace: digest("caller"),
    runtimeMode: "full-access",
    interactionMode: "default",
  } satisfies ComputeRoute;
});

const provision = Effect.fn(function* (
  provider: ComputeProvider,
  changes: Partial<ComputeProvision> = {},
) {
  return {
    operationId: ComputeOperationId.make("create-1"),
    adapterId: ComputeAdapterId.make(`${provider}:${environmentId}`),
    product: provider === "sbx" ? "shell" : "default",
    resources: { cpuMillicores: 2000, memoryBytes: 2 * GIB, diskBytes: GIB },
    ttlSeconds: 3600,
    maxCostMicros: 36_000,
    validUntilMs: (yield* Clock.currentTimeMillis) + 3_600_000,
    policyRevision: 3,
    ...changes,
  } satisfies ComputeProvision;
});

const READ_ONLY =
  /^(?:sbx --no-input (?:daemon status|ls) --json|boat --no-update --json list --all)$/;
const failed = <A, R>(effect: Effect.Effect<A, ComputeFailure, R>) =>
  Effect.flip(effect).pipe(Effect.map(({ code, reason }) => ({ code, reason: reason ?? null })));

it.layer(live, { excludeTestServices: true })("compute drivers", (it) => {
  it.effect("lists four stopped Boats and never starts one, also after a restart", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      const states = ["archived", "ARCHIVED", "stopped", "archived"];
      yield* write("boat.json", {
        ok: true,
        type: "sandbox.list",
        sandboxes: states.map((state, at) => boatRow(`aaaaaaa${at + 2}`, state)),
        pageInfo: lastPage,
      });
      for (let run = 0; run < 2; run++) {
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "boat");
        assert.deepEqual(route.adapter.capabilities, ["inventory"]);
        const targets = yield* drivers.inventory(route);
        assert.equal(targets.length, 4);
        for (const target of targets) {
          assert.deepInclude(target, {
            status: "stopped",
            managed: false,
            channelReady: false,
            sample: null,
            cost: { kind: "unknown" },
          });
          assert.equal((yield* failed(drivers.channel(route, target))).code, "denied");
          assert.equal((yield* failed(drivers.stop(route, target))).code, "unsupported_surface");
        }
        assert.equal(
          (yield* failed(drivers.create(route, yield* provision("boat")))).code,
          "unsupported_surface",
        );
        assert.notInclude(JSON.stringify(targets), KEY);
      }
      const all = yield* calls;
      assert.equal(all.length, 2);
      for (const call of all) assert.match(call, READ_ONLY);
    }),
  );

  it.effect(
    "creates one sbx sandbox without a host folder and stops it when its worker fails",
    () =>
      Effect.gen(function* () {
        const { start, calls, called } = yield* host();
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const input = yield* provision("sbx");
        const target = yield* drivers.create(route, input);
        assert.deepInclude(target, {
          resourceId: "sb-new",
          generation: 1,
          product: "shell",
          managed: true,
          channelReady: false,
        });
        assert(target.expiresAtMs !== null && target.expiresAtMs <= input.validUntilMs);
        assert.deepInclude(target.cost, { kind: "included", policyRevision: 3 });
        const create = (yield* calls).filter((call) => call.includes(" create "));
        assert.equal(create.length, 1);
        assert.match(
          create[0] ?? "",
          /^sbx --no-input create --no-progress --name t3-[0-9a-f]{32} --cpus 2 --memory 2048m --skills off --static-mcp none shell$/,
        );
        yield* called(`sbx --no-input stop ${target.name} --json`);
        const before = (yield* calls).length;
        const [stopped] = yield* drivers.inventory(route);
        assert.deepInclude(stopped, { status: "stopped", managed: true, channelReady: false });
        assert.equal((yield* failed(drivers.channel(route, target))).reason, "channel");

        const restarted = yield* start;
        const [known] = yield* restarted.inventory(route);
        assert.deepInclude(known, { targetId: target.targetId, generation: 1, managed: true });
        assert.equal((yield* failed(restarted.channel(route, target))).reason, "channel");
        for (const call of (yield* calls).slice(before)) assert.match(call, READ_ONLY);
      }),
  );

  it.effect("runs nothing in a sandbox that stopped or restarted during its create", () =>
    Effect.gen(function* () {
      const boot = (uptime: number) =>
        `t3-boot 7d0f081b-6b5f-4811-ad95-e963dae24b7a ${uptime.toFixed(2)}\n`;
      const attempt = Effect.fn(function* (files: Record<string, string>) {
        const { start, write, calls, called } = yield* host();
        for (const [name, value] of Object.entries(files)) yield* write(name, value);
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const { name } = yield* drivers.create(route, yield* provision("sbx"));
        const stop = `sbx --no-input stop ${name} --json`;
        return { calls, stopped: called(stop) };
      });
      const older = yield* attempt({ boot: boot(9999) });
      yield* older.stopped;
      assert.include(yield* older.calls, "released go");

      // Its exec started it: the guest booted after the listing that called it running.
      const woken = yield* attempt({ boot: boot(0) });
      yield* woken.stopped;
      const seen = yield* woken.calls;
      assert.equal(seen.filter((call) => call.includes(" exec ")).length, 1);
      assert.isFalse(seen.some((call) => call.startsWith("released")));

      const asleep = yield* attempt({ boot: boot(9999), asleep: "" });
      yield* asleep.stopped.pipe(Effect.timeoutOption("1 second"));
      assert.isFalse((yield* asleep.calls).some((call) => call.includes(" exec ")));
    }),
  );

  it.effect("creates no sbx sandbox while the host opens pages for sandboxes", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      yield* write("browser.json", { key: "browser.enabled", value: true });
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "sbx");
      assert.deepEqual(yield* failed(drivers.create(route, yield* provision("sbx"))), {
        code: "denied",
        reason: "provider",
      });
      assert.deepEqual(yield* calls, ["sbx --no-input settings get browser.enabled --json"]);
    }),
  );

  it.effect("does not adopt a name collision or an ID that came back", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "sbx");
      const input = yield* provision("sbx");
      const target = yield* drivers.create(route, input);
      const again = yield* failed(drivers.create(route, input));
      assert.deepEqual(again, { code: "request_conflict", reason: "idempotency" });
      assert.equal((yield* calls).filter((call) => call.includes(" create ")).length, 1);
      const row = { id: "sb-new", name: target.name, status: "running" };
      yield* write("sbx.json", [{ ...row, created_at: "2026-12-21T23:00:00Z" }]);
      const [reused] = yield* drivers.inventory(route);
      assert.deepInclude(reused, { targetId: target.targetId, generation: 2, managed: false });
    }),
  );

  it.effect("stops an sbx sandbox at its deadline, after a restart too", () =>
    Effect.gen(function* () {
      const { start, calls, called, write } = yield* host();
      const first = yield* Effect.gen(function* () {
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const target = yield* drivers.create(route, yield* provision("sbx", { ttlSeconds: 1 }));
        return target;
      }).pipe(Effect.scoped);
      yield* write("sbx.json", [
        { id: "sb-new", name: first.name, status: "running", created_at: "2026-12-21T22:00:00Z" },
      ]);
      const before = (yield* calls).length;
      yield* start;
      yield* called(`sbx --no-input stop ${first.name} --json`, before);
      const rest = (yield* calls).slice(before).filter((call) => !call.includes(" stop "));
      for (const call of rest) assert.match(call, READ_ONLY);
    }),
  );

  it.effect("stops a sandbox whose create got no answer at its deadline, after a restart too", () =>
    Effect.gen(function* () {
      const { start, calls, called, write } = yield* host();
      yield* write("lost", "");
      const found = yield* Effect.gen(function* () {
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const input = yield* provision("sbx", { ttlSeconds: 1 });
        const lost = yield* failed(drivers.create(route, input));
        assert.deepEqual(lost, { code: "outcome_unknown", reason: "provider" });
        const [row] = yield* drivers.inventory(route);
        assert.deepInclude(row, { managed: false, channelReady: false, cost: { kind: "unknown" } });
        assert(row);
        assert.equal((yield* failed(drivers.stop(route, row))).code, "denied");
        yield* called(`sbx --no-input stop ${row.name} --json`);
        return row;
      }).pipe(Effect.scoped);
      const { name, resourceId: id } = found;
      const other = { id: "sb-other", name: `${name}0`, status: "running" };
      yield* write("sbx.json", [other, { id, name, status: "running" }]);
      const before = (yield* calls).length;
      yield* start;
      yield* called(`sbx --no-input stop ${name} --json`, before);
      for (const call of (yield* calls).slice(before))
        if (call !== `sbx --no-input stop ${name} --json`) assert.match(call, READ_ONLY);
    }),
  );

  it.effect("starts without a readable list of sandboxes and leaves the file alone", () =>
    Effect.gen(function* () {
      for (const contents of ['{"sandboxes":[{"adap', "[]"]) {
        const { start, calls, write, list } = yield* host();
        yield* write("sbx.json", [{ id: "sb-old", name: "t3-old", status: "running" }]);
        yield* list.write(contents);
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const [found] = yield* drivers.inventory(route);
        assert.deepInclude(found, { status: "running", managed: false, expiresAtMs: null });
        assert(found);
        const refused = { code: "unsupported_surface", reason: "storage" } as const;
        const input = yield* provision("sbx");
        assert.deepEqual(yield* failed(drivers.create(route, input)), refused);
        assert.deepEqual(yield* failed(drivers.stop(route, found)), refused);
        assert.deepEqual(yield* failed(drivers.channel(route, found)), refused);
        for (const call of yield* calls) assert.match(call, READ_ONLY);
        assert.equal(yield* list.read, contents);
      }
    }),
  );

  it.effect("refuses what a sandbox can't cover before it contacts a provider", () =>
    Effect.gen(function* () {
      const { start, calls, sent } = yield* host({ key: KEY });
      const drivers = yield* start;
      const sbx = yield* routeTo(drivers, "sbx");
      const boat = yield* routeTo(drivers, "boat");
      const now = yield* Clock.currentTimeMillis;
      const code = Effect.fn(function* (
        provider: ComputeProvider,
        changes: Partial<ComputeProvision>,
      ) {
        const route = provider === "sbx" ? sbx : boat;
        return (yield* failed(drivers.create(route, yield* provision(provider, changes)))).code;
      });
      const small = { cpuMillicores: 500, memoryBytes: GIB, diskBytes: GIB };
      const huge = { cpuMillicores: 64_000, memoryBytes: GIB, diskBytes: GIB };
      assert.equal(yield* code("sbx", { validUntilMs: now - 1 }), "budget_exceeded");
      assert.equal(yield* code("sbx", { product: "claude" }), "unsupported_surface");
      assert.equal(yield* code("sbx", { resources: small }), "invalid_request");
      assert.equal(yield* code("boat", { resources: huge }), "invalid_request");
      assert.equal(yield* code("boat", { product: "gpu" }), "unsupported_surface");
      assert.equal(yield* code("boat", { maxCostMicros: 35_999 }), "budget_exceeded");
      assert.deepEqual([yield* calls, sent], [[], []]);
    }),
  );

  it.effect("rejects an incomplete or incompatible listing", () =>
    Effect.gen(function* () {
      const { start, write, script } = yield* host();
      const drivers = yield* start;
      const sbx = yield* routeTo(drivers, "sbx");
      const boat = yield* routeTo(drivers, "boat");
      const refused = { code: "unavailable", reason: "protocol" } as const;
      const row = { id: "sb-1", name: "a", status: "Running" };
      yield* write("sbx.json", [row, { ...row, id: "sb-2", status: "hibernating" }]);
      const statuses = (yield* drivers.inventory(sbx)).map((target) => target.status);
      assert.deepEqual(statuses, ["running", "unknown"]);
      for (const bad of [{ sandboxes: [row] }, [{ name: "a", status: "running" }], [row, row]]) {
        yield* write("sbx.json", bad);
        assert.deepEqual(yield* failed(drivers.inventory(sbx)), refused);
      }
      yield* write("boat.json", {
        sandboxes: [boatRow("aaaaaaa2", "ready")],
        pageInfo: { ...lastPage, hasMore: true },
      });
      assert.deepEqual(yield* failed(drivers.inventory(boat)), refused);
      yield* script("boat", `echo '{"event":"error","error":"bad key ${KEY}"}'; exit 1`);
      assert.deepEqual(yield* failed(drivers.inventory(boat)), {
        code: "unavailable",
        reason: "provider",
      });
    }),
  );

  it.effect("reads every Boat page and maps API errors without their text", () =>
    Effect.gen(function* () {
      let mode = "pages";
      const { start, sent } = yield* host({
        key: KEY,
        reply: ({ url }) => {
          const second = url.includes("cursor=next");
          switch (mode) {
            case "pages":
              return [
                200,
                {
                  sandboxes: [boatRow(second ? "aaaaaaa3" : "aaaaaaa2", second ? "warp" : "ready")],
                  pageInfo: second ? lastPage : { ...lastPage, nextCursor: "next", hasMore: true },
                },
              ];
            case "loop":
              return [200, { sandboxes: [], pageInfo: { nextCursor: "next", hasMore: true } }];
            default:
              return [Number(mode), { ok: false, code: "nope", message: `token ${KEY}` }];
          }
        },
      });
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      const targets = yield* drivers.inventory(route);
      assert.deepEqual(
        targets.map(({ status, managed }) => ({ status, managed })),
        [
          { status: "running", managed: false },
          { status: "unknown", managed: false },
        ],
      );
      assert.isTrue(sent.every((call) => call.method === "GET"));
      for (const [next, code] of [
        ["loop", "unavailable"],
        ["401", "unavailable"],
        ["429", "busy"],
        ["503", "unavailable"],
      ] as const) {
        mode = next;
        const error = yield* Effect.flip(drivers.inventory(route));
        assert.equal(error.code, code);
        assert.notInclude(JSON.stringify(error), KEY);
      }
    }),
  );

  it.effect("sends a Boat create once and treats every lost answer as unknown", () =>
    Effect.gen(function* () {
      let answer: Reply = [503, {}];
      const created = boatRow("aaaaaaa2", "provisioning");
      const listed: unknown[] = [];
      const { start, sent, calls } = yield* host({
        key: KEY,
        reply: ({ method, url }) => {
          if (method === "GET") return [200, { sandboxes: listed, pageInfo: lastPage }];
          return url.endsWith("/stop") ? [202, { type: "sandbox.stopping" }] : answer;
        },
      });
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      const posts = () => sent.filter((call) => call.method === "POST");
      const input = yield* provision("boat");
      for (const [reply, code] of [
        [[503, {}], "outcome_unknown"],
        [[409, { code: "idempotency_in_progress" }], "outcome_unknown"],
        [[200, { type: "sandbox.created" }], "outcome_unknown"],
        [[409, { code: "idempotency_key_reused" }], "request_conflict"],
        [[429, { code: "rate_limited" }], "busy"],
      ] as const) {
        answer = reply;
        const before = posts().length;
        assert.equal((yield* failed(drivers.create(route, input))).code, code);
        assert.equal(posts().length, before + 1);
      }
      answer = [201, { type: "sandbox.created", sandbox: created }];
      listed.push(created);
      const target = yield* drivers.create(route, input);
      assert.deepInclude(target, { status: "starting", managed: true, channelReady: false });
      assert.deepInclude(target.cost, { kind: "metered", rateRevision: 3, hourlyMicros: 36_000 });
      for (const { url, headers } of posts().filter((call) => call.url.endsWith("/sandboxes"))) {
        assert.equal(headers["idempotency-key"], "create-1");
        assert.notInclude(url, KEY);
      }
      yield* drivers.stop(route, target);
      assert.isTrue(posts().at(-1)?.url.endsWith("/sandboxes/bx_aaaaaaa2/stop"));
      assert.isEmpty((yield* calls).filter((call) => call.includes(" ssh ")));
    }),
  );
});
