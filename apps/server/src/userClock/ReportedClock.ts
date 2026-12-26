import {
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
  type ClientActivityClientId,
  type UserClock,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SynchronizedRef from "effect/SynchronizedRef";

interface Device {
  readonly clientId: ClientActivityClientId;
  readonly clock: UserClock;
}

interface UsersDevice extends Device {
  readonly typedOn: boolean;
}

/** One device's connection, as the choice of the user's clock sees it. */
export interface DeviceConnection {
  readonly shows: (
    clientId: ClientActivityClientId,
    clock: UserClock | undefined,
  ) => Effect.Effect<void>;
  readonly typedOn: Effect.Effect<void>;
}

/** A connection that never sets the user's clock. */
export const otherDevice: DeviceConnection = {
  shows: () => Effect.void,
  typedOn: Effect.void,
};

/** Which device's clock is the user's: the one they typed on last, else the one connected last. */
export class ReportedClock extends Context.Service<
  ReportedClock,
  {
    readonly current: Effect.Effect<UserClock | null>;
    /** A session that can't write to threads is somebody looking on: it never sets the clock. */
    readonly connect: (session: {
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    }) => Effect.Effect<DeviceConnection>;
  }
>()("t3/userClock/ReportedClock") {}

const ensureUserClockTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS user_clock (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      client_id TEXT NOT NULL,
      time_zone TEXT NOT NULL,
      hour12 INTEGER NOT NULL,
      typed_on INTEGER NOT NULL
    )
  `;
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureUserClockTable.pipe(Effect.orDie);
  const rows = yield* sql<{
    readonly client_id: string;
    readonly time_zone: string;
    readonly hour12: number;
    readonly typed_on: number;
  }>`SELECT client_id, time_zone, hour12, typed_on FROM user_clock`.pipe(Effect.orDie);
  const kept = rows[0];
  const usersDevice = yield* SynchronizedRef.make<UsersDevice | null>(
    kept
      ? {
          clientId: kept.client_id,
          clock: { timeZone: kept.time_zone, hour12: kept.hour12 === 1 },
          typedOn: kept.typed_on === 1,
        }
      : null,
  );

  const keep = Effect.fn("ReportedClock.keep")(function* ({
    clientId,
    clock,
    typedOn,
  }: UsersDevice) {
    yield* sql`
      INSERT OR REPLACE INTO user_clock (id, client_id, time_zone, hour12, typed_on)
      VALUES (1, ${clientId}, ${clock.timeZone}, ${clock.hour12 ? 1 : 0}, ${typedOn ? 1 : 0})
    `.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("The user's clock is not kept for the next start.", { cause }),
      ),
    );
  });

  let lastTyping = 0;
  let typingOnUsersDevice = 0;
  const choose = (next: (now: UsersDevice | null) => UsersDevice | null) =>
    SynchronizedRef.updateEffect(usersDevice, (now) => {
      const chosen = next(now);
      return chosen === null || Equal.equals(chosen, now)
        ? Effect.succeed(now)
        : Effect.as(keep(chosen), chosen);
    }).pipe(Effect.uninterruptible);

  return ReportedClock.of({
    current: Effect.map(SynchronizedRef.get(usersDevice), (device) => device?.clock ?? null),
    connect: Effect.fn("ReportedClock.connect")((session) =>
      Effect.sync(() => {
        if (!session.scopes.includes(AuthOrchestrationOperateScope)) return otherDevice;
        let device: Device | null = null;
        let typedHere = 0;
        return {
          shows: (clientId, clock) =>
            clock === undefined
              ? Effect.void
              : choose((now) => {
                  const justConnected = device === null;
                  const reported = { clientId, clock };
                  device = reported;
                  if (typedHere > typingOnUsersDevice) {
                    typingOnUsersDevice = typedHere;
                    return { ...reported, typedOn: true };
                  }
                  if (now?.clientId === clientId) return { ...now, clock };
                  if (now === null || (justConnected && !now.typedOn)) {
                    return { ...reported, typedOn: false };
                  }
                  return now;
                }),
          typedOn: choose((now) => {
            lastTyping += 1;
            typedHere = lastTyping;
            if (device === null) return now;
            typingOnUsersDevice = typedHere;
            return { ...device, typedOn: true };
          }),
        } satisfies DeviceConnection;
      }),
    ),
  });
});

export const layer = Layer.effect(ReportedClock, make);
