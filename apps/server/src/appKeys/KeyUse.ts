import type { GatewayAccess } from "@t3tools/provider-core/server/driver";
import { ProviderInstanceId, ThreadId, ThreadUsageRead } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import * as GatewayKeys from "../gatewayBudget/GatewayKeys.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ThreadUsageService from "../usage/ThreadUsageService.ts";

const PEER_ANSWERS_WITHIN = "5 seconds";
const NAMES_AT_ONCE = 8;

export interface KeyUseInput {
  readonly keyHash: string;
  readonly since: DateTime.Utc;
}

export class KeyUse extends Context.Service<
  KeyUse,
  {
    readonly here: (input: KeyUseInput) => Effect.Effect<number>;
    readonly everywhere: (
      input: KeyUseInput,
    ) => Effect.Effect<{ readonly usd: number; readonly partial: boolean }>;
  }
>()("t3/appKeys/KeyUse") {}

export const keyHashOf = Effect.fnUntraced(function* (key: GatewayAccess["key"]) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(Redacted.value(key).trim()),
  );
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const gatewayKeys = yield* GatewayKeys.GatewayKeys;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const usage = yield* ThreadUsageService.ThreadUsageService;

  const instancesOn = Effect.fnUntraced(function* (keyHash: string) {
    const found = yield* Effect.filter(
      yield* instances.listInstances,
      Effect.fnUntraced(function* ({ gatewayAccess }) {
        const access = yield* gatewayAccess ?? Effect.undefined;
        return access !== undefined && (yield* keyHashOf(access.key)) === keyHash;
      }),
    );
    return found.map(({ instanceId }) => instanceId);
  });

  const here = Effect.fn("KeyUse.here")(function* ({ keyHash, since }: KeyUseInput) {
    const instanceIds = yield* instancesOn(keyHash).pipe(
      Effect.provideService(Digest.Digest, digest),
    );
    if (instanceIds.length === 0) return 0;
    const after = DateTime.formatIso(since);
    const active = yield* sql<{ readonly thread_id: string; readonly instance_id: string }>`
      SELECT t.thread_id, json_extract(t.payload_json, '$.modelSelection.instanceId') AS instance_id
      FROM orchestration_v2_projection_threads t
      WHERE t.updated_at > ${after}
        AND json_extract(t.payload_json, '$.modelSelection.instanceId') IN ${sql.in(instanceIds)}
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_turns turn
          WHERE turn.thread_id = t.thread_id
            AND (turn.completed_at IS NULL OR turn.completed_at > ${after})
        )
    `;
    const onKey = yield* Effect.filter(
      active.map((row) => ({
        threadId: ThreadId.make(row.thread_id),
        instanceId: ProviderInstanceId.make(row.instance_id),
      })),
      ({ threadId, instanceId }) =>
        gatewayKeys.nameFor(threadId).pipe(
          Effect.flatMap((name) => gatewayKeys.choiceOf(instanceId, name)),
          Effect.map(({ name }) => name === "own"),
        ),
      { concurrency: NAMES_AT_ONCE },
    );
    const turnsUsd = yield* usage.turnsUsd({
      threadIds: onKey.map(({ threadId }) => threadId),
      since: after,
    });
    const [apps] = yield* sql<{ readonly usd: number }>`
      SELECT COALESCE(SUM(usage.usd), 0) AS usd FROM thread_app_usage usage
      WHERE usage.at > ${after} AND EXISTS (
        SELECT 1 FROM thread_app_keys key
        WHERE key.thread_id = usage.thread_id AND key.label = usage.label
          AND key.parent = 'own' AND key.instance_id IN ${sql.in(instanceIds)}
      )
    `;
    return turnsUsd + (apps?.usd ?? 0);
  }, Effect.orDie);

  const there = Effect.fnUntraced(function* (
    environmentId: PeerLinks.ResolvedPeerLink["link"]["environmentId"],
    { keyHash, since }: KeyUseInput,
  ) {
    const answer = yield* peers.call({
      environmentId,
      tool: "t3_thread_usage",
      arguments: { threadIds: [], since: DateTime.formatIso(since), keyHash },
      limits: { runtimeMode: "approval-required", interactionMode: "plan" },
      success: ThreadUsageRead,
    });
    return answer.onKeyUsd;
  });

  return KeyUse.of({
    here,
    everywhere: Effect.fn("KeyUse.everywhere")(function* (input) {
      const names = yield* Effect.option(links.names);
      const answers = yield* Effect.forEach(
        Option.getOrElse(names, () => []),
        ({ environmentId }) =>
          there(environmentId, input).pipe(
            Effect.timeout(PEER_ANSWERS_WITHIN),
            Effect.orElseSucceed(() => undefined),
          ),
        { concurrency: "unbounded" },
      );
      const usdHere = yield* here(input);
      return {
        usd: answers.reduce<number>((sum, usd) => sum + (usd ?? 0), usdHere),
        partial: Option.isNone(names) || answers.includes(undefined),
      };
    }),
  });
});

export const layer = Layer.effect(KeyUse, make);
