import {
  type AuthSessionId,
  MailboxStorageError,
  type MailDesktopPresence,
  type MailDevice,
  MailDeviceRegistration,
  type MailNotifications,
  type MailRemoveDeviceInput,
  type MailSetApnsKeyInput,
  type MailSetDeviceEnabledInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as MailApns from "./MailApns.ts";
import * as MailStore from "./MailStore.ts";

const SILENCE_MS = 90_000;
const decodeRegistration = Schema.decodeUnknownEffect(MailDeviceRegistration);

type Stored<A> = Effect.Effect<A, MailboxStorageError>;

export class MailDevices extends Context.Service<
  MailDevices,
  {
    readonly register: (session: AuthSessionId, input: MailDeviceRegistration) => Stored<void>;
    readonly presence: (session: AuthSessionId, input: MailDesktopPresence) => Stored<void>;
    readonly setEnabled: (input: MailSetDeviceEnabledInput) => Stored<void>;
    readonly remove: (input: MailRemoveDeviceInput) => Stored<void>;
    readonly setApnsKey: (input: MailSetApnsKeyInput) => Stored<void>;
    readonly current: Stored<{
      readonly notifications: MailNotifications;
      readonly reconnecting: boolean;
      readonly badges: ReadonlyMap<string, number>;
    }>;
    readonly expire: Stored<void>;
    readonly nextExpiry: Effect.Effect<number>;
    readonly send: (
      id: string,
      notice: MailApns.PhoneNotice,
      stillWanted: Stored<boolean>,
    ) => Stored<"sent" | "skipped" | "cancelled">;
  }
>()("t3/mailbox/MailDevices") {}

const failed = (operation: string) => () => new MailboxStorageError({ operation });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* MailStore.MailStore;
  const apns = yield* MailApns.MailApns;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_device (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL,
      name TEXT NOT NULL,
      token TEXT, environment TEXT, bundle_id TEXT, badge INTEGER NOT NULL DEFAULT 0,
      UNIQUE (token, environment, bundle_id)
    )
  `;
  yield* sql`CREATE TABLE IF NOT EXISTS mailbox_device_off (id TEXT PRIMARY KEY)`;

  const activeUntil = new Map<string, number>();
  const desktops = yield* sql<{ readonly id: string }>`
    SELECT id FROM mailbox_device WHERE kind = 'desktop'
  `;
  const awaitingHeartbeat = new Set(desktops.map(({ id }) => id));
  const reconnectBy = (yield* Clock.currentTimeMillis) + SILENCE_MS;

  const heartbeat = Effect.fn("MailDevices.heartbeat")(function* ({
    id,
    active,
  }: MailDesktopPresence) {
    const now = yield* Clock.currentTimeMillis;
    const wasActive = (activeUntil.get(id) ?? 0) > now;
    const first = awaitingHeartbeat.delete(id);
    if (active) activeUntil.set(id, now + SILENCE_MS);
    else activeUntil.delete(id);
    return first || wasActive !== active;
  });

  const register: MailDevices["Service"]["register"] = Effect.fn("MailDevices.register")(
    function* (sessionId, input) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const phone = input.kind === "iphone" ? input : null;
      const rows = yield* sql`
        INSERT INTO mailbox_device (id, session_id, kind, name, token, environment, bundle_id)
        SELECT ${input.id}, ${sessionId}, ${input.kind}, ${input.name},
          ${phone && Redacted.value(phone.token).toLowerCase()},
          ${phone?.environment ?? null}, ${phone?.bundleId ?? null}
        WHERE EXISTS (SELECT 1 FROM auth_sessions WHERE session_id = ${sessionId}
          AND revoked_at IS NULL AND expires_at > ${now})
        ON CONFLICT (id) DO UPDATE SET
          session_id = excluded.session_id, name = excluded.name, token = excluded.token,
          environment = excluded.environment, bundle_id = excluded.bundle_id
        WHERE mailbox_device.kind = excluded.kind AND
          (mailbox_device.session_id = excluded.session_id OR NOT EXISTS (
            SELECT 1 FROM auth_sessions WHERE session_id = mailbox_device.session_id
              AND revoked_at IS NULL AND expires_at > ${now}
          ))
        RETURNING id
      `;
      if (rows.length === 0)
        return yield* new MailboxStorageError({ operation: "device.register" });
      if (input.kind === "desktop") yield* heartbeat(input);
      yield* store.signal;
    },
    Effect.mapError(failed("device.register")),
  );

  const presence: MailDevices["Service"]["presence"] = Effect.fn("MailDevices.presence")(
    function* (sessionId, input) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* sql`
        SELECT 1 FROM mailbox_device d JOIN auth_sessions s ON d.session_id = s.session_id
        WHERE d.id = ${input.id} AND d.kind = 'desktop' AND d.session_id = ${sessionId}
          AND s.revoked_at IS NULL AND s.expires_at > ${now}
      `;
      if (rows.length === 0)
        return yield* new MailboxStorageError({ operation: "device.presence" });
      if (yield* heartbeat(input)) yield* store.signal;
    },
    Effect.mapError(failed("device.presence")),
  );

  const current = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const rows = yield* sql<{
      readonly id: string;
      readonly name: string;
      readonly kind: MailDevice["kind"];
      readonly enabled: number;
      readonly hasToken: number;
      readonly badge: number;
    }>`
      SELECT d.id, d.name, d.kind, disabled.id IS NULL AS enabled,
        d.token IS NOT NULL AS "hasToken", d.badge
      FROM mailbox_device d JOIN auth_sessions s ON d.session_id = s.session_id
      LEFT JOIN mailbox_device_off disabled ON disabled.id = d.id
      WHERE s.revoked_at IS NULL AND s.expires_at > ${DateTime.formatIso(now)}
      ORDER BY d.rowid
    `;
    let reconnecting = false;
    const badges = new Map<string, number>();
    const devices = rows.map(({ id, name, kind, enabled, hasToken, badge }): MailDevice => {
      if (kind === "desktop") {
        if (enabled && awaitingHeartbeat.has(id) && now.epochMilliseconds < reconnectBy)
          reconnecting = true;
        return {
          id,
          name,
          kind,
          enabled: !!enabled,
          active: (activeUntil.get(id) ?? 0) > now.epochMilliseconds,
        };
      }
      if (enabled && hasToken) badges.set(id, badge);
      return { id, name, kind, enabled: !!enabled, hasToken: !!hasToken };
    });
    return { notifications: { devices, hasApnsKey: yield* apns.hasKey }, reconnecting, badges };
  }).pipe(Effect.mapError(failed("device.list")), Effect.withSpan("MailDevices.current"));

  const forget = (id: string) => {
    activeUntil.delete(id);
    awaitingHeartbeat.delete(id);
  };

  const expire = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const removed = yield* sql<{ readonly id: string }>`
      DELETE FROM mailbox_device WHERE NOT EXISTS (
        SELECT 1 FROM auth_sessions WHERE session_id = mailbox_device.session_id
          AND revoked_at IS NULL AND expires_at > ${DateTime.formatIso(now)}
      ) RETURNING id
    `;
    for (const { id } of removed) forget(id);
    let changed = removed.length > 0;
    if (awaitingHeartbeat.size && now.epochMilliseconds >= reconnectBy) {
      awaitingHeartbeat.clear();
      changed = true;
    }
    for (const [id, expires] of activeUntil) {
      if (expires <= now.epochMilliseconds) {
        activeUntil.delete(id);
        changed = true;
      }
    }
    if (changed) yield* store.signal;
  }).pipe(Effect.mapError(failed("device.expire")), Effect.withSpan("MailDevices.expire"));

  const phoneFor = Effect.fn("MailDevices.phoneFor")(
    function* (id: string) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const [row] = yield* sql`
      SELECT d.id, d.name, d.kind, d.token, d.environment, d.bundle_id AS "bundleId"
      FROM mailbox_device d JOIN auth_sessions s ON d.session_id = s.session_id
      WHERE d.id = ${id} AND d.kind = 'iphone' AND d.token IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM mailbox_device_off WHERE id = d.id)
        AND s.revoked_at IS NULL AND s.expires_at > ${now}
    `;
      if (!row) return null;
      const phone = yield* decodeRegistration(row);
      return phone.kind === "iphone" ? phone : null;
    },
    Effect.mapError(failed("device.phone")),
  );

  const send: MailDevices["Service"]["send"] = Effect.fn("MailDevices.send")(
    function* (id, notice, stillWanted) {
      const phone = yield* phoneFor(id);
      if (!phone) return "skipped" as const;
      const token = Redacted.value(phone.token);
      const currentTarget = Effect.gen(function* () {
        const latest = yield* phoneFor(id);
        return (
          latest !== null &&
          token === Redacted.value(latest.token) &&
          phone.environment === latest.environment &&
          phone.bundleId === latest.bundleId &&
          (yield* stillWanted)
        );
      });
      const outcome = yield* apns.send(phone, notice, currentTarget);
      if (outcome === "cancelled") return outcome;
      if (outcome === "invalid") {
        const removed = yield* sql`
          UPDATE mailbox_device SET token = NULL WHERE id = ${id} AND token = ${token}
            AND environment = ${phone.environment} AND bundle_id = ${phone.bundleId}
          RETURNING id
        `.pipe(Effect.mapError(failed("device.clearToken")));
        if (removed.length === 0) return "cancelled" as const;
        yield* store.signal;
      }
      if (outcome !== "sent") return "skipped" as const;
      yield* sql`
        UPDATE mailbox_device SET badge = ${notice.badge} WHERE id = ${id} AND token = ${token}
      `.pipe(Effect.mapError(failed("device.badge")));
      return outcome;
    },
  );

  return MailDevices.of({
    register,
    presence,
    current,
    expire,
    nextExpiry: Effect.sync(() =>
      Math.min(awaitingHeartbeat.size ? reconnectBy : Infinity, ...activeUntil.values()),
    ),
    send,
    setEnabled: Effect.fn("MailDevices.setEnabled")(function* ({ id, enabled }) {
      if (enabled) yield* sql`DELETE FROM mailbox_device_off WHERE id = ${id}`;
      else
        yield* sql`
          INSERT OR IGNORE INTO mailbox_device_off (id)
          SELECT id FROM mailbox_device WHERE id = ${id}
        `;
    }, store.change("device.setEnabled")),
    remove: Effect.fn("MailDevices.remove")(function* ({ id }) {
      yield* sql`DELETE FROM mailbox_device WHERE id = ${id}`;
      yield* sql`DELETE FROM mailbox_device_off WHERE id = ${id}`;
      forget(id);
    }, store.change("device.remove")),
    setApnsKey: Effect.fn("MailDevices.setApnsKey")(function* ({ key }) {
      yield* apns.setKey(key);
      yield* store.signal;
    }),
  });
});

export const layer = Layer.effect(MailDevices, make);
