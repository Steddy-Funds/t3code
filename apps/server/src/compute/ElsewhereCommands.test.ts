// oxlint-disable effecttsgo/node-builtin-import -- The commands are real shells in a real folder.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import {
  type ComputeElsewhereCommand,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import { CommandOutputHub } from "../orchestration-v2/CommandOutputHub.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { layerStub } from "./ComputeService.testkit.ts";
import * as ElsewhereCommands from "./ElsewhereCommands.ts";
import { makeWorkers } from "./Workers.testkit.ts";

type RecordCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "elsewhere_command.record" }
>;
type CommandItem = Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>;

const threadId = ThreadId.make("person");

/** A server that keeps only the rows. Each `start` is the server after a restart. */
const makeServer = Effect.gen(function* () {
  const workers = yield* makeWorkers;
  const rows = new Map<TurnItemId, CommandItem>();
  const records = yield* Queue.unbounded<RecordCommand>();
  const keep = (row: Pick<RecordCommand, "turnItemId" | "command" | "elsewhere" | "status">) =>
    rows.set(row.turnItemId, {
      id: row.turnItemId,
      type: "command_execution",
      input: row.command,
      status: row.status,
      elsewhere: row.elsewhere,
    } as CommandItem);
  const layer = ElsewhereCommands.layer.pipe(
    Layer.provide([
      layerStub(workers.service),
      Layer.mock(CommandOutputHub)({ append: () => Effect.void, finish: () => Effect.void }),
      Layer.mock(ThreadManagementService)({
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type !== "elsewhere_command.record")
              return yield* Effect.die("unexpected command");
            keep(command);
            yield* Queue.offer(records, command);
            return { sequence: rows.size, storedEvents: [] };
          }),
      }),
      Layer.mock(ProjectionStoreV2)({
        getTurnItem: ({ itemId }) => Effect.sync(() => rows.get(itemId) ?? null),
        getRecoveryThreadIds: () => Effect.sync(() => (rows.size > 0 ? [threadId] : [])),
        getThreadRecords: () => Effect.sync(() => ({ turnItems: [...rows.values()] }) as never),
      }),
    ]),
  );
  const start = Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const commands = Context.get(
      yield* Layer.buildWithScope(Layer.fresh(layer), scope),
      ElsewhereCommands.ElsewhereCommands,
    );
    return { commands, quit: Scope.close(scope, Exit.void) };
  });
  /** The first record of the row that `wanted` accepts. */
  const next = (
    { itemId }: Pick<ComputeElsewhereCommand, "itemId">,
    wanted: (record: RecordCommand) => boolean,
  ) =>
    Queue.take(records).pipe(
      Effect.repeat({
        until: (record) => record.turnItemId === itemId && wanted(record),
      }),
    );
  const request = (clientRequestId: string, command: string) => ({
    threadId,
    clientRequestId,
    place: { kind: "sandbox" as const, target: workers.second },
    command,
  });
  return { ...workers, keep, start, next, request };
});

const sent = ({ elsewhere }: RecordCommand) => elsewhere.jobId !== undefined;
const over = ({ status }: RecordCommand) => status !== "running";

it.live("a person's command runs to its end or their Stop while the thread stays unbound", () =>
  Effect.gen(function* () {
    const { service, client, second, root, start, next, request } = yield* makeServer;
    const { commands } = yield* start;
    // The app's own way to a job stays closed to a thread without a sandbox.
    const direct = yield* service
      .offload(client, {
        threadId,
        bindingRevision: 0,
        clientRequestId: "direct",
        target: second,
        snapshotDigest: "f".repeat(64),
        operation: { kind: "exec", cwd: root, command: "true", detached: true },
      })
      .pipe(Effect.flip);
    assert.equal(direct.code, "denied");

    const failing = request("failing", "echo out; exit 3");
    const row = yield* commands.run(client, failing);
    assert.deepEqual(yield* commands.run(client, failing), row);
    const ended = yield* next(row, over);
    assert.deepInclude(ended, { status: "failed", exitCode: 3, output: "out\n" });
    assert.equal(ended.elsewhere.place, second.targetId);
    assert.isNull((yield* service.binding(client, { threadId })).binding);

    const endless = yield* commands.run(client, request("endless", "sleep 600"));
    yield* next(endless, sent);
    const beside = yield* commands.run(client, request("beside", "true")).pipe(Effect.flip);
    assert.deepInclude(beside, { code: "busy", reason: "job" });
    yield* commands.stop(client, endless);
    assert.equal((yield* next(endless, over)).status, "cancelled");
  }).pipe(Effect.scoped),
);

it.live("after a restart a person's command is followed to its end, and an unsent one ends", () =>
  Effect.gen(function* () {
    const { client, root, keep, start, next, request } = yield* makeServer;
    const before = yield* start;
    const command = "echo before; until [ -e go ]; do sleep 0.05; done; echo after";
    const row = yield* before.commands.run(client, request("long", command));
    yield* next(row, sent);
    yield* before.quit;
    const unsent = { itemId: TurnItemId.make("unsent") };
    keep({
      turnItemId: unsent.itemId,
      command: "true",
      elsewhere: { place: "worker-b" },
      status: "running",
    });
    yield* start;
    const lost = yield* next(unsent, over);
    assert.equal(lost.elsewhere.failure?.code, "outcome_unknown");
    yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(root, "go"), ""));
    const ended = yield* next(row, over);
    assert.deepInclude(ended, { status: "completed", exitCode: 0, output: "before\nafter\n" });
  }).pipe(Effect.scoped),
);
