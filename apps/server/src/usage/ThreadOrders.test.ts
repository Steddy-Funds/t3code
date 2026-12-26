import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { LOAD_PAUSE_CONTINUATION_ID_PREFIX } from "../orchestration-v2/LoadPausePolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { layer, savePurgedThreadOrders, ThreadOrders } from "./ThreadOrders.ts";

const id = (name: string) => ThreadId.make(name);
const box = EnvironmentId.make("environment-box");
const attic = EnvironmentId.make("environment-attic");
const minute = (at: number) => `2026-11-01T10:${String(at).padStart(2, "0")}:00.000Z`;

const layerTest = layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const insertThread = Effect.fnUntraced(function* (name: string, payload: object = {}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
      updated_at, payload_json
    ) VALUES (${name}, 'project', ${name}, 'codex', 'full-access', 'default', ${minute(0)},
      ${minute(0)}, ${JSON.stringify(payload)})`;
});

const insertRun = Effect.fnUntraced(function* (input: {
  readonly thread: string;
  readonly run: string;
  readonly ordinal: number;
  readonly from?: object;
  readonly message?: string;
  readonly payload?: object;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { thread, run, ordinal, message = `message:${run}` } = input;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (${message}, ${thread}, ${run}, 'user', 0, ${minute(ordinal)}, ${minute(ordinal)},
      ${JSON.stringify(input.from ?? {})})`;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES (${run}, ${thread}, ${ordinal}, 'codex', 'completed', ${minute(ordinal)},
      ${JSON.stringify({ userMessageId: message, startedAt: minute(ordinal), ...input.payload })})`;
  yield* sql`
    INSERT INTO orchestration_v2_projection_run_attempts (
      attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id,
      status, payload_json
    ) VALUES (${`attempt:${run}`}, ${thread}, ${run}, 1, 'node', 'codex', 'provider', 'completed',
      '{}')`;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
      payload_json
    ) VALUES (${`turn:${run}`}, ${thread}, ${`provider:${thread}`}, 'node', ${`attempt:${run}`},
      ${ordinal}, 'completed', '{}')`;
});

it.effect("a turn belongs to who opened it, and so do its continuations, also once purged", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const orders = yield* ThreadOrders;
    const thread = "worker";
    yield* insertThread(thread);
    const fromRoot = { senderThreadId: "root" };
    const fromFar = { linkedSender: { environmentId: box, threadId: "far" } };
    yield* insertRun({ thread, run: "opened", ordinal: 1, from: fromRoot });
    yield* insertRun({
      thread,
      run: "after-load",
      ordinal: 2,
      message: `${LOAD_PAUSE_CONTINUATION_ID_PREFIX}one`,
    });
    yield* insertRun({
      thread,
      run: "restarted",
      ordinal: 3,
      payload: { restartContinuationOfRunId: "after-load" },
    });
    yield* insertRun({ thread, run: "by-hand", ordinal: 4 });
    yield* insertRun({ thread, run: "far-one", ordinal: 5, from: fromFar });
    yield* insertRun({
      thread,
      run: "helper-done",
      ordinal: 6,
      from: { delegatedCompletion: { parentRunId: "far-one" } },
    });
    yield* insertRun({ thread, run: "again", ordinal: 7, from: fromRoot });
    yield* insertRun({
      thread,
      run: "build-ended",
      ordinal: 8,
      from: { notification: { source: { kind: "background_command" } } },
    });
    yield* insertRun({
      thread,
      run: "answer-came",
      ordinal: 9,
      from: { notification: { source: { kind: "system" }, sourceRunId: "far-one" } },
    });
    yield* insertRun({
      thread,
      run: "pull-request-moved",
      ordinal: 10,
      from: { notification: { source: { kind: "monitor", pullRequest: { number: 1 } } } },
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES ('steered', ${thread}, 'by-hand', 'user', 0, ${minute(4)}, ${minute(4)},
        ${JSON.stringify(fromRoot)})`;

    const read = Effect.gen(function* () {
      const byRoot = yield* orders.read({
        threadIds: [id(thread)],
        from: { environmentId: null, threadIds: [id("root")] },
      });
      const byFar = yield* orders.read({
        threadIds: [id(thread)],
        from: { environmentId: box, threadIds: [id("far")] },
      });
      return [...byRoot, ...byFar].map((order) => ({ ...order, runIds: order.runIds.toSorted() }));
    });
    const before = yield* read;
    expect(before).toEqual([
      {
        from: { environmentId: null, threadId: "root" },
        threadId: thread,
        firstAt: minute(1),
        startedThread: true,
        runIds: ["after-load", "again", "build-ended", "opened", "restarted"],
      },
      {
        from: { environmentId: box, threadId: "far" },
        threadId: thread,
        firstAt: minute(5),
        startedThread: false,
        runIds: ["answer-came", "far-one", "helper-done"],
      },
    ]);
    expect(
      yield* orders.timesOf({
        threadIds: [id(thread)],
        from: { environmentId: box, threadIds: [id("far")] },
      }),
    ).toMatchObject([{ firstAt: minute(5), startedThread: false }]);
    expect(
      yield* orders.read({
        threadIds: [id(thread)],
        from: { environmentId: attic, threadIds: [id("far")] },
      }),
    ).toEqual([]);
    expect(yield* orders.turnsOf([RunId.make("again")])).toEqual(
      new Map([["again", ["turn:again"]]]),
    );
    const places = orders.placesOf({ environmentId: null, threadIds: [id("root"), id("far")] });
    expect(yield* places).toEqual([{ from: "root", threadId: thread }]);

    yield* savePurgedThreadOrders(sql, thread);
    yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE created_at < ${minute(5)}`;
    yield* savePurgedThreadOrders(sql, thread);
    expect(yield* read).toEqual(before);
    yield* sql`DELETE FROM orchestration_v2_projection_messages`;
    yield* sql`DELETE FROM orchestration_v2_projection_runs`;
    yield* savePurgedThreadOrders(sql, thread);
    expect(yield* read).toEqual(before);
    expect(yield* places).toEqual([{ from: "root", threadId: thread }]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("names everyone above a thread, up to the machine its work came from", () =>
  Effect.gen(function* () {
    const orders = yield* ThreadOrders;
    yield* insertThread("top");
    yield* insertRun({
      thread: "top",
      run: "top",
      ordinal: 1,
      from: { linkedSender: { environmentId: box, threadId: "far" } },
    });
    yield* insertThread("launched");
    yield* insertRun({
      thread: "launched",
      run: "launched",
      ordinal: 1,
      from: { senderThreadId: "top" },
    });
    yield* insertThread("cell", { lineage: { parentThreadId: "launched" } });
    yield* insertThread("alone");
    const managers = yield* orders.managersOf([id("cell"), id("alone")]);
    expect(managers.get(id("cell"))).toEqual({
      here: new Set(["launched", "top"]),
      elsewhere: [{ environmentId: box, threadId: "far" }],
    });
    expect(managers.get(id("alone"))).toEqual({ here: new Set(), elsewhere: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("follows a move to who is above a thread", () =>
  Effect.gen(function* () {
    const orders = yield* ThreadOrders;
    yield* insertThread("arrived");
    yield* insertRun({ thread: "arrived", run: "before-the-move", ordinal: 1 });
    yield* insertRun({
      thread: "arrived",
      run: "moved",
      ordinal: 2,
      message: "arrived:continue",
      from: { linkedSender: { environmentId: box, threadId: "left-there" } },
    });
    yield* insertThread("left", {
      handoff: { state: "departed", environmentId: attic, threadId: "left-for-attic" },
    });
    yield* insertThread("launched");
    yield* insertRun({
      thread: "launched",
      run: "launched",
      ordinal: 1,
      from: { senderThreadId: "left" },
    });
    const managers = yield* orders.managersOf([id("arrived"), id("launched")]);
    expect(managers.get(id("arrived"))).toEqual({
      here: new Set(),
      elsewhere: [{ environmentId: box, threadId: "left-there" }],
    });
    expect(managers.get(id("launched"))).toEqual({
      here: new Set(["left"]),
      elsewhere: [{ environmentId: attic, threadId: "left-for-attic" }],
    });
  }).pipe(Effect.provide(layerTest)),
);
