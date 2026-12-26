import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, it } from "@effect/vitest";
import type { SignedRosterEntry } from "@t3tools/contracts";
import { signRosterEntry } from "@t3tools/shared/signatureVerify.testkit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { watchRoster } from "./index.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Roster from "./IdentityRoster.ts";
import * as Check from "./SignatureCheck.ts";
import { at, clock, entry, key, signed, text } from "./signing.testkit.ts";

const services = Check.layer.pipe(
  Layer.provideMerge(Roster.layer),
  Layer.provideMerge(Check.layerAttachBridge),
);
const fresh = Roster.layer.pipe(Layer.provide(Sqlite.layerMemory), Layer.fresh);
const refuse = (roster: Roster.IdentityRoster["Service"], change: SignedRosterEntry) =>
  Effect.gen(function* () {
    const before = yield* roster.current;
    expect((yield* Effect.flip(roster.append(change))).code).toBe("verification_failed");
    expect(yield* roster.sync([change])).toMatchObject({ added: 0, roster: before });
    expect(yield* roster.current).toEqual(before);
  });

it.effect(
  "adds both tables without disturbing existing rows and rebuilds the roster after restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-roster-" });
      const original = path.join(temp, "source.sqlite");
      const copy = path.join(temp, "copy.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE existing (v TEXT)`;
        yield* sql`INSERT INTO existing VALUES ('kept')`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: original })));
      yield* fs.copyFile(original, copy);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tables = sql`SELECT name FROM sqlite_schema WHERE name IN ('identity_log','signed_messages')`;
        expect(yield* tables).toHaveLength(0);
        const a = yield* key("ash");
        const b = yield* key("brook");
        const result = yield* Effect.gen(function* () {
          const roster = yield* Roster.IdentityRoster;
          expect(yield* tables).toHaveLength(2);
          expect((yield* roster.current).log).toHaveLength(0);
          yield* clock(10);
          yield* roster.pinFirst(a);
          expect((yield* Effect.flip(roster.pinFirst(b))).code).toBe("already_pinned");
          yield* clock(12);
          return yield* roster.pinFirst({ ...b, allowRecovery: true });
        }).pipe(Effect.provide(services));
        expect(result.hasRecoveryBreak).toBe(true);
        expect(
          yield* Roster.IdentityRoster.use((r) => r.current).pipe(Effect.provide(services)),
        ).toEqual(result);
        expect(yield* sql`SELECT * FROM existing`).toEqual([{ v: "kept" }]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: copy })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses unchained, altered, wrongly dated and replayed entries on append and sync", () =>
  Effect.gen(function* () {
    const roster = yield* Roster.IdentityRoster;
    const a = yield* key("ash");
    const b = yield* key("brook");
    const c = yield* key("clay");
    const add = yield* entry(a, b, 11);
    expect((yield* Effect.flip(roster.append(add))).code).toBe("roster_empty");
    expect((yield* roster.sync([add])).added).toBe(0);
    yield* clock(10);
    yield* roster.pinFirst(a);
    yield* clock(15);
    for (const change of [
      yield* entry(b, c, 12),
      { ...add, person: "changed" },
      yield* entry(a, b, 9),
      yield* entry(a, b, 16),
      yield* entry(a, b, 11, "key-add", 12),
    ])
      yield* refuse(roster, change);
    yield* roster.append(add);
    yield* refuse(roster, add);
    yield* refuse(
      roster,
      yield* Effect.promise(() => signRosterEntry(add, a.privateKey, "2026-01-05T11:00:01.000Z")),
    );
    yield* refuse(roster, { ...add, createdAt: at(12) });
    yield* roster.append(yield* entry(a, b, 14, "key-remove"));
    yield* refuse(roster, yield* entry(b, b, 13));
    yield* refuse(roster, yield* entry(b, c, 13));
    yield* refuse(roster, yield* entry(a, b, 13));
  }).pipe(Effect.provide(fresh)),
);

it.effect(
  "a removal blocks late adds but drops an already accepted descendant only if it predates the add",
  () =>
    Effect.gen(function* () {
      const a = yield* key("ash");
      const b = yield* key("brook");
      const c = yield* key("clay");
      const addB = yield* entry(a, b, 11);
      const addC = yield* entry(b, c, 13);
      const remove = yield* entry(a, b, 14, "key-remove");
      const early = yield* entry(a, b, 12, "key-remove");
      for (const [first, second, kept] of [
        [remove, addC, false],
        [addC, remove, true],
        [addC, early, false],
      ] as const) {
        yield* Effect.gen(function* () {
          const roster = yield* Roster.IdentityRoster;
          yield* clock(10);
          yield* roster.pinFirst(a);
          yield* clock(15);
          yield* roster.append(addB);
          yield* roster.append(first);
          const result = yield* roster.sync([second]);
          expect(result.rejected).toBe(first === remove ? 1 : 0);
          expect(result.roster.keys.some((k) => k.fingerprint === c.fingerprint)).toBe(kept);
        }).pipe(Effect.provide(fresh));
      }
    }),
);

it.effect.each(["json", "signature"])(
  "corrupt removal %s disables trust, not server startup",
  (damage) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const a = yield* key("ash");
      const b = yield* key("brook");
      yield* Effect.gen(function* () {
        const roster = yield* Roster.IdentityRoster;
        yield* clock(10);
        yield* roster.pinFirst(a);
        yield* clock(15);
        yield* roster.append(yield* entry(a, b, 11));
        yield* roster.append(yield* entry(a, b, 14, "key-remove"));
      }).pipe(Effect.provide(services));
      const [saved] = yield* sql<{
        entry_json: string;
      }>`SELECT entry_json FROM identity_log WHERE created_at=${at(14)}`;
      const sig = yield* signed(a);
      if (damage === "json")
        yield* sql`UPDATE identity_log SET entry_json='{' WHERE created_at=${at(14)}`;
      else
        yield* sql`UPDATE identity_log SET entry_json=json_set(entry_json,'$.armored','damaged') WHERE created_at=${at(14)}`;
      yield* Effect.gen(function* () {
        const roster = yield* Roster.IdentityRoster;
        expect((yield* Effect.flip(roster.current)).code).toBe("storage_error");
        expect((yield* Effect.flip(roster.sync([]))).code).toBe("storage_error");
        const check = yield* Check.SignatureCheck;
        expect((yield* check.check(sig, text)).verdict.is).toBe("unknown_key");
        expect((yield* Effect.flip(check.recheckUnknown(a.fingerprint))).code).toBe(
          "storage_error",
        );
      }).pipe(Effect.provide(services));
      yield* sql`UPDATE identity_log SET entry_json=${saved!.entry_json} WHERE created_at=${at(14)}`;
      yield* Effect.gen(function* () {
        const bridge = yield* Check.SignatureAttachBridge;
        const seen = yield* Queue.unbounded<Check.MessageSignatureAttachCommand>();
        yield* bridge.bind((command) => Queue.offer(seen, command).pipe(Effect.asVoid));
        yield* watchRoster;
        expect(yield* Queue.take(seen)).toMatchObject({
          messageId: sig.statement.id,
          signature: { verdict: { is: "valid" } },
        });
      }).pipe(Effect.provide(services));
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("late re-adds restore historical removals on the live server as well as on restart", () =>
  Effect.gen(function* () {
    const a = yield* key("ash");
    const b = yield* key("brook");
    const c = yield* key("clay");
    const live = yield* Effect.gen(function* () {
      const roster = yield* Roster.IdentityRoster;
      yield* clock(10);
      yield* roster.pinFirst(a);
      yield* clock(15);
      yield* roster.sync([
        yield* entry(a, b, 11),
        yield* entry(a, c, 11),
        yield* entry(b, c, 14, "key-remove"),
      ]);
      yield* roster.append(yield* entry(a, b, 12, "key-remove"));
      expect(
        (yield* roster.current).keys.find((k) => k.fingerprint === c.fingerprint)?.removedAt,
      ).toBeUndefined();
      return yield* roster.append(yield* entry(a, b, 13));
    }).pipe(Effect.provide(services));
    const restarted = yield* Roster.IdentityRoster.use((r) => r.current).pipe(
      Effect.provide(services),
    );
    expect(restarted.keys.find((k) => k.fingerprint === c.fingerprint)?.removedAt).toBe(at(14));
    expect(live).toEqual(restarted);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("accepts a 1 ms key replacement batch in wrong order with the new key active", () =>
  Effect.gen(function* () {
    const roster = yield* Roster.IdentityRoster;
    const oldKey = yield* key("ash");
    const newKey = yield* key("ash");
    yield* clock(10);
    yield* roster.pinFirst(oldKey);
    yield* clock(12);
    const addAt = "2026-01-05T12:00:00.000Z";
    const removeAt = "2026-01-05T12:00:00.001Z";
    const addNew = yield* Effect.promise(() =>
      signRosterEntry(
        {
          kind: "key-add",
          person: newKey.person,
          github: newKey.github,
          role: "person",
          publicKey: newKey.publicKey,
          createdAt: addAt,
          signedBy: oldKey.fingerprint,
        },
        oldKey.privateKey,
        addAt,
      ),
    );
    const removeOld = yield* Effect.promise(() =>
      signRosterEntry(
        {
          kind: "key-remove",
          person: oldKey.person,
          github: oldKey.github,
          role: "person",
          publicKey: oldKey.publicKey,
          createdAt: removeAt,
          signedBy: oldKey.fingerprint,
        },
        oldKey.privateKey,
        removeAt,
      ),
    );
    const synced = yield* roster.sync([removeOld, addNew]);
    expect(synced.added).toBe(2);
    expect(synced.rejected).toBe(0);
    expect(
      synced.roster.keys.find((k) => k.fingerprint === newKey.fingerprint)?.removedAt,
    ).toBeUndefined();
    expect(synced.roster.keys.find((k) => k.fingerprint === oldKey.fingerprint)?.removedAt).toBe(
      removeAt,
    );
  }).pipe(Effect.provide(fresh)),
);
