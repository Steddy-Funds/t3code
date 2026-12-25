import type { OrchestrationV2Subagent, OrchestrationV2TurnItem } from "@t3tools/contracts";
import type * as SqlClient from "effect/sql/SqlClient";

/** Items only a model's work leaves behind, beside its messages. */
const AGENT_WORK_ITEM_TYPES = [
  "reasoning",
  "proposed_plan",
  "todo_list",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "compaction",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

const TOOL_CALL_ITEM_TYPES = [
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/**
 * What a thread's usage takes from its content, kept when a deleted thread's content is purged.
 * Ids and counts only: no text of the thread may outlive the purge.
 */
export const ensurePurgedThreadUsage = (sql: SqlClient.SqlClient) =>
  // Fork-only table: a numbered migration would collide with main's next migration id.
  sql`
    CREATE TABLE IF NOT EXISTS purged_thread_usage (
      thread_id TEXT PRIMARY KEY,
      sender_thread_id TEXT,
      tool_calls INTEGER NOT NULL,
      worked_turns_json TEXT NOT NULL,
      remote_threads_json TEXT NOT NULL
    ) WITHOUT ROWID
  `;

/** The thread whose agent sent the first message of thread `t`. */
export const senderThreadId = (sql: SqlClient.SqlClient) => sql`COALESCE(
  (SELECT sender_thread_id FROM purged_thread_usage WHERE thread_id = t.thread_id),
  (
    SELECT json_extract(m.payload_json, '$.senderThreadId')
    FROM orchestration_v2_projection_messages m
    WHERE m.thread_id = t.thread_id AND m.role = 'user'
    ORDER BY m.created_at, m.message_id
    LIMIT 1
  )
)`;

/** Whether provider turn `turn` ended with no token counts though its agent did something. */
export const workedUncounted = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN turn.completed_at IS NOT NULL
    AND COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens'), 0) = 0
    AND COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens'), 0) = 0
  THEN EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items item
    WHERE item.thread_id = turn.thread_id
      AND item.provider_turn_id = turn.provider_turn_id
      AND (
        item.type IN ${sql.in(AGENT_WORK_ITEM_TYPES)}
        -- The text of a failed turn is its error, and a local command's its output.
        OR (item.type = 'assistant_message' AND turn.status <> 'failed'
          AND json_extract(turn.payload_json, '$.turnTokenUsage.localCommand') IS NOT 1)
      )
  ) OR EXISTS (
    SELECT 1 FROM purged_thread_usage purged, json_each(purged.worked_turns_json) worked
    WHERE purged.thread_id = turn.thread_id AND worked.value = turn.provider_turn_id
  ) ELSE 0 END
`;

export const toolCallCounts = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<string>) => sql<{
  readonly thread_id: string;
  readonly count: number;
}>`
  SELECT thread_id, MAX(count) AS count FROM (
    SELECT thread_id, COUNT(*) AS count
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id IN ${sql.in(threadIds)} AND type IN ${sql.in(TOOL_CALL_ITEM_TYPES)}
    GROUP BY thread_id
    UNION ALL
    SELECT thread_id, tool_calls FROM purged_thread_usage WHERE thread_id IN ${sql.in(threadIds)}
  )
  GROUP BY thread_id
`;

const ACTIVE_TASK_STATUSES = ["pending", "running", "waiting"] as const satisfies ReadonlyArray<
  OrchestrationV2Subagent["status"]
>;

export const isSettled = (sql: SqlClient.SqlClient) => sql`(
  t.deleted_at IS NOT NULL
  OR json_extract(t.payload_json, '$.settledOverride') IS 'settled'
  OR (
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_subagents task
      WHERE task.child_thread_id = t.thread_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_subagents task
      WHERE task.child_thread_id = t.thread_id AND task.status IN ${sql.in(ACTIVE_TASK_STATUSES)}
    )
  )
)`;

/** The threads on linked environments that these sent work to. */
export const remoteThreads = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<string>) => sql<{
  readonly thread_id: string;
  readonly environment_id: string;
  readonly remote_id: string;
  readonly label: string;
  readonly delegated: number;
  readonly over: number;
  readonly started_at: string | null;
}>`
  SELECT thread_id, environment_id, remote_id, MAX(label) AS label, MAX(delegated) AS delegated,
    MIN(over) AS over, MIN(started_at) AS started_at
  FROM (
    SELECT thread_id,
      json_extract(payload_json, '$.remoteChild.environmentId') AS environment_id,
      json_extract(payload_json, '$.remoteChild.threadId') AS remote_id,
      json_extract(payload_json, '$.remoteChild.label') AS label,
      json_extract(payload_json, '$.remoteChild.title') IS NOT NULL AS delegated,
      status NOT IN ${sql.in(ACTIVE_TASK_STATUSES)} AS over,
      started_at
    FROM orchestration_v2_projection_subagents
    WHERE thread_id IN ${sql.in(threadIds)}
      AND child_thread_id IS NULL
      AND json_type(payload_json, '$.remoteChild') = 'object'
    UNION ALL
    SELECT purged.thread_id,
      json_extract(remote.value, '$.environmentId'),
      json_extract(remote.value, '$.threadId'),
      COALESCE(link.label, json_extract(remote.value, '$.environmentId')),
      json_extract(remote.value, '$.delegated'),
      1,
      json_extract(remote.value, '$.startedAt')
    FROM purged_thread_usage purged, json_each(purged.remote_threads_json) remote
    LEFT JOIN peer_environment_links link
      ON link.environment_id = json_extract(remote.value, '$.environmentId')
    WHERE purged.thread_id IN ${sql.in(threadIds)}
  )
  GROUP BY thread_id, environment_id, remote_id
`;

/**
 * Saves what a purge is about to take. Every value read here includes what an earlier purge saved,
 * so one that was interrupted, or that finds late content, loses nothing.
 */
export const savePurgedThreadUsage = (sql: SqlClient.SqlClient, threadId: string) => sql`
  INSERT OR REPLACE INTO purged_thread_usage (
    thread_id, sender_thread_id, tool_calls, worked_turns_json, remote_threads_json
  )
  SELECT t.thread_id,
    ${senderThreadId(sql)},
    COALESCE((SELECT count FROM (${toolCallCounts(sql, [threadId])})), 0),
    (
      SELECT json_group_array(turn.provider_turn_id)
      FROM orchestration_v2_projection_provider_turns turn
      WHERE turn.thread_id = t.thread_id AND ${workedUncounted(sql)}
    ),
    (
      SELECT json_group_array(json_object(
        'environmentId', environment_id, 'threadId', remote_id, 'delegated', delegated,
        'startedAt', started_at
      ))
      FROM (${remoteThreads(sql, [threadId])})
    )
  FROM orchestration_v2_projection_threads t
  WHERE t.thread_id = ${threadId}
`;
