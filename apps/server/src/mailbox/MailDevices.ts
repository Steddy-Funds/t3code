import {
  type AuthSessionId,
  MailboxStorageError,
  type MailDesktopNotice,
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
export const monotonicMillis = Clock.monotonicTimeNanos.pipe(
  Effect.map((now) => Number(now / 1_000_000n)),
);
const inactiveBefore = (now: DateTime.Utc) =>
  DateTime.formatIso(DateTime.subtractDuration(now, "60 days"));
const decodeRegistration = Schema.decodeUnknownEffect(MailDeviceRegistration);

interface DesktopVisit {
  readonly active: boolean;
  readonly visit: symbol;
}

type Stored<A> = Effect.Effect<A, MailboxStorageError>;

export class MailDevices extends Context.Service<
  MailDevices,
  {
    readonly register: (
      session: AuthSessionId,
      input: MailDeviceRegistration,
      connection?: { readonly canManage?: boolean; readonly socket?: symbol },
    ) => Stored<void>;
    readonly presence: (
      session: AuthSessionId,
      input: MailDesktopPresence,
      socket?: symbol,
    ) => Stored<void>;
    readonly disconnect: (socket: symbol) => Effect.Effect<void>;
    readonly setEnabled: (input: MailSetDeviceEnabledInput) => Stored<void>;
    readonly remove: (input: MailRemoveDeviceInput) => Stored<void>;
    readonly setApnsKey: (input: MailSetApnsKeyInput) => Stored<void>;
    readonly current: Stored<{
      readonly notifications: MailNotifications;
      readonly reconnecting: boolean;
      readonly badges: ReadonlyMap<string, number>;
      readonly phoneRevision: number;
      readonly desktops: ReadonlyMap<string, DesktopVisit>;
    }>;
    readonly offer: (notices: ReadonlyArray<MailDesktopNotice>) => Effect.Effect<void>;
    readonly expire: Stored<void>;
    readonly untilExpiry: Effect.Effect<number>;
    readonly send: (
      id: string,
      notice: MailApns.PhoneNotice,
      stillWanted: Stored<boolean>,
    ) => Stored<"sent" | "failed" | "cancelled">;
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
      name TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      token TEXT, environment TEXT, bundle_id TEXT, badge INTEGER NOT NULL DEFAULT 0,
      UNIQUE (token, environment, bundle_id)
    )
  `;
  yield* sql`CREATE TABLE IF NOT EXISTS mailbox_device_off (id TEXT PRIMARY KEY)`;

  const connectedDesktops = new Map<
    string,
    { socket: symbol; activeUntil: number; visit: symbol }
  >();
  let desktopNotices: ReadonlyArray<MailDesktopNotice> = [];
  let phoneRevision = 0;
  const knownDesktops = yield* sql<{ readonly id: string }>`
    SELECT id FROM mailbox_device WHERE kind = 'desktop'
  `;
  const awaitingHeartbeat = new Set(knownDesktops.map(({ id }) => id));
  const reconnectBy = (yield* monotonicMillis) + SILENCE_MS;

  const heartbeat = Effect.fn("MailDevices.heartbeat")(function* (
    { id, active }: MailDesktopPresence,
    socket?: symbol,
  ) {
    const now = yield* monotonicMillis;
    const previous = connectedDesktops.get(id);
    const first = awaitingHeartbeat.delete(id);
    const connection = socket ?? previous?.socket ?? Symbol();
    const wasActive = previous && previous.activeUntil > now;
    const visit =
      previous?.socket === connection && (!active || wasActive) ? previous.visit : Symbol();
    connectedDesktops.set(id, {
      socket: connection,
      visit,
      activeUntil: active ? now + SILENCE_MS : 0,
    });
    return first || previous?.socket !== connection || wasActive !== active;
  });

  const disconnect = (socket: symbol) =>
    Effect.suspend(() => {
      let changed = false;
      for (const [id, current] of connectedDesktops) {
        if (current.socket === socket) {
          connectedDesktops.delete(id);
          changed = true;
        }
      }
      return changed ? store.signal : Effect.void;
    });

  const forget = (id: string) => {
    connectedDesktops.delete(id);
    awaitingHeartbeat.delete(id);
  };

  const expire = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const removed = yield* sql<{ readonly id: string }>`
      DELETE FROM mailbox_device WHERE last_seen_at <= ${inactiveBefore(now)} OR NOT EXISTS (
        SELECT 1 FROM auth_sessions WHERE session_id = mailbox_device.session_id
          AND revoked_at IS NULL
      ) RETURNING id
    `;
    for (const { id } of removed) forget(id);
    let changed = removed.length > 0;
    const elapsed = yield* monotonicMillis;
    if (awaitingHeartbeat.size && elapsed >= reconnectBy) {
      awaitingHeartbeat.clear();
      changed = true;
    }
    for (const presence of connectedDesktops.values()) {
      if (presence.activeUntil && presence.activeUntil <= elapsed) {
        presence.activeUntil = 0;
        changed = true;
      }
    }
    if (changed) yield* store.signal;
  }).pipe(Effect.mapError(failed("device.expire")), Effect.withSpan("MailDevices.expire"));

  const register: MailDevices["Service"]["register"] = Effect.fn("MailDevices.register")(
    function* (sessionId, input, connection) {
      const { canManage, socket } = connection ?? {};
      const now = DateTime.formatIso(yield* DateTime.now);
      const phone = input.kind === "iphone" ? input : null;
      if (phone) yield* expire;
      const rows = yield* sql`
        INSERT INTO mailbox_device (id, session_id, kind, name, last_seen_at, token, environment, bundle_id)
        SELECT ${input.id}, ${sessionId}, ${input.kind}, ${input.name}, ${now},
          ${phone && Redacted.value(phone.token).toLowerCase()},
          ${phone?.environment ?? null}, ${phone?.bundleId ?? null}
        WHERE EXISTS (SELECT 1 FROM auth_sessions WHERE session_id = ${sessionId} AND revoked_at IS NULL)
        ON CONFLICT (id) DO UPDATE SET
          session_id = excluded.session_id, name = excluded.name, token = excluded.token,
          environment = excluded.environment, bundle_id = excluded.bundle_id,
          last_seen_at = excluded.last_seen_at
        WHERE mailbox_device.kind = excluded.kind AND
          (mailbox_device.session_id = excluded.session_id OR ${canManage ? 1 : 0} OR NOT EXISTS (
            SELECT 1 FROM auth_sessions WHERE session_id = mailbox_device.session_id
              AND revoked_at IS NULL
          ))
        RETURNING id
      `;
      if (rows.length === 0)
        return yield* new MailboxStorageError({ operation: "device.register" });
      if (input.kind === "desktop") yield* heartbeat(input, socket ?? Symbol());
      else phoneRevision++;
      yield* store.signal;
    },
    Effect.mapError(failed("device.register")),
  );

  const presence: MailDevices["Service"]["presence"] = Effect.fn("MailDevices.presence")(
    function* (sessionId, input, socket) {
      const now = yield* DateTime.now;
      const previous = connectedDesktops.get(input.id);
      if (socket && previous && previous.socket !== socket)
        return yield* new MailboxStorageError({ operation: "device.presence" });
      const shown = new Set(input.shown);
      const offers =
        shown.size === 0
          ? []
          : desktopNotices.filter(
              (offer) => offer.deviceId === input.id && shown.has(offer.eventId),
            );
      yield* Effect.gen(function* () {
        const rows = yield* sql`
          UPDATE mailbox_device SET last_seen_at = ${DateTime.formatIso(now)}
          WHERE id = ${input.id} AND kind = 'desktop' AND session_id = ${sessionId}
            AND last_seen_at > ${inactiveBefore(now)}
            AND EXISTS (SELECT 1 FROM auth_sessions WHERE session_id = ${sessionId} AND revoked_at IS NULL)
          RETURNING id
        `;
        if (rows.length === 0)
          return yield* new MailboxStorageError({ operation: "device.presence" });
        for (const { eventId } of offers)
          yield* store.noticeReached(eventId, `desktop:${input.id}`);
      }).pipe(store.keep("device.presence"));
      const changed = yield* heartbeat(input, socket);
      if (changed || offers.length) yield* store.signal;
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
      WHERE s.revoked_at IS NULL AND d.last_seen_at > ${inactiveBefore(now)}
      ORDER BY d.rowid
    `;
    const elapsed = yield* monotonicMillis;
    let reconnecting = false;
    const desktops = new Map<string, DesktopVisit>();
    const badges = new Map<string, number>();
    const devices = rows.map(({ id, name, kind, enabled, hasToken, badge }): MailDevice => {
      if (kind === "desktop") {
        if (enabled && awaitingHeartbeat.has(id) && elapsed < reconnectBy) reconnecting = true;
        const presence = connectedDesktops.get(id);
        const active = !!presence && presence.activeUntil > elapsed;
        if (presence && enabled) desktops.set(id, { active, visit: presence.visit });
        return {
          id,
          name,
          kind,
          enabled: !!enabled,
          connected: !!presence,
          active,
        };
      }
      if (enabled && hasToken) badges.set(id, badge);
      return { id, name, kind, enabled: !!enabled, hasToken: !!hasToken };
    });
    return {
      notifications: { devices, desktopNotices, hasApnsKey: yield* apns.hasKey },
      reconnecting,
      badges,
      phoneRevision,
      desktops,
    };
  }).pipe(Effect.mapError(failed("device.list")), Effect.withSpan("MailDevices.current"));

  const phoneFor = Effect.fn("MailDevices.phoneFor")(
    function* (id: string) {
      const now = yield* DateTime.now;
      const [row] = yield* sql`
      SELECT d.id, d.name, d.kind, d.token, d.environment, d.bundle_id AS "bundleId"
      FROM mailbox_device d JOIN auth_sessions s ON d.session_id = s.session_id
      WHERE d.id = ${id} AND d.kind = 'iphone' AND d.token IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM mailbox_device_off WHERE id = d.id)
        AND s.revoked_at IS NULL AND d.last_seen_at > ${inactiveBefore(now)}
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
      if (!phone) return "cancelled" as const;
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
      if (outcome !== "sent" && "mailId" in notice) return "failed" as const;
      yield* sql`
        UPDATE mailbox_device SET badge = ${notice.badge} WHERE id = ${id} AND token = ${token}
      `.pipe(Effect.mapError(failed("device.badge")));
      return outcome === "sent" ? ("sent" as const) : ("failed" as const);
    },
  );

  return MailDevices.of({
    register,
    presence,
    disconnect,
    current,
    offer: Effect.fn("MailDevices.offer")((notices) => {
      if (
        notices.length === desktopNotices.length &&
        notices.every(
          (notice, index) =>
            notice.eventId === desktopNotices[index]?.eventId &&
            notice.deviceId === desktopNotices[index]?.deviceId,
        )
      )
        return Effect.void;
      desktopNotices = notices;
      return store.signal;
    }),
    expire,
    untilExpiry: monotonicMillis.pipe(
      Effect.map((now) => {
        let next = awaitingHeartbeat.size ? reconnectBy : Infinity;
        for (const { activeUntil } of connectedDesktops.values()) {
          if (activeUntil > 0) next = Math.min(next, activeUntil);
        }
        return next - now;
      }),
    ),
    send,
    setEnabled: Effect.fn("MailDevices.setEnabled")(function* ({ id, enabled }) {
      if (enabled) {
        phoneRevision++;
        yield* sql`DELETE FROM mailbox_device_off WHERE id = ${id}`;
      } else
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
      phoneRevision++;
      yield* store.signal;
    }),
  });
});

export const layer = Layer.effect(MailDevices, make);
