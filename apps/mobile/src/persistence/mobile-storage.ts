import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as MobileSecureStorage from "./mobile-secure-storage";

const AGENT_AWARENESS_DEVICE_ID_KEY = "t3code.agent-awareness.device-id";
const ANALYTICS_DEVICE_ID_KEY = "t3code.analytics.device-id";
const AGENT_AWARENESS_REGISTRATION_KEY = "t3code.agent-awareness.registration";
const RECENT_THREAD_SHORTCUTS_KEY = "t3code.recent-thread-shortcuts";
const MAILBOX_DEVICE_ID_KEY = "t3code.mailbox.device-id";
const MAILBOX_DEVICE_REGISTRATIONS_KEY = "t3code.mailbox.device-registrations";
const MAILBOX_NOTIFICATION_PROMPTED_KEY = "t3code.mailbox.notification-prompted";
const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class MobileStorageDecodeError extends Schema.TaggedError<MobileStorageDecodeError>()(
  "MobileStorageDecodeError",
  {
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode mobile storage value for key ${this.key}.`;
  }
}

export class MobileStorageEncodeError extends Schema.TaggedError<MobileStorageEncodeError>()(
  "MobileStorageEncodeError",
  {
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to encode mobile storage value for key ${this.key}.`;
  }
}

export class MobileDeviceIdGenerationError extends Schema.TaggedError<MobileDeviceIdGenerationError>()(
  "MobileDeviceIdGenerationError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to generate the mobile agent-awareness device id.";
  }
}

export interface AgentAwarenessRegistrationRecord {
  readonly identity: string;
  readonly signature: string;
  readonly pushToStartToken?: string;
}

export interface RecentThreadShortcut {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}

export interface MailboxDeviceRegistrationRecord {
  readonly sessionId: string;
  readonly token: string;
  readonly environment: "sandbox" | "production";
  readonly bundleId: string;
  readonly name: string;
  readonly registeredAt: number;
  readonly removed?: boolean;
}

export class MobileStorage extends Context.Service<
  MobileStorage,
  {
    readonly loadOrCreateAgentAwarenessDeviceId: Effect.Effect<
      string,
      MobileSecureStorage.MobileSecureStorageError | MobileDeviceIdGenerationError
    >;
    /** Random and used only by analytics, so its hash links to nothing the relay stores. */
    readonly loadOrCreateAnalyticsDeviceId: Effect.Effect<
      string,
      MobileSecureStorage.MobileSecureStorageError | MobileDeviceIdGenerationError
    >;
    readonly loadAgentAwarenessDeviceId: Effect.Effect<
      string | null,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly loadAgentAwarenessRegistrationRecord: Effect.Effect<
      AgentAwarenessRegistrationRecord | null,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly saveAgentAwarenessRegistrationRecord: (
      record: AgentAwarenessRegistrationRecord,
    ) => Effect.Effect<
      void,
      MobileSecureStorage.MobileSecureStorageError | MobileStorageEncodeError
    >;
    readonly clearAgentAwarenessRegistrationRecord: Effect.Effect<
      void,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly loadRecentThreadShortcuts: Effect.Effect<
      ReadonlyArray<RecentThreadShortcut>,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly saveRecentThreadShortcuts: (
      threads: ReadonlyArray<RecentThreadShortcut>,
    ) => Effect.Effect<
      void,
      MobileSecureStorage.MobileSecureStorageError | MobileStorageEncodeError
    >;
    readonly loadOrCreateMailboxDeviceId: Effect.Effect<
      string,
      MobileSecureStorage.MobileSecureStorageError | MobileDeviceIdGenerationError
    >;
    readonly loadMailboxDeviceRegistrations: Effect.Effect<
      Readonly<Record<string, MailboxDeviceRegistrationRecord>>,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly saveMailboxDeviceRegistration: (
      environmentId: string,
      record: MailboxDeviceRegistrationRecord,
    ) => Effect.Effect<
      void,
      MobileSecureStorage.MobileSecureStorageError | MobileStorageEncodeError
    >;
    readonly clearMailboxDeviceRegistration: (
      environmentId: string,
    ) => Effect.Effect<
      void,
      MobileSecureStorage.MobileSecureStorageError | MobileStorageEncodeError
    >;
    readonly loadMailboxNotificationPrompted: Effect.Effect<
      boolean,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly markMailboxNotificationPrompted: Effect.Effect<
      void,
      MobileSecureStorage.MobileSecureStorageError
    >;
  }
>()("@t3tools/mobile/persistence/mobile-storage/MobileStorage") {}

export const make = Effect.fn("MobileStorage.make")(function* () {
  const secureStorage = yield* MobileSecureStorage.MobileSecureStorage;
  const deviceIdLock = yield* Semaphore.make(1);
  const mailboxRegistrationLock = yield* Semaphore.make(1);

  const parseJson = <A>(key: string, raw: string): A | null => {
    if (!raw.trim()) return null;
    try {
      return JSON.parse(raw) as A;
    } catch (cause) {
      console.warn(
        "[mobile-storage] ignored invalid JSON",
        new MobileStorageDecodeError({ key, cause }),
      );
      return null;
    }
  };

  const readJson = Effect.fn("MobileStorage.readJson")(function* <A>(key: string) {
    const raw = (yield* secureStorage.getItem(key)) ?? "";
    return parseJson<A>(key, raw);
  });

  const writeJson = Effect.fn("MobileStorage.writeJson")(function* (key: string, value: unknown) {
    const encoded = yield* encodeJson(value).pipe(
      Effect.mapError((cause) => new MobileStorageEncodeError({ key, cause })),
    );
    yield* secureStorage.setItem(key, encoded);
  });

  const loadOrCreateRandomId = Effect.fn("MobileStorage.loadOrCreateRandomId")(function* (
    key: string,
  ) {
    const existing = yield* secureStorage.getItem(key);
    if (existing?.trim()) return existing;
    const created = yield* Effect.tryPromise({
      try: () => import("../lib/uuid").then(({ uuidv4 }) => uuidv4()),
      catch: (cause) => new MobileDeviceIdGenerationError({ cause }),
    });
    yield* secureStorage.setItem(key, created);
    return created;
  }, deviceIdLock.withPermits(1));
  const loadOrCreateAgentAwarenessDeviceId = loadOrCreateRandomId(AGENT_AWARENESS_DEVICE_ID_KEY);

  const loadAgentAwarenessDeviceId = secureStorage
    .getItem(AGENT_AWARENESS_DEVICE_ID_KEY)
    .pipe(Effect.map((existing) => (existing?.trim() ? existing : null)));

  const loadAgentAwarenessRegistrationRecord = readJson<AgentAwarenessRegistrationRecord>(
    AGENT_AWARENESS_REGISTRATION_KEY,
  ).pipe(
    Effect.map((parsed) => {
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.identity !== "string" ||
        typeof parsed.signature !== "string"
      ) {
        return null;
      }
      return {
        identity: parsed.identity,
        signature: parsed.signature,
        ...(typeof parsed.pushToStartToken === "string" && parsed.pushToStartToken
          ? { pushToStartToken: parsed.pushToStartToken }
          : {}),
      };
    }),
  );

  const loadRecentThreadShortcuts = readJson<{
    readonly threads?: ReadonlyArray<RecentThreadShortcut>;
  }>(RECENT_THREAD_SHORTCUTS_KEY).pipe(
    Effect.map((parsed) =>
      pipe(
        parsed?.threads ?? [],
        Arr.filter(
          (thread) =>
            typeof thread?.environmentId === "string" &&
            thread.environmentId.length > 0 &&
            typeof thread.threadId === "string" &&
            thread.threadId.length > 0 &&
            typeof thread.title === "string",
        ),
      ),
    ),
  );

  const loadOrCreateMailboxDeviceId = loadOrCreateRandomId(MAILBOX_DEVICE_ID_KEY);

  const loadMailboxDeviceRegistrations = readJson<Record<string, unknown>>(
    MAILBOX_DEVICE_REGISTRATIONS_KEY,
  ).pipe(
    Effect.map((parsed) => {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      const valid: Record<string, MailboxDeviceRegistrationRecord> = {};
      for (const [environmentId, entry] of Object.entries(parsed)) {
        if (!environmentId || !entry || typeof entry !== "object" || Array.isArray(entry)) {
          continue;
        }
        const record = entry as Record<string, unknown>;
        if (
          typeof record.sessionId !== "string" ||
          typeof record.token !== "string" ||
          (record.environment !== "sandbox" && record.environment !== "production") ||
          typeof record.bundleId !== "string" ||
          typeof record.name !== "string" ||
          typeof record.registeredAt !== "number" ||
          !Number.isFinite(record.registeredAt)
        ) {
          continue;
        }
        valid[environmentId] = {
          sessionId: record.sessionId,
          token: record.token,
          environment: record.environment,
          bundleId: record.bundleId,
          name: record.name,
          registeredAt: record.registeredAt,
          ...(record.removed === true ? { removed: true } : {}),
        };
      }
      return valid;
    }),
  );

  const saveMailboxDeviceRegistration = Effect.fn("MobileStorage.saveMailboxDeviceRegistration")(
    function* (environmentId: string, record: MailboxDeviceRegistrationRecord) {
      const current = yield* loadMailboxDeviceRegistrations;
      yield* writeJson(MAILBOX_DEVICE_REGISTRATIONS_KEY, {
        ...current,
        [environmentId]: record,
      });
    },
    mailboxRegistrationLock.withPermits(1),
  );

  const clearMailboxDeviceRegistration = Effect.fn("MobileStorage.clearMailboxDeviceRegistration")(
    function* (environmentId: string) {
      const current = yield* loadMailboxDeviceRegistrations;
      if (!(environmentId in current)) return;
      const next: Record<string, MailboxDeviceRegistrationRecord> = {};
      for (const [key, value] of Object.entries(current)) {
        if (key !== environmentId) next[key] = value;
      }
      if (Object.keys(next).length === 0) {
        yield* secureStorage.setItem(MAILBOX_DEVICE_REGISTRATIONS_KEY, "");
        return;
      }
      yield* writeJson(MAILBOX_DEVICE_REGISTRATIONS_KEY, next);
    },
    mailboxRegistrationLock.withPermits(1),
  );

  const loadMailboxNotificationPrompted = secureStorage
    .getItem(MAILBOX_NOTIFICATION_PROMPTED_KEY)
    .pipe(Effect.map((value) => value === "1"));

  const markMailboxNotificationPrompted = secureStorage.setItem(
    MAILBOX_NOTIFICATION_PROMPTED_KEY,
    "1",
  );

  return MobileStorage.of({
    loadOrCreateAgentAwarenessDeviceId,
    loadOrCreateAnalyticsDeviceId: loadOrCreateRandomId(ANALYTICS_DEVICE_ID_KEY),
    loadAgentAwarenessDeviceId,
    loadAgentAwarenessRegistrationRecord,
    saveAgentAwarenessRegistrationRecord: Effect.fn(
      "MobileStorage.saveAgentAwarenessRegistrationRecord",
    )((record) => writeJson(AGENT_AWARENESS_REGISTRATION_KEY, record)),
    clearAgentAwarenessRegistrationRecord: secureStorage.setItem(
      AGENT_AWARENESS_REGISTRATION_KEY,
      "",
    ),
    loadRecentThreadShortcuts,
    saveRecentThreadShortcuts: Effect.fn("MobileStorage.saveRecentThreadShortcuts")((threads) =>
      writeJson(RECENT_THREAD_SHORTCUTS_KEY, { threads }),
    ),
    loadOrCreateMailboxDeviceId,
    loadMailboxDeviceRegistrations,
    saveMailboxDeviceRegistration,
    clearMailboxDeviceRegistration,
    loadMailboxNotificationPrompted,
    markMailboxNotificationPrompted,
  });
});

export const layer = Layer.effect(MobileStorage, make());
