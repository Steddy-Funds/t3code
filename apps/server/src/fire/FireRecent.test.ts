import { expect, it } from "@effect/vitest";
import { CommandId, FireDeliveryId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as DeliveryOutbox from "./DeliveryOutbox.ts";
import * as Fire from "./Fire.ts";
import * as FireRecent from "./FireRecent.ts";
import { fireInput, here, readDelivery, startTarget, testLayer } from "./Fire.testkit.ts";

it.effect(
  "builds recent fires, placing status, and older movedTo corrections beyond the recent window",
  () =>
    TestClock.setTime(Date.parse("2026-06-01T12:00:00.000Z")).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const fire = yield* Fire.Fire;
          const recent = yield* FireRecent.make;
          const orchestrator = yield* OrchestratorV2;
          const outbox = yield* DeliveryOutbox.make;

          const oldFire = {
            ...fireInput("old", "Webhook timeout on invoice events"),
            firedAt: "2026-06-01T06:00:00.000Z",
          };
          yield* fire.send(oldFire);
          const wrongA = yield* startTarget(oldFire.threadId, "api-gateway");
          const midB = yield* startTarget(oldFire.threadId, "staging-ops");
          const finalC = yield* startTarget(oldFire.threadId, "billing-sync");
          yield* fire.deliver(oldFire.threadId, { to: { threadId: wrongA } });
          const d1 = yield* readDelivery(oldFire.threadId);
          const d2 = yield* fire.move({
            firedThreadId: oldFire.threadId,
            deliveryId: d1.id,
            to: { environmentId: here, threadId: midB },
          });
          yield* fire.move({
            firedThreadId: oldFire.threadId,
            deliveryId: d2.id,
            to: { environmentId: here, threadId: finalC },
          });

          const placedFire = {
            ...fireInput("recent-placed", "Check refund column order"),
            firedAt: "2026-06-01T11:50:00.000Z",
          };
          yield* fire.send(placedFire);
          yield* fire.deliver(placedFire.threadId, { to: { title: "Refund export" } });
          const startedDelivery = yield* readDelivery(placedFire.threadId);

          const placingFire = {
            ...fireInput("recent-placing", "Deploy billing fix to prod"),
            firedAt: "2026-06-01T11:58:00.000Z",
          };
          yield* fire.send(placingFire);

          const failedFire = {
            ...fireInput("recent-stopped", "Unroutable message"),
            firedAt: "2026-06-01T11:55:00.000Z",
          };
          yield* fire.send(failedFire);
          yield* orchestrator.dispatch({
            type: "thread.stop",
            threadId: failedFire.threadId,
            commandId: CommandId.make("stop-failed-fire"),
          });

          const currentFire = {
            ...fireInput("current", "Actually make that staging"),
            firedAt: "2026-06-01T11:59:30.000Z",
          };
          yield* fire.send(currentFire);

          const feed = yield* recent.readFeed(currentFire.threadId);
          expect(feed).toBeDefined();
          expect(feed!.recentFires.map((item) => [item.firedThreadId, item.status])).toEqual([
            [placingFire.threadId, "placing"],
            [failedFire.threadId, "not_placed"],
            [placedFire.threadId, "delivered"],
          ]);
          expect(feed!.recentFires.some((item) => item.firedThreadId === oldFire.threadId)).toBe(
            false,
          );
          expect(
            feed!.recentFires.some((item) => item.firedThreadId === currentFire.threadId),
          ).toBe(false);
          expect(feed!.recentFires[2]?.destinations).toEqual([
            {
              threadId: startedDelivery.to.threadId,
              title: "Refund export",
              started: true,
              state: "sent",
            },
          ]);

          expect(feed!.pastMoves).toEqual([
            {
              firedAt: expect.any(String),
              words: "Webhook timeout on invoice events",
              from: { threadId: wrongA, title: "Chosen thread", started: false },
              to: { threadId: finalC, title: "Chosen thread" },
            },
          ]);

          yield* outbox.saveFollow({
            id: FireDeliveryId.make("pending-follow"),
            source: failedFire.threadId,
            followThreadId: placingFire.threadId,
            at: DateTime.formatIso(yield* DateTime.now),
          });
          const feedWithFollow = yield* recent.readFeed(currentFire.threadId);
          expect(
            feedWithFollow!.recentFires.find((item) => item.firedThreadId === failedFire.threadId)
              ?.status,
          ).toBe("placing");

          const started = yield* recent.recentlyStarted(currentFire.threadId);
          expect(started).toMatchObject([
            {
              firedThreadId: placedFire.threadId,
              target: {
                environmentId: here,
                threadId: startedDelivery.to.threadId,
                title: "Refund export",
              },
            },
          ]);

          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET payload_json = json_set(payload_json, '$.settledAt', '2026-06-01T11:59:00.000Z')
            WHERE thread_id = ${startedDelivery.to.threadId}
          `;
          expect(yield* recent.recentlyStarted(currentFire.threadId)).toEqual([]);
        }).pipe(Effect.provide(testLayer())),
      ),
    ),
);
