import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_TERMINAL_ID, type TerminalEvent, ThreadId } from "@t3tools/contracts";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import { ComputeService } from "../compute/ComputeService.ts";
import { makeWorkers } from "../compute/Workers.testkit.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions } from "./Manager.ts";
import * as NodePtyAdapter from "./NodePtyAdapter.ts";

const live = Layer.mergeAll(NodePtyAdapter.layer, ProcessRunner.layer).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const terminalId = DEFAULT_TERMINAL_ID;

const setup = Effect.gen(function* () {
  const workers = yield* makeWorkers;
  const hostSpawns: string[] = [];
  const manager = yield* makeWithOptions({
    logsDir: `${workers.root}/logs`,
    shellResolver: () => "/bin/sh",
    env: { PATH: "/usr/bin" },
    foregroundProcessGroup: (pid) => Effect.succeed(pid),
    processKillGraceMs: 0,
    ptyAdapter: {
      spawn: ({ cwd }) =>
        Effect.sync(() => {
          hostSpawns.push(cwd);
          return {
            pid: 9000,
            write: () => {},
            resize: () => {},
            kill: () => {},
            onData: () => () => {},
            onExit: () => () => {},
          };
        }),
    },
  }).pipe(
    Effect.provideService(ComputeService, workers.service),
    Effect.provideService(SpawnExecutableResolution, (command) => command),
  );
  const events = yield* Queue.unbounded<TerminalEvent>();
  yield* Effect.acquireRelease(
    manager.subscribe((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
  /** Collects output until it holds `text`, or until the terminal ends. */
  const until = Effect.fnUntraced(function* (text?: string) {
    let output = "";
    while (true) {
      const event = yield* Queue.take(events);
      if (event.type === "output") output += event.data;
      if (text !== undefined && output.includes(text)) return { output, event };
      if (event.type === "exited" || event.type === "error") return { output, event };
    }
  });
  const terminal = { threadId: workers.threadId, terminalId };
  return { ...workers, manager, hostSpawns, until, terminal };
});

it.layer(live, { excludeTestServices: true })("sandbox terminals", (it) => {
  it.effect("runs a bound thread's terminal on its worker", () =>
    Effect.gen(function* () {
      const { manager, terminal, root, until, hostSpawns, commands } = yield* setup;
      const opened = yield* manager.open({
        ...terminal,
        cwd: "/only/on/the/host",
        worktreePath: "/only/on/the/host",
        env: { HOST_SECRET: "host-only" },
        cols: 80,
        rows: 24,
      });
      assert.deepInclude(opened, { status: "running", cwd: root, worktreePath: null });
      yield* manager.resize({ ...terminal, cols: 101, rows: 31 });
      yield* manager.write({
        ...terminal,
        data: "stty size; pwd; echo secret=$HOST_SECRET.; exit 4\n",
      });
      const { output, event } = yield* until();
      assert.include(output, "31 101");
      assert.include(output, root);
      assert.include(output, "secret=.");
      assert.deepInclude(event, { type: "exited", exitCode: 4 });
      assert.deepEqual(hostSpawns, []);
      assert.isTrue(commands.every((command) => command.startsWith("worker-a ")));
    }),
  );

  it.effect("never carries a terminal to the worker its thread moved to", () =>
    Effect.gen(function* () {
      const { manager, terminal, root, until, hostSpawns, commands, moveToSecond } = yield* setup;
      const opened = yield* manager.open({ ...terminal, cwd: root });
      yield* manager.write({ ...terminal, data: "echo mark-$((40 + 2))\n" });
      yield* until("mark-42");
      yield* moveToSecond;
      yield* manager.write({ ...terminal, data: "echo late > late\n" }).pipe(Effect.ignore);
      const { event } = yield* until();
      assert(event.type === "error");
      assert.include(event.message, "The sandbox ended this terminal");

      // A client that reconnects sees the ended terminal and its output, and starts nothing.
      const seen: unknown[] = [];
      const detach = yield* manager.attachStream(
        { ...terminal, cwd: root, restartIfNotRunning: true },
        (attached) => Effect.sync(() => void seen.push(attached)),
      );
      detach();
      const [first] = seen;
      assert.propertyVal(first, "type", "snapshot");
      assert.nestedPropertyVal(first, "snapshot.status", "error");
      assert.nestedPropertyVal(first, "snapshot.sessionGeneration", opened.sessionGeneration);
      assert.isFalse(commands.some((command) => command.startsWith("worker-b ")));

      // Opening it again is a new shell on the new worker.
      const again = yield* manager.open({ ...terminal, cwd: root });
      assert.equal(again.status, "running");
      assert.notEqual(again.sessionGeneration, opened.sessionGeneration);
      yield* manager.write({ ...terminal, data: "test -e late || echo clean-$((1 + 1))\n" });
      yield* until("clean-2");
      yield* manager.close(terminal);
      // Closing answers before the shell is stopped.
      const stopped = ["worker-a cancel", "worker-b cancel"];
      yield* Effect.yieldNow.pipe(
        Effect.repeat({ until: () => stopped.every((command) => commands.includes(command)) }),
      );
      assert.deepEqual(hostSpawns, []);
    }),
  );

  it.effect("ends a terminal and its shell when its grant is revoked and opens none after", () =>
    Effect.gen(function* () {
      const { manager, terminal, root, until, hostSpawns, revoke } = yield* setup;
      yield* manager.open({ ...terminal, cwd: root });
      yield* manager.write({ ...terminal, data: "echo $$ > shell; echo up-$((1 + 1))\n" });
      yield* until("up-2");
      const { readFileString } = yield* FileSystem.FileSystem;
      const shell = Number(yield* readFileString(`${root}/shell`));
      assert.isTrue(process.kill(shell, 0));
      yield* revoke;
      const { event } = yield* until();
      assert(event.type === "error");
      assert.include(event.message, "The sandbox ended this terminal");
      assert.throws(() => process.kill(shell, 0), /ESRCH/);
      const refused = yield* manager.open({ ...terminal, cwd: root }).pipe(Effect.flip);
      assert.equal(refused._tag, "TerminalComputeError");
      assert.deepEqual(hostSpawns, []);
    }),
  );

  it.effect("refuses a terminal when the worker is unreachable", () =>
    Effect.gen(function* () {
      const { manager, terminal, root, hostSpawns, state } = yield* setup;
      state.down.add("worker-a");
      const refused = yield* manager.open({ ...terminal, cwd: root }).pipe(Effect.flip);
      assert.equal(refused._tag, "TerminalComputeError");
      assert.deepEqual(hostSpawns, []);
      // A client that outlived the server's record of its sandbox terminal gets no shell either.
      const seen: unknown[] = [];
      yield* manager.attachStream(
        { ...terminal, cwd: root, resume: true, sessionGeneration: "sandbox:gone:1" },
        (attached) => Effect.sync(() => void seen.push(attached)),
      );
      assert.isFalse(seen.some((event) => JSON.stringify(event).includes("snapshot")));
      assert.deepEqual(hostSpawns, []);
    }),
  );

  it.effect("keeps an unbound thread's terminal on this host", () =>
    Effect.gen(function* () {
      const { manager, root, hostSpawns, commands } = yield* setup;
      const opened = yield* manager.open({
        threadId: ThreadId.make("unbound"),
        terminalId,
        cwd: root,
      });
      assert.equal(opened.pid, 9000);
      assert.deepEqual(hostSpawns, [root]);
      assert.deepEqual(commands, []);
    }),
  );
});
