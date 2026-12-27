// Replays the envelopes of sbx 0.48 and boat 1.0.180 through stand-in CLIs. Nothing here contacts a
// provider, so none of it is evidence about a live one.
// oxlint-disable effecttsgo/node-builtin-import -- The stand-ins are real executables, so every spawned command is recorded.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import {
  ComputeAdapterId,
  ComputeOperationId,
  ComputeProviderInstanceId,
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  ThreadId,
  type ComputeAdapter,
  type ComputeFailure,
  type ComputeProvider,
  type ComputeProvision,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { ComputeRoute, ComputeWorkspaceAccess } from "./ComputePorts.ts";
import { digest, failure, operationId, OWN_DISK, ref } from "./Core.ts";
import { make } from "./Drivers.ts";
import { type NoStarts, sandboxName } from "./SandboxProvider.ts";
import { NO_DISK } from "./worker/Bootstrap.ts";
import { chunkBytes, workspaceFolder } from "./workspace/Blobs.ts";
import { send as sendBlob } from "./workspace/Transfer.ts";
import { CopyMoved } from "./WorkspaceAccess.ts";

const environmentId = EnvironmentId.make("host");
const KEY = "boat_secret_value";
const GIB = 1024 ** 3;
const live = ProcessRunner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

const boatRow = (id: string, state: string) => ({
  id: `bx_${id}`,
  name: "same name",
  state,
  type: "default",
  createdAt: "2026-12-20T10:00:00Z",
  env: { TOKEN: KEY },
});
const lastPage = { nextCursor: null, hasMore: false, limit: 200 };

const host = Effect.fn(function* () {
  const folder = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-compute-drivers-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const file = (name: string) => NodePath.join(folder, name);
  // Whole at once, since a stand-in may be reading it to write it back.
  const write = (name: string, value: unknown) =>
    Effect.promise(async () => {
      const whole = typeof value === "string" || Buffer.isBuffer(value);
      await NodeFSP.writeFile(file(`${name}.new`), whole ? value : JSON.stringify(value));
      await NodeFSP.rename(file(`${name}.new`), file(name));
    });
  const script = (name: string, body: string) =>
    Effect.promise(() =>
      NodeFSP.writeFile(file(name), `#!/bin/sh\ncd '${folder}'\n${body}\n`, { mode: 0o755 }),
    );
  yield* script(
    "sbx",
    `if [ "$2" = stop ] && [ ! -e stubborn ]; then
      sed -i 's/running/stopped/' sbx.json || exit 1
    fi
    echo "sbx $*" >> calls
    case "$2" in
      daemon) cat daemon.json ;;
      ls) [ ! -e slow ] || sleep 2; cat sbx.json ;;
      create)
        [ -e refuse ] && exit 1
        state=running; [ -e asleep ] && state=stopped
        printf '[{"id":"sb-new","name":"%s","status":"%s","created_at":"2026-12-21T22:00:00Z"}]' "$5" $state > sbx.json
        [ ! -e lost ] ;;
      settings)
        [ "$3" != set ] || printf '{"key":"%s","value":%s}' "$4" "$5" > browser.json
        cat browser.json ;;
      exec)
        [ -e boot ] || exit 125
        cat boot >&2
        read -r line && echo "released $line" >> calls
        if [ -s says ]; then
          said=$(head -n 1 says)
          # Before it is said, since the driver may end this as soon as it reads it.
          sed -i 1d says
          echo "$said" >&2 && sleep 0.2 && echo "$said" && exit 0
        fi
        [ -e worker.mjs ] || exit 1
        exec '${process.execPath}' worker.mjs "$*" "$line" ;;
    esac`,
  );
  yield* script(
    "boat",
    `echo "boat $*" >> calls
    case "$3" in
      list)
        [ -e signedOut ] && cat signedOut && exit 1
        cat boat.json ;;
      limits)
        printf '%s|%s|%s\n' "$BOAT_API_KEY" "$XDG_CONFIG_HOME" "$BOAT_ORG" >> accounts
        [ -e signedOut ] && cat signedOut && exit 1
        [ -e frees ] && [ "$(date +%s%3N)" -ge "$(cat frees)" ] && cp after.json limits.json
        cat limits.json ;;
      status) printf '{"account":{"signedIn":true,"identifier":"%s"}}' "\${BOAT_API_KEY:-machine}" ;;
      new)
        [ -e refusal ] && cat refusal && exit 1
        [ -e nowhere ] && exit 1
        [ -e after.json ] && cp after.json limits.json
        state=provisioning; [ -e worker.mjs ] && state=ready
        id=bx_aaaaaaa2; others=
        [ -e first ] && id=bx_aaaaaaa3 && others=",$(cat first)"
        printf '{"id":"%s","name":"brisk-otter","state":"'$state'","type":"%s","createdAt":"2026-12-21T22:00:00Z","labels":{"%s":"%s"}}' $id "$5" "\${12%%=*}" "\${12#*=}" > first.new
        printf '{"sandboxes":[%s%s],"pageInfo":{"nextCursor":null,"hasMore":false}}' "$(cat first.new)" "$others" > boat.json
        mv first.new first
        echo '{"event":"created","id":"bx_aaaaaaa2"}'
        [ ! -e lost ] ;;
      stop) sed -i 's/"state":"[a-z]*"/"state":"stopping"/' boat.json ;;
      extend) [ ! -e refusal ] || { cat refusal; exit 1; } ;;
      files)
        [ -e worker.mjs ] || exit 1
        [ -e cut ] && head -c 1000 "$6" > "home$(basename "$7")" && exit 0
        case "$7" in
          */.t3-worker-*)
            [ ! -e line ] || exit 1
            [ ! -e damages ] || { echo other > "home$(basename "$7")"; exit 0; } ;;
          *-1-[1-3])
            [ -e hangs ] && rm hangs && exec sleep 60
            [ -e fails ] && rm fails && exit 1
            [ ! -e refuses ] || exit 1 ;;
        esac
        cp "$6" "home$(basename "$7")" ;;
      *) [ "$2" = ssh ] || exit 1
        # As ssh-keygen under the first call on a machine, and under any beside it.
        [ -e key ] || { sleep 0.3; touch key; echo "Generating public/private ed25519 key pair."; }
        [ -e worker.mjs ] || exit 1
        case "$4" in
          *modprobe*) exit 0 ;;
          *supervise*)
            cat boot >&2
            read -r line
            echo "$line" >> went
            case "$line" in "go 0 "*)
              # The script's own lines that take the file, with a stand-in for tar.
              mkdir -p guest
              { echo 'set -eu; worker_bytes=0; unpack_worker() { cat "$2" >> unpacked; }'
                printf %s "$4" | sed -n '/^if \\[ $worker_bytes = 0/,/^fi$/p'
              } | sed "s#/home/user/#$PWD/home#g; s#/var/lib/t3-compute#$PWD/guest#g" | sh || exit 1
            esac
            exec '${process.execPath}' worker.mjs "$4" "$line" ;;
        esac
        mkdir -p bin && printf '#!/bin/sh\nshift; exec "$@"\n' > bin/sudo && chmod +x bin/sudo
cut -d' ' -f2 boot > boot_id
        PATH="$PWD/bin:$PATH" sh -c "$(printf %s "$4" | sed "s#/home/user/#$PWD/home#g; s#/var/lib/t3-compute#$PWD/guest#g; s#/proc/sys/kernel/random#$PWD#")" ;;
    esac`,
  );
  yield* write("limits.json", { canStart: true, nextStartDollars: 0 });
  yield* write("daemon.json", { status: "running", socket: "/run/sandboxd.sock" });
  yield* write("browser.json", { key: "browser.enabled", value: false });
  yield* write("sbx.json", []);
  yield* write("boat.json", { ok: true, type: "sandbox.list", sandboxes: [], pageInfo: lastPage });
  yield* Effect.promise(() => NodeFSP.writeFile(file("calls"), ""));

  /** Builds the drivers again on the same state folder, as a restarted server would. */
  const startWith = (added: ReadonlyArray<ComputeAdapter>, boat = file("boat")) =>
    make({
      environmentId,
      sbx: file("sbx"),
      boat,
      added,
      worker: new TextEncoder().encode("worker"),
      node: () => Effect.succeed(file("node.tar")),
    }).pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(Layer.provideMerge(ServerConfig.layerTest(folder, folder))),
      ),
    );
  const start = startWith([]);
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
  /** Ends the stand-in worker, as a broken connection would. */
  const dropPipe = Effect.promise(async () =>
    process.kill(Number(await NodeFSP.readFile(file("pid"), "utf8")), "SIGKILL"),
  );
  const { stateDir } = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(folder, folder)),
  );
  return {
    stateDir,
    start,
    startWith,
    write,
    script,
    dropPipe,
    calls,
    called,
    folder,
    list: yield* list.pipe(Effect.provide(ServerConfig.layerTest(folder, folder))),
  };
});

/** A guest that takes its archives and answers, in place of the real one. It lives as long as its pipe. */
const WORKER = `
import * as fs from "node:fs";
const [, targetId, generation] = /supervise (\\S+) (\\d+)/.exec(process.argv[2]) ?? [];
const [, worker, node] = process.argv[3].split(" ").map(Number);
const target = { targetId, generation: Number(generation) };
const say = (frame) => console.log(JSON.stringify(frame));
let archives = worker + node;
let held = "";
const ready = () => {
  fs.writeFileSync("pid", String(process.pid));
  fs.appendFileSync("calls", "installed\\n");
  if (!fs.existsSync("stuck")) say({ kind: "ready", version: 1, target });
};
if (!archives) ready();
const stage = async ({ workspaceId }, { digest, offset, base64, final }) => {
  const { openBlobs, workspaceFolder } = await import("${import.meta.dirname}/workspace/Blobs.ts");
  const blobs = await openBlobs("guest/" + workspaceFolder(workspaceId) + "/blobs");
  fs.appendFileSync("calls", final ? "final\\n" : "chunk\\n");
  await blobs.stage(digest, offset, Buffer.from(base64, "base64"), final);
};
process.stdin.on("end", () => process.exit(0)).on("data", (data) => {
  if (archives > 0) {
    archives -= data.length;
    if (archives <= 0) ready();
    return;
  }
  const lines = (held + data).split("\\n");
  held = lines.pop();
  for (const line of lines) {
    const { version, operationId, command } = JSON.parse(line);
    // As behind a long copy: the measurement waits, and answers to the copy still come in.
    if (command?.kind === "sample" && fs.existsSync("busy")) {
      say({ kind: "result", version, operationId: "copy", target, result: { kind: "ack" } });
      continue;
    }
    if (command?.kind === "fetchBlob") {
      const failure = { _tag: "ComputeFailure", code: "not_found", reason: "digest" };
      say({ kind: "failure", version, operationId, target, failure });
      continue;
    }
    if (command?.kind === "stageBlob") {
      stage(JSON.parse(line).context, command).then(
        () => say({ kind: "result", version, operationId, target, result: { kind: "ack" } }),
        ({ code, reason }) => {
          const failure = { _tag: "ComputeFailure", code, reason };
          say({ kind: "failure", version, operationId, target, failure });
        },
      );
      continue;
    }
    const total = { cpuMillicores: 1000, memoryBytes: 1024, diskBytes: 1024 };
    const sample = { sampledAtMs: 1, receivedAtMs: 1, total, available: total };
    say({ kind: "result", version, operationId, target, result: { kind: "sample", sample } });
  }
});
`;
const bootOf = (id: string, uptime = 9999) =>
  `t3-boot ${id}d0f081b-6b5f-4811-ad95-e963dae24b7a ${uptime.toFixed(2)} x86_64 none\n`;

type Drivers = Effect.Success<ReturnType<typeof make>>;
const routeTo = Effect.fn(function* (drivers: Drivers, provider: ComputeProvider) {
  return {
    adapter: yield* drivers.enrolled(
      environmentId,
      ComputeAdapterId.make(`${provider}:${environmentId}`),
    ),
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
  it.effect("lists no Boat it did not make and never starts one, also after a restart", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      const states = ["stopped", "STOPPED", "cancelled", "stopped"];
      yield* write("boat.json", {
        ok: true,
        type: "sandbox.list",
        sandboxes: states.map((state, at) => boatRow(`aaaaaaa${at + 2}`, state)),
        pageInfo: lastPage,
      });
      for (let run = 0; run < 2; run++) {
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "boat");
        assert.deepEqual(route.adapter.capabilities, ["inventory", "channel", "create", "stop"]);
        assert.deepEqual(yield* drivers.inventory(route), []);
      }
      const all = yield* calls;
      assert.equal(all.length, 2);
      for (const call of all) assert.match(call, READ_ONLY);
    }),
  );

  it.effect("sees a provider's command as soon as it is installed", () =>
    Effect.gen(function* () {
      const { startWith, folder } = yield* host();
      const command = "boat-installed-later";
      const installed = Effect.gen(function* () {
        const drivers = yield* startWith([], command);
        const look = Effect.map(drivers.kinds, ([, boat]) => boat?.installed);
        const before = yield* look;
        yield* Effect.promise(() =>
          NodeFSP.copyFile(NodePath.join(folder, "boat"), NodePath.join(folder, command)),
        );
        return [before, yield* look];
      }).pipe(Effect.provideService(HostProcess.Environment, { PATH: folder }));
      assert.deepEqual(yield* installed, [false, true]);
    }),
  );
  it.effect("keeps two Boat accounts apart, each with its own key and folder", () =>
    Effect.gen(function* () {
      const { start, startWith, write, calls, folder, stateDir } = yield* host();
      yield* write("limits.json", {
        nextStartDollars: 0,
        maxActiveSandboxes: 5,
        activeSandboxes: 2,
        machineTypes: [{ type: "large", available: false }],
        planIncluded: { vmHoursRemaining: 12.5, periodEnd: "2100-01-01T00:00:00Z" },
        last24hUsageSeconds: 25 * 3600,
        starts: { unlimited: false, day: { limit: 1408, used: 1400, remaining: 8 } },
      });
      const drivers = yield* start;
      const id = ComputeProviderInstanceId.make("boat-work");
      const adapterId = ComputeAdapterId.make(`${id}:${environmentId}`);
      const boatId = ComputeAdapterId.make(`boat:${environmentId}`);
      const tried = yield* drivers.test("boat", { by: "key", key: KEY });
      assert.deepInclude(tried, { account: KEY, canStart: 3, startsLeft: 8, hoursLeft: 12.5 });
      const half = (yield* Clock.currentTimeMillis) + 12 * 3_600_000;
      assert.closeTo(tried.hoursRunOutAtMs ?? 0, half, 60_000);
      assert.deepEqual(
        tried.sizes.flatMap((size) => (size.unavailable ? [size.product] : [])),
        ["large"],
      );
      assert.equal((yield* failed(drivers.check(adapterId))).code, "unsupported_surface");

      const hours = Effect.fn(function* (vmHoursRemaining: number, more: Record<string, unknown>) {
        const periodEnd = "2100-01-01T00:00:00Z";
        const planIncluded = { vmHoursRemaining, periodEnd, ...more };
        yield* write("limits.json", { nextStartDollars: 0, planIncluded, ...more });
        const { hoursRunOutAtMs, hoursRenewAtMs } = yield* drivers.check(boatId);
        return hoursRunOutAtMs ?? hoursRenewAtMs;
      });
      assert.equal(yield* hours(12, {}), Date.UTC(2100, 0, 1));
      assert.isUndefined(yield* hours(12, { subscriptionCancelAtPeriodEnd: true }));
      assert.isUndefined(yield* hours(12, { periodEnd: "2020-01-01T00:00:00Z" }));
      assert.isUndefined(yield* hours(0, { last24hUsageSeconds: 3600 }));

      yield* drivers.use(id, "boat", { by: "key", key: KEY });
      const accounts = Effect.promise(async () =>
        (await NodeFSP.readFile(NodePath.join(folder, "accounts"), "utf8")).trim().split("\n"),
      );
      const own = NodePath.join(stateDir, "compute-accounts", id);
      assert.equal((yield* drivers.check(adapterId)).account, KEY);
      assert.equal((yield* accounts).at(-1), `${KEY}|${own}|`);
      assert.equal((yield* drivers.check(boatId)).account, "machine");
      assert.notInclude((yield* accounts).at(-1), KEY);
      const { mode } = yield* Effect.promise(() => NodeFSP.stat(own));
      assert.equal(mode & 0o777, 0o700);

      const added: ComputeAdapter = {
        ...(yield* drivers.enrolled(environmentId, adapterId)),
        account: { by: "key" },
      };
      const restarted = yield* startWith([added]);
      assert.equal((yield* restarted.check(adapterId)).account, KEY);
      yield* restarted.forget(id);
      assert.isFalse(NodeFS.existsSync(own));
      // Its key is gone, and nothing falls back to the machine's own account.
      const without = yield* startWith([added]);
      yield* without.check(adapterId).pipe(Effect.ignore);
      assert.equal((yield* accounts).at(-1), `|${own}|`);
      assert.notInclude((yield* calls).join("\n"), KEY);
    }),
  );

  it.effect("asks Docker for no more than this host has", () =>
    Effect.gen(function* () {
      const { start, calls } = yield* host();
      const drivers = yield* start;
      const resources = { cpuMillicores: 9_999_000, memoryBytes: 2 ** 50, diskBytes: GIB };
      yield* drivers.create(yield* routeTo(drivers, "sbx"), yield* provision("sbx", { resources }));
      const [create = ""] = (yield* calls).filter((call) => call.includes(" create "));
      const memory = Math.floor(NodeOS.totalmem() / 2 / 1024 ** 2);
      assert.include(create, ` --cpus ${NodeOS.availableParallelism()} --memory ${memory}m `);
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
        assert.equal((yield* calls).filter((call) => call.includes(" exec ")).length, 4);
        assert.equal((yield* calls).filter((call) => call.includes(" create ")).length, 1);
        const before = (yield* calls).length;
        const [stopped] = yield* drivers.inventory(route);
        assert.deepInclude(stopped, { status: "stopped", connection: "lost" });
        assert.equal((yield* failed(drivers.channel(route, target))).reason, "generation");

        const restarted = yield* start;
        const [known] = yield* restarted.inventory(route);
        assert.deepInclude(known, { targetId: target.targetId, generation: 1 });
        assert.equal((yield* failed(restarted.channel(route, target))).reason, "generation");
        for (const call of (yield* calls).slice(before)) assert.match(call, READ_ONLY);
      }),
  );

  it.effect("runs nothing in a sandbox that stopped or restarted during its create", () =>
    Effect.gen(function* () {
      const attempt = Effect.fn(function* (files: Record<string, string>) {
        const { start, write, calls, called } = yield* host();
        for (const [name, value] of Object.entries(files)) yield* write(name, value);
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const { name } = yield* drivers.create(route, yield* provision("sbx"));
        const stop = `sbx --no-input stop ${name} --json`;
        return { calls, stopped: called(stop) };
      });
      const older = yield* attempt({ boot: bootOf("7") });
      yield* older.stopped;
      assert.include(yield* older.calls, "released go 6 0");

      // Its exec started it: the guest booted after the listing that called it running.
      const woken = yield* attempt({ boot: bootOf("7", 0) });
      yield* woken.stopped;
      const seen = yield* woken.calls;
      assert.equal(seen.filter((call) => call.includes(" exec ")).length, 1);
      assert.isFalse(seen.some((call) => call.startsWith("released")));

      const asleep = yield* attempt({ boot: bootOf("7"), asleep: "" });
      yield* asleep.stopped.pipe(Effect.timeoutOption("1 second"));
      assert.isFalse((yield* asleep.calls).some((call) => call.includes(" exec ")));
    }),
  );

  /** A Docker sandbox whose worker was ready when its server ended. */
  const interrupted = Effect.fn(function* () {
    const parts = yield* host();
    const { start, write } = parts;
    yield* write("worker.mjs", WORKER);
    yield* write("node.tar", "node");
    yield* write("boot", bootOf("7"));
    const { target, name } = yield* Effect.gen(function* () {
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "sbx");
      const target = yield* drivers.create(route, yield* provision("sbx"));
      assert.equal(target.connection, "connecting");
      yield* drivers.channel(route, target);
      const [row] = yield* drivers.inventory(route);
      assert.deepInclude(row, { channelReady: true, connection: "ready" });
      return { target, name: target.name };
    }).pipe(Effect.scoped);
    const row = { id: "sb-new", name, status: "running", created_at: "2026-12-21T22:00:00Z" };
    const before = (yield* parts.calls).length;
    const since = parts.calls.pipe(Effect.map((all) => all.slice(before)));
    const attach = Effect.gen(function* () {
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "sbx");
      return { drivers, route, channel: drivers.channel(route, target) };
    });
    return { ...parts, target, row, before, since, attach };
  });
  const count = (all: readonly string[], line: string) =>
    all.filter((call) => call === line).length;

  it.effect("attaches once to a sandbox that still runs, after a restart and after a drop", () =>
    Effect.gen(function* () {
      const { target, since, attach, called, calls, dropPipe } = yield* interrupted();
      const { drivers, route, channel } = yield* attach;
      const [first, second] = yield* Effect.all([channel, channel], { concurrency: 2 });
      assert.strictEqual(first, second);
      assert.include(yield* since, "released go 6 4");
      assert.equal(count(yield* since, "installed"), 1);
      const [row] = yield* drivers.inventory(route);
      assert.deepInclude(row, { generation: target.generation, connection: "ready" });

      const connected = (yield* calls).length;
      yield* dropPipe;
      yield* called("installed", connected);
      assert.notStrictEqual(yield* channel, first);
      assert.equal(count(yield* since, "installed"), 2);
      assert.isFalse((yield* since).some((call) => / (?:create|stop) /.test(call)));
    }),
  );

  it.effect("counts a worker as there while a copy holds up its measurement", () =>
    Effect.gen(function* () {
      const { attach, write } = yield* interrupted();
      const { drivers, route, channel } = yield* attach;
      yield* channel;
      const [before] = yield* drivers.inventory(route);
      yield* write("busy", "");
      const [during] = yield* drivers.inventory(route);
      assert.deepInclude(during, { channelReady: true, connection: "ready" });
      assert.deepEqual(during?.sample, before?.sample);
    }),
  );

  it.effect("says that it is connecting from the start, also while the provider is slow", () =>
    Effect.gen(function* () {
      const { attach, write } = yield* interrupted();
      yield* write("slow", "");
      yield* write("stuck", "");
      const { drivers, route } = yield* attach;
      const [row] = yield* drivers.inventory(route);
      assert.deepInclude(row, { status: "running", channelReady: false, connection: "connecting" });
    }),
  );

  /** Finds how the only sandbox is connected, as if so many minutes had gone by. */
  const looksAt = Effect.fnUntraced(function* (drivers: Drivers, route: ComputeRoute) {
    const clock = yield* Clock.Clock;
    return (minute: number) => {
      const at = () => clock.currentTimeMillisUnsafe() + minute * 60_000;
      return Effect.map(
        drivers.inventory(route).pipe(
          Effect.provideService(Clock.Clock, {
            currentTimeMillisUnsafe: at,
            currentTimeMillis: Effect.sync(at),
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            // The wait for a measurement that never comes.
            sleep: (duration) =>
              Duration.toMillis(duration) === 5000 ? Effect.void : clock.sleep(duration),
          }),
        ),
        ([row]) => row?.connection,
      );
    };
  });

  it.effect("gives one up that stays silent for five minutes, until it answers after all", () =>
    Effect.gen(function* () {
      const { attach, write, folder, before, called, dropPipe } = yield* interrupted();
      yield* write("stuck", "");
      const { drivers, route, channel } = yield* attach;
      yield* called("installed", before);
      const look = yield* looksAt(drivers, route);
      // Nobody looked between the fourth minute and the eighth, so it counts from there again.
      const seen = yield* Effect.forEach([0, 1, 2, 3, 4, 8, 9, 10, 11, 12, 13.1], look);
      assert.deepEqual(seen, ["connecting", ...Array(9).fill("unreachable"), "lost"]);
      // A restart of T3 doesn't start the five minutes over.
      const restarted = yield* attach;
      assert.equal(yield* (yield* looksAt(restarted.drivers, restarted.route))(13.2), "lost");

      yield* Effect.promise(() => NodeFSP.rm(NodePath.join(folder, "stuck")));
      yield* dropPipe;
      yield* channel;
      const [row] = yield* drivers.inventory(route);
      assert.equal(row?.connection, "ready");
      assert.notProperty(row, "silentSinceMs");
    }),
  );

  it.effect("counts a silence on from before when a sandbox answers only for a moment", () =>
    Effect.gen(function* () {
      const { attach, write, folder, before, called, dropPipe } = yield* interrupted();
      yield* write("stuck", "");
      const { drivers, route, channel } = yield* attach;
      yield* called("installed", before);
      const look = yield* looksAt(drivers, route);
      yield* Effect.forEach([-4, -2.1, -0.2], look);
      yield* Effect.promise(() => NodeFSP.rm(NodePath.join(folder, "stuck")));
      yield* dropPipe;
      yield* channel;
      const [row] = yield* drivers.inventory(route);
      assert.equal(row?.connection, "ready");
      assert.deepEqual(yield* Effect.forEach([0.8, 1.6], look), ["unreachable", "lost"]);
    }),
  );

  it.effect("lets go of a call that waits on the open line of one it gives up", () =>
    Effect.gen(function* () {
      const { attach, write, folder, target, calls, called } = yield* interrupted();
      const { drivers, route, channel } = yield* attach;
      const { request } = yield* channel;
      // A new connection that worked would replace the silent one by itself.
      yield* Effect.promise(() => NodeFSP.rm(NodePath.join(folder, "boot")));
      const pid = yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(folder, "pid")));
      process.kill(Number(pid), "SIGSTOP");
      const command = yield* request({
        version: 1,
        operationId: operationId(),
        target,
        context: {
          threadId: ThreadId.make("thread"),
          bindingRevision: 1,
          policyRevision: 1,
          workspaceId: ComputeWorkspaceId.make("workspace"),
          roots: ["/"],
        },
        command: { kind: "sample" },
      }).pipe(failed, Effect.forkChild({ startImmediately: true }));
      const before = (yield* calls).length;
      const look = yield* looksAt(drivers, route);
      assert.deepEqual(yield* Effect.forEach([1, 2.5, 4, 5.5], look), Array(4).fill("unreachable"));
      assert.isUndefined(command.pollUnsafe());
      assert.equal(yield* look(6.1), "lost");
      assert.deepEqual(yield* Fiber.join(command), { code: "unavailable", reason: "channel" });

      yield* write("boot", bootOf("7"));
      yield* called("installed", before);
      yield* channel;
      const [row] = yield* drivers.inventory(route);
      assert.equal(row?.connection, "ready");
    }),
  );

  it.effect("never wakes a sandbox that stopped, nor uses one that was started again", () =>
    Effect.gen(function* () {
      const asleep = yield* interrupted();
      yield* asleep.write("sbx.json", [{ ...asleep.row, status: "stopped" }]);
      const later = yield* interrupted();
      yield* later.write("boot", bootOf("8"));
      // It stops after the listing, so the exec itself starts it.
      const between = yield* interrupted();
      yield* between.write("boot", bootOf("8", 0));
      for (const { attach, since, target, write, row } of [asleep, later, between]) {
        const { drivers, route, channel } = yield* attach;
        assert.deepEqual(yield* failed(channel), { code: "unavailable", reason: "generation" });
        const calls = yield* since;
        assert.isFalse(calls.some((call) => /^(?:released|installed)/.test(call)));
        const at = [asleep, later, between].findIndex((one) => one.target === target);
        assert.equal(calls.filter((call) => call.includes(" exec ")).length, at === 0 ? 0 : 1);
        assert.equal(count(calls, `sbx --no-input stop ${target.name} --json`), at === 2 ? 1 : 0);
        yield* write("sbx.json", [row]);
        const [found] = yield* drivers.inventory(route);
        assert.deepInclude(found, { status: "running", connection: "lost" });
      }
    }),
  );

  it.effect("stops a sandbox while it attaches, and tries nothing after that", () =>
    Effect.gen(function* () {
      const { attach, write, called, before, since, target } = yield* interrupted();
      yield* write("stuck", "");
      const { drivers, route, channel } = yield* attach;
      const waiting = yield* Effect.forkChild(failed(channel));
      yield* called("installed", before);
      yield* drivers.stop(route, target);
      assert.equal((yield* Fiber.join(waiting)).reason, "generation");
      const [found] = yield* drivers.inventory(route);
      assert.deepInclude(found, { status: "stopped", connection: "lost" });
      assert.equal(count(yield* since, `sbx --no-input stop ${target.name} --json`), 1);
      assert.equal(count(yield* since, "installed"), 1);
    }),
  );

  it.effect("tries a first worker again in the same sandbox, and logs what came instead", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      yield* write("worker.mjs", WORKER);
      yield* write("node.tar", "node");
      yield* write("boot", bootOf("7"));
      yield* write("says", `Hello ${KEY}${KEY} at 10.1.2.3 or 2001:db8::7\nHello again\n`);
      const logged: unknown[] = [];
      const logger = Logger.make(({ message }) => logged.push(message));
      const { drivers, route, target } = yield* Effect.gen(function* () {
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const target = yield* drivers.create(route, yield* provision("sbx"));
        yield* drivers.channel(route, target);
        return { drivers, route, target };
      }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      const [row] = yield* drivers.inventory(route);
      assert.deepInclude(row, { targetId: target.targetId, generation: 1, connection: "ready" });
      const all = yield* calls;
      assert.equal(all.filter((call) => call.includes(" create ")).length, 1);
      assert.equal(all.filter((call) => call.includes(" exec ")).length, 3);
      assert.equal(count(all, "installed"), 1);
      assert.isFalse(all.some((call) => call.includes(" stop ")));
      assert.notProperty(target, "ownDisk");
      assert.notInclude(all.join("\n"), OWN_DISK);
      const said = "Hello … at … or …";
      assert.deepEqual(logged[0], [
        "A new sandbox's worker did not start, trying again",
        {
          targetId: target.targetId,
          code: "unavailable",
          reason: "protocol",
          step: "start",
          stdout: `${said}\n`,
          stderr: said,
        },
      ]);
    }),
  );

  it.effect("ends the tries for a new sandbox that is stopped between two of them", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      yield* write("worker.mjs", WORKER);
      yield* write("boot", bootOf("7"));
      yield* write("says", "Hello\n".repeat(9));
      const clock = yield* Clock.Clock;
      const pausing = yield* Deferred.make<void>();
      let ended = false;
      // The pause before the second try lasts until something ends it.
      const pause = Deferred.succeed(pausing, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => (ended = true))),
      );
      yield* Effect.gen(function* () {
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const target = yield* drivers.create(route, yield* provision("sbx"));
        yield* Deferred.await(pausing);
        yield* drivers.stop(route, target);
        assert.isTrue(ended);
        const [row] = yield* drivers.inventory(route);
        assert.deepInclude(row, { status: "stopped", connection: "lost" });
        assert.equal((yield* failed(drivers.channel(route, target))).reason, "generation");
        const all = yield* calls;
        assert.equal(all.filter((call) => call.includes(" exec ")).length, 1);
        assert.equal(count(all, `sbx --no-input stop ${target.name} --json`), 1);
      }).pipe(
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeMillis: clock.currentTimeMillis,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          currentTimeNanos: clock.currentTimeNanos,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          sleep: (duration) =>
            Duration.toMillis(duration) === 500 ? pause : clock.sleep(duration),
        }),
      );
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
      yield* drivers.closeBrowser("sbx");
      yield* drivers.closeBrowser("sbx");
      const all = yield* calls;
      assert.lengthOf(
        all.filter((call) => call === "sbx --no-input settings set browser.enabled false"),
        1,
      );
      yield* drivers.test("sbx", { by: "machine" });
    }),
  );

  it.effect("does not adopt a name collision or an ID that came back", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      yield* write("asleep", "");
      const { name } = yield* Effect.gen(function* () {
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const input = yield* provision("sbx");
        const target = yield* drivers.create(route, input);
        const again = yield* failed(drivers.create(route, input));
        assert.deepEqual(again, { code: "request_conflict", reason: "idempotency" });
        return target;
      }).pipe(Effect.scoped);
      assert.equal((yield* calls).filter((call) => call.includes(" create ")).length, 1);
      // Only a new sandbox is cleaned up in the background, which would put the old list back.
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "sbx");
      const row = { id: "sb-new", name, status: "running" };
      yield* write("sbx.json", [{ ...row, created_at: "2026-12-21T23:00:00Z" }]);
      assert.deepEqual(yield* drivers.inventory(route), []);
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
      assert.isFalse((yield* calls).slice(before).some((call) => call.includes(" create ")));
    }),
  );

  it.effect("asks a sandbox to stop for as long as the provider lists it as running", () =>
    Effect.gen(function* () {
      const { start, calls, called, write } = yield* host();
      yield* write("stubborn", "");
      const real = yield* Clock.Clock;
      const clock: Clock.Clock = Object.assign(Object.create(real), {
        sleep: (wait: Duration.Duration) =>
          Duration.toMillis(wait) === 60_000 ? Effect.void : real.sleep(wait),
      });
      const drivers = yield* start.pipe(Effect.provideService(Clock.Clock, clock));
      const route = yield* routeTo(drivers, "sbx");
      const { name } = yield* drivers.create(route, yield* provision("sbx", { ttlSeconds: 1 }));
      const stop = `sbx --no-input stop ${name} --json`;
      yield* called(stop);
      yield* called(stop, (yield* calls).indexOf(stop) + 1);
    }),
  );

  it.effect("stops an extended sbx sandbox at its new deadline, which a restart keeps", () =>
    Effect.gen(function* () {
      const { start, called, write } = yield* host();
      yield* write("worker.mjs", WORKER);
      yield* write("boot", bootOf("7"));
      yield* write("stubborn", "");
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "sbx");
      const target = yield* drivers.create(route, yield* provision("sbx", { ttlSeconds: 1 }));
      const first = target.expiresAtMs ?? 0;
      yield* drivers.extend(route, target, first + 1000);
      yield* drivers.extend(route, target, first);
      yield* called(`sbx --no-input stop ${target.name} --json`);
      assert.isAtLeast(yield* Clock.currentTimeMillis, first + 500);
      assert.deepEqual(yield* failed(drivers.extend(route, target, first + 60_000)), {
        code: "budget_exceeded",
        reason: "expired",
      });
      const [kept] = yield* (yield* start).inventory(route);
      assert.equal(kept?.expiresAtMs, first + 1000);
    }),
  );

  it.effect("stops a sandbox whose create got no answer at its deadline, after a restart too", () =>
    Effect.gen(function* () {
      const { start, calls, called, write } = yield* host();
      yield* write("lost", "");
      const name = yield* Effect.gen(function* () {
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "sbx");
        const input = yield* provision("sbx", { ttlSeconds: 1 });
        const lost = yield* failed(drivers.create(route, input));
        assert.deepEqual(lost, { code: "outcome_unknown", reason: "provider" });
        assert.deepEqual(yield* drivers.inventory(route), []);
        const name = sandboxName(input.operationId);
        yield* called(`sbx --no-input stop ${name} --json`);
        return name;
      }).pipe(Effect.scoped);
      const other = { id: "sb-other", name: `${name}0`, status: "running" };
      yield* write("sbx.json", [other, { id: "sb-new", name, status: "running" }]);
      const before = (yield* calls).length;
      yield* start;
      yield* called(`sbx --no-input stop ${name} --json`, before);
      for (const call of (yield* calls).slice(before))
        if (call !== `sbx --no-input stop ${name} --json`) assert.match(call, READ_ONLY);
    }),
  );

  it.effect("takes over the sandbox of a create without an answer, or says there is none", () =>
    Effect.gen(function* () {
      const { start, calls, write } = yield* host();
      // Without a worker T3 stops the sandbox, and the stand-in's list changes under this test.
      yield* write("worker.mjs", WORKER);
      yield* write("boot", bootOf("7"));
      yield* write("lost", "");
      const input = yield* provision("sbx");
      yield* Effect.gen(function* () {
        const drivers = yield* start;
        const lost = yield* failed(drivers.create(yield* routeTo(drivers, "sbx"), input));
        assert.equal(lost.code, "outcome_unknown");
      }).pipe(Effect.scoped);
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "sbx");
      const none = { code: "not_found", reason: "provider" } as const;
      const never = { ...input, operationId: ComputeOperationId.make("never sent") };
      assert.deepEqual(yield* failed(drivers.recover(route, never)), {
        code: "not_found",
        reason: "storage",
      });
      const [target, again] = yield* Effect.all(
        [drivers.recover(route, input), drivers.recover(route, input)],
        { concurrency: 2 },
      );
      assert.deepInclude(target, { resourceId: "sb-new", generation: 1 });
      assert.deepEqual(ref(again), ref(target));
      assert.equal((yield* calls).filter((call) => call.includes(" create ")).length, 1);
      yield* write("refuse", "");
      yield* write("sbx.json", []);
      const second = { ...input, operationId: ComputeOperationId.make("create-2") };
      assert.equal((yield* failed(drivers.create(route, second))).code, "outcome_unknown");
      assert.deepEqual(yield* failed(drivers.recover(route, second)), none);
      yield* write("sbx.json", [
        { id: "sb-late", name: sandboxName(second.operationId), status: "stopped" },
      ]);
      assert.deepEqual(yield* failed(drivers.recover(route, second)), {
        code: "not_found",
        reason: "expired",
      });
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
        const refused = { code: "unsupported_surface", reason: "storage" } as const;
        // An empty list would say that the sandboxes of all threads are gone.
        assert.deepEqual(yield* failed(drivers.inventory(route)), refused);
        const found = { targetId: ComputeTargetId.make("sb-old"), generation: 1 };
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
      const { start, calls } = yield* host();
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
      assert.deepEqual(yield* calls, []);
    }),
  );

  it.effect("rejects an incomplete or incompatible listing", () =>
    Effect.gen(function* () {
      const { start, write, script } = yield* host();
      const refused = { code: "unavailable", reason: "protocol" } as const;
      yield* write("asleep", "");
      const { name } = yield* Effect.gen(function* () {
        const drivers = yield* start;
        return yield* drivers.create(yield* routeTo(drivers, "sbx"), yield* provision("sbx"));
      }).pipe(Effect.scoped);
      // Only a new sandbox is cleaned up in the background, which would put the old list back.
      const drivers = yield* start;
      const sbx = yield* routeTo(drivers, "sbx");
      const boat = yield* routeTo(drivers, "boat");
      const row = { id: "sb-new", name, status: "Running", created_at: "2026-12-21T22:00:00Z" };
      for (const [status, shown] of [
        ["Running", "running"],
        ["hibernating", "unknown"],
      ]) {
        yield* write("sbx.json", [
          { ...row, status },
          { ...row, id: "sb-other" },
        ]);
        const statuses = (yield* drivers.inventory(sbx)).map((target) => target.status);
        assert.deepEqual(statuses, [shown]);
      }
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

  it.effect("creates a Boat sandbox once, by its login alone, and stops it", () =>
    Effect.gen(function* () {
      const { start, calls, called } = yield* host();
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      const input = yield* provision("boat");
      const target = yield* drivers.create(route, input);
      assert.deepInclude(target, { status: "starting", channelReady: false, ownDisk: true });
      assert.deepInclude(target.cost, { kind: "metered", rateRevision: 3, hourlyMicros: 36_000 });
      const all = yield* calls;
      const create = all.filter((call) => call.includes(" new "));
      assert.equal(create.length, 1);
      assert.match(
        create[0] ?? "",
        /^boat --no-update --json new --type default --ttl 3(?:600|599) --no-env --visibility private --label t3Operation=create-1 --name t3-[0-9a-f]{32}$/,
      );
      assert.deepEqual(yield* failed(drivers.create(route, input)), {
        code: "request_conflict",
        reason: "idempotency",
      });
      yield* drivers.stop(route, target);
      yield* called("boat --no-update --json stop bx_aaaaaaa2");
      const [stopped] = yield* drivers.inventory(route);
      assert.deepInclude(stopped, { status: "stopping" });
      assert.equal((yield* calls).filter((call) => call.includes(" new ")).length, 1);
    }),
  );

  it.effect("goes on with a Boat sandbox that got no disk for its threads, and logs why", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      yield* write("worker.mjs", WORKER);
      yield* write("boot", `${bootOf("7")}mount: no loop device\n${NO_DISK}\n`);
      const logged: unknown[] = [];
      const logger = Logger.make(({ message }) => logged.push(message));
      yield* Effect.gen(function* () {
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "boat");
        const target = yield* drivers.create(route, yield* provision("boat"));
        yield* drivers.channel(route, target);
        const [row] = yield* drivers.inventory(route);
        assert.deepInclude(row, { connection: "ready", ownDisk: true });
      }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      assert.include((yield* calls).join("\n"), `${OWN_DISK}.img`);
      assert.deepInclude(logged, [
        "A sandbox got no disk of its own for its threads",
        { name: "brisk-otter", reason: "mount: no loop device" },
      ]);
    }),
  );

  it.effect("keeps what Boat prints as it makes its SSH key from the first workers", () =>
    Effect.gen(function* () {
      const { start, write, calls, called } = yield* host();
      yield* write("worker.mjs", WORKER);
      yield* write("boot", bootOf("7"));
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      const input = yield* provision("boat");
      const connected = Effect.fn(function* (operation: string) {
        const operationId = ComputeOperationId.make(operation);
        const target = yield* drivers.create(route, { ...input, operationId });
        yield* drivers.channel(route, target);
        return target.resourceId;
      });
      const first = yield* Effect.forkChild(connected("create-1"));
      const steady = (id: string) =>
        `boat --no-update ssh ${id} sudo -n sh -c 'modprobe tcp_bbr && sysctl -w net.ipv4.tcp_congestion_control=bbr'`;
      yield* called(steady("bx_aaaaaaa2"));
      assert.equal(yield* connected("create-2"), "bx_aaaaaaa3");
      assert.equal(yield* Fiber.join(first), "bx_aaaaaaa2");
      const all = yield* calls;
      assert.equal(count(all, "installed"), 2);
      assert.equal(all.filter((call) => call.includes("supervise")).length, 2);
      assert.equal(count(all, steady("bx_aaaaaaa3")), 0);
    }),
  );

  it.effect("extends a Boat sandbox, or leaves its end as it was when Boat refuses", () =>
    Effect.gen(function* () {
      const { start, calls, write } = yield* host();
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      const target = yield* drivers.create(route, yield* provision("boat"));
      const untilMs = (target.expiresAtMs ?? 0) + 3_600_000;
      yield* drivers.extend(route, target, untilMs);
      const extended = (yield* calls).filter((call) => call.includes(" extend "));
      assert.equal(extended.length, 1);
      assert.match(
        extended[0]!,
        /^boat --no-update --json extend bx_aaaaaaa2 --ttl 7(?:200|1\d\d)$/,
      );
      // It may have the time after these, so what was paid for it stays paid.
      for (const lost of [`{"event":"error","status":502}`, "gone"]) {
        yield* write("refusal", lost);
        const error = yield* failed(drivers.extend(route, target, untilMs + 1000));
        assert.equal(error.code, "outcome_unknown");
      }
      yield* write("refusal", `{"event":"error","status":402}`);
      assert.deepEqual(yield* failed(drivers.extend(route, target, untilMs + 1000)), {
        code: "unavailable",
        reason: "quota",
      });
      const [listed] = yield* drivers.inventory(route);
      yield* write("signedOut", `{"event":"error","status":401}`);
      assert.deepEqual(yield* failed(drivers.extend(route, target, untilMs + 1000)), {
        code: "unavailable",
        reason: "signed_out",
      });
      assert.deepInclude(listed, { expiresAtMs: untilMs });
      assert.deepInclude(listed?.cost, { validUntilMs: untilMs });
    }),
  );

  it.effect("finds a Boat sandbox by its label when the answer to its create is lost", () =>
    Effect.gen(function* () {
      const { start, calls, write } = yield* host();
      yield* write("lost", "");
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      const target = yield* drivers.create(route, yield* provision("boat"));
      assert.deepInclude(target, { resourceId: "bx_aaaaaaa2" });
      assert.equal((yield* calls).filter((call) => call.includes(" new ")).length, 1);
    }),
  );

  it.effect("tells a refused Boat create from one that may still happen", () =>
    Effect.gen(function* () {
      const attempt = Effect.fn(function* (files: Record<string, unknown>) {
        const { start, write, calls } = yield* host();
        for (const [name, value] of Object.entries(files)) yield* write(name, value);
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "boat");
        const { code, reason, startsAgainAtMs } = yield* Effect.flip(
          drivers.create(route, yield* provision("boat")),
        );
        const error = { code, reason, ...(startsAgainAtMs && { startsAgainAtMs }) };
        return { error, sent: (yield* calls).filter((call) => call.includes(" new ")).length };
      });
      const refusal = (status: number) => ({
        refusal: { event: "error", code: "nope", error: `token ${KEY}`, status },
      });
      const used = {
        canStart: true,
        nextStartDollars: null,
        startBlockedReason: null,
        startWindowFull: { cause: "plan", freesAt: "2026-12-22T19:18:17.552Z", window: "day" },
      };
      const startsAgainAtMs = Date.UTC(2026, 11, 22, 19, 18, 17, 552);
      assert.deepEqual(yield* attempt({ "limits.json": used }), {
        error: { code: "busy", reason: "rate", startsAgainAtMs },
        sent: 0,
      });
      for (const [files, code, reason, sent] of [
        [{ "limits.json": { nextStartDollars: 0.03 } }, "busy", "rate", 0],
        [{ "limits.json": { canStart: true, nextStartDollars: null } }, "busy", "rate", 0],
        [{ "boat.json": "not signed in" }, "unavailable", "quota", 0],
        [{ signedOut: refusal(401).refusal }, "unavailable", "signed_out", 0],
        [refusal(401), "unavailable", "signed_out", 1],
        [refusal(429), "busy", "rate", 1],
        [{ refusal: { event: "error", code: "rate_limited" } }, "busy", "rate", 1],
        [refusal(403), "unavailable", "quota", 1],
      ] as const)
        assert.deepEqual(yield* attempt(files), { error: { code, reason }, sent });
    }),
  );

  it.effect("keeps the last starts of a Boat plan's day for what a person starts", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const hoursAgo = [30, 5, 23, 1];
      const madeAt = (hours: number) => now - hours * 3_600_000;
      const sandboxes = hoursAgo.map((hours, at) => ({
        ...boatRow(`aaaaaaa${at + 3}`, "stopped"),
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(madeAt(hours))),
      }));
      const attempt = Effect.fn(function* (
        day: { readonly limit: number; readonly remaining: unknown },
        changes: Partial<ComputeProvision> = { keepStarts: 100 },
        plan: Record<string, unknown> = {},
      ) {
        const { start, write } = yield* host();
        yield* write("limits.json", {
          nextStartDollars: 0,
          starts: { unlimited: false, day },
          ...plan,
        });
        yield* write("boat.json", { sandboxes, pageInfo: lastPage });
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "boat");
        return yield* drivers.create(route, yield* provision("boat", changes)).pipe(
          Effect.as("made"),
          Effect.catch(({ code, reason, startsKept, startsAgainAtMs }) =>
            Effect.succeed({ code, reason, startsKept, startsAgainAtMs }),
          ),
        );
      });
      const refused = { code: "busy", reason: "rate", startsKept: true } as const;
      const kept = (startsAgainAtMs: number) => ({ ...refused, startsAgainAtMs });
      const day = 24 * 3_600_000;
      assert.deepEqual(yield* attempt({ limit: 1408, remaining: 99 }), kept(madeAt(5) + day));
      const unknown = { ...refused, startsAgainAtMs: undefined };
      assert.deepEqual(yield* attempt({ limit: 1408, remaining: 90 }), unknown);
      // Boat names the first start that comes back, which is not one for a task.
      const used = (freesAt: number) => ({
        nextStartDollars: null,
        startWindowFull: { freesAt: DateTime.formatIso(DateTime.makeUnsafe(freesAt)) },
      });
      assert.deepEqual(yield* attempt({ limit: 4, remaining: 0 }, undefined, used(now)), {
        ...refused,
        startsAgainAtMs: madeAt(1) + day,
      });
      assert.deepEqual(
        yield* attempt({ limit: 1408, remaining: 0 }, undefined, used(now)),
        unknown,
      );
      assert.deepEqual(yield* attempt({ limit: 40, remaining: 20 }), kept(madeAt(23) + day));
      assert.equal(yield* attempt({ limit: 1408, remaining: 101 }), "made");
      assert.equal(yield* attempt({ limit: 1408, remaining: 1 }, {}), "made");
      const last = { limit: 1408, remaining: 99 };
      const wallet = { mode: "wallet", enabled: false };
      const paid = (balanceDollars: number, keepGoing: object = wallet) =>
        attempt(
          last,
          { keepStarts: 100, paidStartMicros: 70_000 },
          { keepGoing, wallet: { balanceDollars } },
        );
      assert.equal(yield* paid(0.07), "made");
      const mayBePaid = { keepGoing: wallet, wallet: { balanceDollars: 0.07 } };
      assert.deepEqual(yield* attempt(last, undefined, mayBePaid), kept(madeAt(5) + day));
      for (const left of [paid(0.06), paid(5, { mode: "invoice", enabled: true })])
        assert.deepEqual(yield* left, kept(madeAt(5) + day));
      const changed = { planIncluded: "none", last24hUsageSeconds: "1", canStart: "yes" };
      assert.equal(yield* attempt({ limit: 1408, remaining: "many" }, undefined, changed), "made");
    }),
  );

  it.effect("starts beyond a Boat plan only for a price that surely comes from the wallet", () =>
    Effect.gen(function* () {
      const paid = {
        canStart: true,
        nextStartDollars: 0.07,
        keepGoing: { mode: "wallet", enabled: false },
        wallet: { balanceDollars: 0.07 },
        starts: { unlimited: false, day: { limit: 1408, remaining: 0 } },
        startWindowFull: {
          freesAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
        },
      };
      const attempt = Effect.fn(function* (
        plan: Record<string, unknown>,
        changes: Partial<ComputeProvision> = {},
      ) {
        const { start, write, calls } = yield* host();
        yield* write("limits.json", { ...paid, ...plan });
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "boat");
        const asked: number[] = [];
        const pay = ({ extraStart }: NoStarts, reserve: boolean) =>
          Effect.sync(() => void (reserve && asked.push(extraStart?.micros ?? 0)));
        yield* drivers.create(route, yield* provision("boat", changes), pay).pipe(Effect.ignore);
        const sent = (yield* calls).filter((call) => call.includes(" new ")).length;
        const { extraStartMicros } = yield* drivers.check(route.adapter.adapterId);
        return [asked, sent, extraStartMicros];
      });
      const keepStarts = 100;
      assert.deepEqual(yield* attempt({}), [[70_000], 1, 70_000]);
      assert.deepEqual(yield* attempt({}, { keepStarts }), [[70_000], 1, 70_000]);
      for (const plan of [
        { nextStartDollars: null },
        { canStart: false },
        { keepGoing: { mode: "invoice", enabled: false } },
        { keepGoing: { mode: "wallet", enabled: true } },
        { keepGoing: { mode: "wallet" } },
        { keepGoing: null },
        { wallet: { balanceDollars: 0.06 } },
        { wallet: { balanceDollars: null } },
        { wallet: undefined },
      ])
        assert.deepEqual(yield* attempt(plan), [[], 0, undefined], JSON.stringify(plan));
      // The hour is used up, and of the day those are left that are a person's.
      const kept = { starts: { ...paid.starts, day: { limit: 1408, remaining: 60 } } };
      assert.deepEqual((yield* attempt(kept, { keepStarts })).slice(0, 2), [[], 0]);
      assert.deepEqual((yield* attempt(kept)).slice(0, 2), [[70_000], 1]);
    }),
  );

  it.effect("never lets two starts at once pass on what Boat said before the first", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      const starts = { unlimited: false, day: { limit: 1408, remaining: 1 } };
      yield* write("limits.json", { nextStartDollars: 0, starts });
      yield* write("after.json", {
        nextStartDollars: 0.03,
        keepGoing: { mode: "wallet", enabled: false },
        wallet: { balanceDollars: 50 },
      });
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      const asked: unknown[] = [];
      const pay = (none: NoStarts, reserve: boolean) =>
        Effect.suspend(() => {
          asked.push([none, reserve]);
          return Effect.fail(failure("busy", "rate"));
        });
      yield* Effect.forEach(
        ["create-1", "create-2"],
        (id) =>
          Effect.flatMap(provision("boat", { operationId: ComputeOperationId.make(id) }), (input) =>
            drivers.create(route, input, pay),
          ).pipe(Effect.ignore),
        { concurrency: 2 },
      );
      assert.deepEqual(asked, [[{ extraStart: { micros: 30_000 } }, true]]);
      assert.equal((yield* calls).filter((call) => call.includes(" new ")).length, 1);
      // One that may not pay is refused before it waits for any other.
      yield* drivers
        .create(route, yield* provision("boat", { operationId: operationId() }), pay)
        .pipe(Effect.flip);
      assert.deepEqual(asked.slice(1), [[{ extraStart: { micros: 30_000 } }, false]]);
    }),
  );

  it.effect("waits for an included start that is back in a moment instead of paying", () =>
    Effect.gen(function* () {
      const { start, write, calls } = yield* host();
      const starts = { unlimited: false, day: { limit: 1408, remaining: 900 } };
      const freesAt = (yield* Clock.currentTimeMillis) + 900;
      yield* write("frees", String(freesAt));
      yield* write("after.json", { nextStartDollars: 0, starts });
      yield* write("limits.json", {
        nextStartDollars: 0.03,
        starts,
        keepGoing: { mode: "wallet", enabled: false },
        wallet: { balanceDollars: 50 },
        startWindowFull: { freesAt: DateTime.formatIso(DateTime.makeUnsafe(freesAt)) },
      });
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      const asked: boolean[] = [];
      const pay = (_: NoStarts, reserve: boolean) => Effect.sync(() => void asked.push(reserve));
      yield* drivers.create(route, yield* provision("boat"), pay);
      assert.deepEqual(asked, [false]);
      assert.equal((yield* calls).filter((call) => call.includes(" new ")).length, 1);
    }),
  );

  it.effect("stops a Boat sandbox that turns up after its create was given up", () =>
    Effect.gen(function* () {
      const { start, write, calls, called } = yield* host();
      yield* write("nowhere", "");
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      const input = yield* provision("boat", { ttlSeconds: 7 });
      const lost = { code: "outcome_unknown", reason: "provider" } as const;
      assert.deepEqual(yield* failed(drivers.create(route, input)), lost);
      assert.deepEqual(yield* failed(drivers.create(route, input)), {
        code: "request_conflict",
        reason: "idempotency",
      });
      yield* write("boat.json", {
        sandboxes: [
          { ...boatRow("aaaaaaa3", "idle"), labels: { t3Operation: "create-10" } },
          { ...boatRow("aaaaaaa4", "idle"), labels: { t3Operation: "create-1" } },
        ],
        pageInfo: lastPage,
      });
      yield* called("boat --no-update --json stop bx_aaaaaaa4");
      assert.equal((yield* calls).filter((call) => call.includes(" new ")).length, 1);
      assert.notInclude(yield* calls, "boat --no-update --json stop bx_aaaaaaa3");
    }),
  );

  it.effect("brings the worker by Boat's own command, and by the connection if that fails", () =>
    Effect.gen(function* () {
      const { start, write, calls, called, dropPipe, folder } = yield* host();
      yield* write("worker.mjs", WORKER);
      yield* write("boot", bootOf("7"));
      const read = (name: string) =>
        Effect.promise(() => NodeFSP.readFile(NodePath.join(folder, name), "utf8"));
      const drivers = yield* start;
      const route = yield* routeTo(drivers, "boat");
      yield* drivers.create(route, yield* provision("boat"));
      yield* called("installed");
      assert.equal(yield* read("went"), "go 0 0\n");
      assert.equal(yield* read("unpacked"), "worker");
      yield* write("line", "");
      const before = (yield* calls).length;
      yield* dropPipe;
      yield* called("installed", before);
      assert.equal(yield* read("went"), "go 0 0\ngo 6 0\n");
    }),
  );

  it.effect("never unpacks a damaged worker, and brings the next one by the connection", () =>
    Effect.gen(function* () {
      const { start, write, called, folder } = yield* host();
      yield* write("worker.mjs", WORKER);
      yield* write("boot", bootOf("7"));
      yield* write("damages", "");
      const drivers = yield* start;
      yield* drivers.create(yield* routeTo(drivers, "boat"), yield* provision("boat"));
      yield* called("installed");
      const went = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(folder, "went"), "utf8"),
      );
      assert.equal(went, "go 0 0\ngo 6 0\n");
      assert.isFalse(NodeFS.existsSync(NodePath.join(folder, "unpacked")));
    }),
  );

  it.effect(
    "sends large files by Boat's own command, and by the connection if they don't arrive",
    () =>
      Effect.gen(function* () {
        const { start, write, calls, folder } = yield* host();
        yield* write("worker.mjs", WORKER);
        yield* write("boot", bootOf("7"));
        const drivers = yield* start;
        const route = yield* routeTo(drivers, "boat");
        const target = ref(yield* drivers.create(route, yield* provision("boat")));
        const { request } = yield* drivers.channel(route, target);
        const warnings: unknown[] = [];
        const send = Effect.fn(function* (
          bytes: Buffer,
          workspace = "workspace",
          moved: Effect.Effect<void> = Effect.void,
        ) {
          const workspaceId = ComputeWorkspaceId.make(workspace);
          const store = NodePath.join(folder, "guest", workspaceFolder(workspaceId), "blobs");
          yield* Effect.promise(() => NodeFSP.mkdir(store, { recursive: true }));
          const before = (yield* calls).length;
          const id = digest(bytes);
          yield* write("source", bytes);
          let moves = 0;
          const access = {
            request: (command: Parameters<ComputeWorkspaceAccess["request"]>[0]) =>
              request({
                version: 1,
                operationId: operationId(),
                target,
                context: {
                  threadId: ThreadId.make("thread"),
                  bindingRevision: 1,
                  policyRevision: 1,
                  workspaceId,
                  roots: ["/"],
                },
                command,
              }),
          };
          yield* sendBlob(access, id, NodePath.join(folder, "source"), bytes.length).pipe(
            Effect.provideService(
              CopyMoved,
              Effect.suspend(() => {
                moves++;
                return moved;
              }),
            ),
            Effect.provide(
              Logger.layer([Logger.make(({ message }) => void warnings.push(message))]),
            ),
          );
          const stored = yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(store, id)));
          assert.isTrue(stored.equals(bytes));
          const names = yield* Effect.promise(() =>
            NodeFSP.readdir(folder, { recursive: true, withFileTypes: true }),
          );
          const left = names.filter(
            (file) =>
              file.name.includes(".t3-part") || file.parentPath.includes("compute-uploads/"),
          );
          assert.deepEqual(left, []);
          const since = (yield* calls).slice(before);
          const puts = since.filter((call) =>
            call.startsWith("boat --no-update --json files put "),
          );
          return [puts.length, count(since, "chunk"), count(since, "final"), moves];
        });
        const large = () => NodeCrypto.randomBytes(21 * 1024 ** 2);
        assert.deepEqual(yield* send(large()), [14, 0, 1, 14]);
        yield* write("fails", "");
        assert.deepEqual(yield* send(large()), [15, 0, 1, 14]);
        assert.lengthOf(warnings, 0);
        // Only the part that never arrives takes the connection, and each piece of it is a move.
        yield* write("refuses", "");
        assert.deepEqual(yield* send(large()), [16, 8, 1, 21]);
        assert.lengthOf(warnings, 1);
        yield* Effect.promise(() => NodeFSP.rm(NodePath.join(folder, "refuses")));

        const hanging = Effect.fnUntraced(function* (bytes: Buffer, workspace: string) {
          yield* write("hangs", "");
          const others = yield* Deferred.make<void>();
          let parts = 0;
          const sending = yield* send(
            bytes,
            workspace,
            Effect.suspend(() =>
              ++parts === 13 ? Deferred.succeed(others, undefined) : Effect.void,
            ),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(others);
          return sending;
        });
        // One that takes much longer than the others gets a second try beside it.
        yield* Effect.gen(function* () {
          const late = yield* hanging(large(), "workspace");
          yield* TestClock.adjust("8 seconds");
          assert.deepEqual(yield* Fiber.join(late), [15, 0, 1, 14]);
        }).pipe(Effect.provide(TestClock.layer()));

        // What arrived for one that is stopped is there for the next.
        const bytes = large();
        yield* Fiber.interrupt(yield* hanging(bytes, "stopped"));
        assert.deepEqual(yield* send(bytes), [1, 0, 1, 1]);

        yield* write("cut", "");
        assert.deepEqual(yield* send(large()), [14, 111, 2, 125]);
        yield* Effect.promise(() => NodeFSP.rm(NodePath.join(folder, "cut")));
        const small = (size: number) => send(NodeCrypto.randomBytes(size));
        assert.deepEqual(yield* small(9 * chunkBytes + 1), [2, 0, 1, 2]);
        assert.deepEqual(yield* small(chunkBytes + 1), [0, 1, 1, 1]);
        assert.deepEqual(yield* small(1), [0, 0, 1, 0]);
      }),
  );
});

it.effect("asks one past its time to stop until the listing shows its end", () =>
  Effect.gen(function* () {
    const { start, list } = yield* host();
    const at = 1_790_000_000_000;
    yield* TestClock.setTime(at);
    const adapterId = "boat:host";
    const names = {
      bx_aaaaaaa2: "stubborn",
      bx_aaaaaaa3: "slow",
      bx_aaaaaaa4: "broken",
      bx_aaaaaaa5: "late",
    };
    const states: Record<string, string> = {
      stubborn: "running",
      slow: "running",
      broken: "error",
    };
    const createdAt = "2026-12-20T10:00:00Z";
    yield* list.write(
      JSON.stringify({
        sandboxes: Object.keys(names).map((resourceId) => ({
          adapterId,
          targetId: resourceId,
          generation: 1,
          resourceId,
          createdAt,
          product: "default",
          expiresAtMs: at - 1,
          cost: { kind: "unknown" },
        })),
        claims: [{ adapterId, name: "refused", expiresAtMs: at - 1 }],
      }),
    );
    const calls: string[] = [];
    const warnings: unknown[] = [];
    const run: ProcessRunner.ProcessRunner["Service"]["run"] = ({ args }) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const minute = (now - at) / 60_000;
        const stops = Object.entries(names).find(([id]) => args.includes(id))?.[1];
        calls.push(`${minute} ${stops ?? "list"}`);
        if (stops === "slow") states.slow = "stopping";
        const sandboxes = Object.entries(names).flatMap(([id, name]) =>
          states[name] ? [{ id, name, state: states[name], type: "default", createdAt }] : [],
        );
        return {
          stdout: JSON.stringify({ ok: true, type: "sandbox.list", sandboxes, pageInfo: lastPage }),
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      });
    yield* start.pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, { run }),
      Effect.provide(Logger.layer([Logger.make(({ message }) => void warnings.push(message))])),
    );
    yield* TestClock.adjust("2 minutes");
    states.late = "running";
    yield* TestClock.adjust("5 minutes");
    const asked = [
      ["0 list", "0 stubborn", "0 slow"],
      ["1 list", "1 stubborn"],
      ["3 list", "3 stubborn", "3 late"],
      ["7 list", "7 stubborn", "7 slow", "7 late"],
    ].flat();
    assert.deepEqual(calls, asked);
    assert.lengthOf(warnings, asked.filter((call) => !call.endsWith("list")).length);
    for (const id of ["stubborn", "slow", "late"]) states[id] = "stopped";
    yield* TestClock.adjust("3 hours");
    // A create that was refused may still turn up for an hour.
    assert.deepEqual(calls.slice(asked.length), ["15 list", "30 list", "45 list", "60 list"]);
  }).pipe(Effect.provide(live)),
);
