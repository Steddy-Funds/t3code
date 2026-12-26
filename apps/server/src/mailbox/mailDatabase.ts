import { MailboxStorageError } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

export type RowError = SqlError.SqlError | Schema.SchemaError;
export type Rows<A, E = never> = Effect.Effect<A, E | RowError>;

const isRowError = (error: unknown): error is RowError =>
  SqlError.isSqlError(error) || Schema.isSchemaError(error);

const asStorageError =
  (operation: string) =>
  <E>(error: E) =>
    isRowError(error)
      ? new MailboxStorageError({ operation, cause: error })
      : (error as Exclude<E, RowError>);

export type InDatabase = (
  operation: string,
) => <A, E>(
  body: Effect.Effect<A, E>,
) => Effect.Effect<A, Exclude<E, RowError> | MailboxStorageError>;

export interface MailDatabase {
  readonly change: InDatabase;
  readonly keep: InDatabase;
  readonly read: InDatabase;
}

export const mailDatabase = (
  sql: SqlClient.SqlClient,
  changes: PubSub.PubSub<void>,
): MailDatabase => ({
  change: (operation) => (body) =>
    sql.withTransaction(body).pipe(
      Effect.tap(() => PubSub.publish(changes, undefined)),
      Effect.mapError(asStorageError(operation)),
      Effect.uninterruptible,
    ),
  keep: (operation) => (body) =>
    sql
      .withTransaction(body)
      .pipe(Effect.mapError(asStorageError(operation)), Effect.uninterruptible),
  read: (operation) => (body) =>
    NodeSqliteClient.readOnly(sql.withTransaction(body)).pipe(
      Effect.mapError(asStorageError(operation)),
    ),
});
