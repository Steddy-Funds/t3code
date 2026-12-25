import { AuthSessionId, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const ensurePeerLinkSessions = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS peer_link_sessions (
    session_id TEXT PRIMARY KEY,
    environment_id TEXT,
    holds_budget_lines INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID
`;

export const recordPairedMachine = (
  sql: SqlClient.SqlClient,
  sessionId: AuthSessionId,
  environmentId: EnvironmentId,
) => sql`
  INSERT INTO peer_link_sessions (session_id, environment_id)
  VALUES (${sessionId}, ${environmentId})
  ON CONFLICT (session_id) DO NOTHING
`;

export const setHoldsBudgetLines = (
  sql: SqlClient.SqlClient,
  sessionId: AuthSessionId,
  holds: boolean,
) => sql`
  INSERT INTO peer_link_sessions (session_id, holds_budget_lines)
  VALUES (${sessionId}, ${holds ? 1 : 0})
  ON CONFLICT (session_id) DO UPDATE SET holds_budget_lines = excluded.holds_budget_lines
`;

export const holdsBudgetLines = (sql: SqlClient.SqlClient, sessionId: AuthSessionId) =>
  sql`
    SELECT 1 FROM peer_link_sessions WHERE session_id = ${sessionId} AND holds_budget_lines = 1
  `.pipe(Effect.map((rows) => rows.length > 0));

export interface PeerLinkSession {
  readonly sessionId: AuthSessionId;
  readonly environmentId: EnvironmentId | null;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
}

export const peerLinkSessions = (
  sql: SqlClient.SqlClient,
  where: { readonly sessionIds: ReadonlyArray<string> } | { readonly machine: EnvironmentId },
) =>
  sql<{
    readonly session_id: string;
    readonly environment_id: string | null;
    readonly expires_at: string | null;
    readonly revoked_at: string | null;
  }>`
    SELECT link.session_id, link.environment_id, session.expires_at, session.revoked_at
    FROM peer_link_sessions link
    LEFT JOIN auth_sessions session ON session.session_id = link.session_id
    WHERE ${"machine" in where ? sql`link.environment_id = ${where.machine}` : sql.in("link.session_id", where.sessionIds)}
  `.pipe(
    Effect.map((rows) =>
      rows.map((row): PeerLinkSession => ({
        sessionId: AuthSessionId.make(row.session_id),
        environmentId: row.environment_id === null ? null : EnvironmentId.make(row.environment_id),
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
      })),
    ),
  );
