import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export const RemoteSenders = Context.Reference<{
  readonly record: (environmentId: EnvironmentId, threadId: ThreadId) => Effect.Effect<void>;
}>("t3/budget/RemoteSenders", {
  defaultValue: () => ({ record: () => Effect.void }),
});

export const writesThere = (toolName: string, { action }: { readonly action?: unknown }) =>
  toolName === "t3_thread_launch" ||
  toolName === "t3_thread_send" ||
  (toolName === "t3_thread_transfer" && action === "fork");

export const ensureRemoteSenders = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS budget_remote_senders (
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    PRIMARY KEY (environment_id, thread_id)
  ) WITHOUT ROWID
`;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureRemoteSenders(sql).pipe(Effect.orDie);
  const known = new Set<string>();
  return {
    record: Effect.fn("RemoteSenders.record")(
      function* (environmentId: EnvironmentId, threadId: ThreadId) {
        const key = `${environmentId} ${threadId}`;
        if (known.has(key)) return;
        yield* sql`
          INSERT OR IGNORE INTO budget_remote_senders (environment_id, thread_id)
          VALUES (${environmentId}, ${threadId})
        `;
        known.add(key);
      },
      Effect.ignoreCause({ log: true }),
    ),
  };
});

export const layer = Layer.effect(RemoteSenders, make);
