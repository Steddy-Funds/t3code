// oxlint-disable effecttsgo/node-builtin-import -- FileSystem has no O_NOFOLLOW or O_NONBLOCK
import * as NodeFS from "node:fs";

import type { GatewayBudgetCheckResult, GatewayBudgetKeyFileRefusal } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { GATEWAY_KEY, gatewayBudgetsUrl } from "./GatewayBudgetClient.ts";
import * as GatewayBudgetConnection from "./GatewayBudgetConnection.ts";

/** @public */
export const KEY_FILE_NAME = "gateway-budget.key";
const KEY_FILES = {
  managers: { fileName: KEY_FILE_NAME, field: "key", label: "Gateway budget key" },
  users: { fileName: "gateway-user.key", field: "userKey", label: "The user's gateway key" },
  spares: { fileName: "gateway-spare.key", field: "spareKey", label: "The spare gateway key" },
} as const;
const OWNER_READS_AND_WRITES = 0o600n;
const PERMISSION_BITS = 0o7777n;
const MAX_KEY_BYTES = 4096n;

export class GatewayBudgetKeyFile extends Context.Service<
  GatewayBudgetKeyFile,
  {
    readonly take: Effect.Effect<Option.Option<GatewayBudgetKeyFileRefusal>>;
    readonly check: Effect.Effect<GatewayBudgetCheckResult>;
  }
>()("t3/gatewayBudget/GatewayBudgetKeyFile") {}

const refusalInWords: Record<GatewayBudgetKeyFileRefusal, string> = {
  no_address: "no valid gateway address is saved yet",
  settings_unreadable: "the server's settings could not be read",
  symlink: "it is a symbolic link",
  not_a_file: "it is not a regular file",
  wrong_owner: "it belongs to another user than the server's",
  wrong_mode: "its mode is not 600",
  empty: "it is empty",
  not_a_key: "it does not hold one key on one line",
  unreadable: "it could not be read",
  not_stored: "the key could not be stored",
  not_removed: "the key is stored, but the file could not be removed",
};

const settledByTheFileAlone: ReadonlySet<GatewayBudgetKeyFileRefusal> = new Set([
  "symlink",
  "not_a_file",
  "wrong_owner",
  "wrong_mode",
  "empty",
  "not_a_key",
]);

type FileIdentity = string;
type KeyFileContent =
  | { readonly _tag: "Key"; readonly key: Redacted.Redacted<string> }
  | { readonly _tag: "Refused"; readonly reason: GatewayBudgetKeyFileRefusal };

const refused = (reason: GatewayBudgetKeyFileRefusal): KeyFileContent => ({
  _tag: "Refused",
  reason,
});

const identityOf = (stats: NodeFS.BigIntStats): FileIdentity =>
  `${stats.dev}:${stats.ino}:${stats.ctimeNs}`;

const identityAt = (path: string): FileIdentity | null => {
  const stats = NodeFS.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stats === undefined ? null : identityOf(stats);
};

const refusalOf = (
  stats: NodeFS.BigIntStats,
  serverUserId: number,
): GatewayBudgetKeyFileRefusal | null => {
  if (stats.isSymbolicLink()) return "symlink";
  if (!stats.isFile()) return "not_a_file";
  if (stats.uid !== BigInt(serverUserId)) return "wrong_owner";
  if ((stats.mode & PERMISSION_BITS) !== OWNER_READS_AND_WRITES) return "wrong_mode";
  if (stats.size === 0n) return "empty";
  return stats.size > MAX_KEY_BYTES ? "not_a_key" : null;
};

const readKey = (path: string, serverUserId: number): KeyFileContent => {
  const named = refusalOf(NodeFS.lstatSync(path, { bigint: true }), serverUserId);
  if (named !== null) return refused(named);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const file = NodeFS.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = refusalOf(NodeFS.fstatSync(file, { bigint: true }), serverUserId);
    if (opened !== null) return refused(opened);
    const key = NodeFS.readFileSync(file, "utf8").trim();
    if (key === "") return refused("empty");
    return GATEWAY_KEY.test(key) ? { _tag: "Key", key: Redacted.make(key) } : refused("not_a_key");
  } finally {
    NodeFS.closeSync(file);
  }
};

const removeIfStill = (path: string, identity: FileIdentity) => {
  if (identityAt(path) !== identity) return "replaced";
  NodeFS.unlinkSync(path);
  return "removed";
};

const attempt = <A>(work: () => A, whenItFails: A) =>
  Effect.sync(() => {
    try {
      return work();
    } catch {
      return whenItFails;
    }
  });

const makeTaker = Effect.fnUntraced(function* ({
  fileName,
  field,
  label,
}: (typeof KEY_FILES)[keyof typeof KEY_FILES]) {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverUserId = yield* HostProcess.UserId;
  const path = (yield* Path.Path).join(config.stateDir, fileName);
  let standing: {
    readonly identity: FileIdentity;
    readonly reason: GatewayBudgetKeyFileRefusal;
  } | null = null;

  const refuse = Effect.fnUntraced(function* (
    identity: FileIdentity,
    reason: GatewayBudgetKeyFileRefusal,
  ) {
    if (standing?.identity !== identity || standing.reason !== reason) {
      standing = { identity, reason };
      yield* Effect.logWarning(`${label} not taken from ${path}: ${refusalInWords[reason]}.`);
    }
    return Option.some(reason);
  });

  const storeKey = (key: Redacted.Redacted<string>) =>
    settings.updateSettings({ gatewayBudget: { [field]: Redacted.value(key) } }).pipe(
      Effect.andThen(secrets.get(`gateway-budget-${field}`)),
      Effect.map(
        (stored) =>
          Option.isSome(stored) &&
          Buffer.from(stored.value).equals(Buffer.from(Redacted.value(key))),
      ),
      Effect.orElseSucceed(() => false),
    );

  const remove = Effect.fnUntraced(function* (identity: FileIdentity) {
    const outcome = yield* attempt(() => removeIfStill(path, identity), "failed");
    if (outcome === "failed") return yield* refuse(identity, "not_removed");
    standing = null;
    yield* Effect.logInfo(
      outcome === "removed"
        ? `${label} taken from ${path}; the file is removed.`
        : `${label} taken from ${path}; the file has changed since and is read again.`,
    );
    return Option.none();
  });

  return Effect.gen(function* () {
    if (serverUserId === undefined) return Option.none();
    const identity = yield* attempt(() => identityAt(path), null);
    if (identity === null) {
      standing = null;
      return Option.none();
    }
    const known = standing?.identity === identity ? standing.reason : null;
    if (known === "not_removed") return yield* remove(identity);
    if (known !== null && settledByTheFileAlone.has(known)) return Option.some(known);

    const address = yield* settings.getSettings.pipe(
      Effect.map(({ gatewayBudget }) => gatewayBudget.url),
      Effect.orElseSucceed(() => null),
    );
    if (address === null) return yield* refuse(identity, "settings_unreadable");
    if (Option.isNone(gatewayBudgetsUrl(address))) return yield* refuse(identity, "no_address");

    const content = yield* attempt(() => readKey(path, serverUserId), refused("unreadable"));
    if (content._tag === "Refused") return yield* refuse(identity, content.reason);
    if (!(yield* storeKey(content.key))) return yield* refuse(identity, "not_stored");
    return yield* remove(identity);
  });
});

const make = Effect.gen(function* () {
  const connection = yield* GatewayBudgetConnection.GatewayBudgetConnection;
  const oneAtATime = yield* Semaphore.make(1);
  const { managers, users, spares } = yield* Effect.all({
    managers: makeTaker(KEY_FILES.managers),
    users: makeTaker(KEY_FILES.users),
    spares: makeTaker(KEY_FILES.spares),
  });
  const take = Effect.all([managers, users, spares]).pipe(
    Effect.map(([refusal]) => refusal),
    oneAtATime.withPermit,
  );

  return GatewayBudgetKeyFile.of({
    take,
    check: Effect.flatMap(
      take,
      Option.match({
        onNone: () => connection.check,
        onSome: (reason) => Effect.succeed({ _tag: "KeyFileRefused", reason } as const),
      }),
    ),
  });
});

export const layer = Layer.effect(GatewayBudgetKeyFile, make);

export const layerWatch = Layer.effectDiscard(
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const keyFile = yield* GatewayBudgetKeyFile;
    yield* scheduler.register("gateway-budget-key-file", Effect.asVoid(keyFile.take));
  }),
);
