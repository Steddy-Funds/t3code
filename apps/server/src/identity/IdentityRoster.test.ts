import { expect, it } from "@effect/vitest";
import type { SignedRosterEntry } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Roster from "./IdentityRoster.ts";
import * as Check from "./SignatureCheck.ts";
import { at, clock, entry, key, signed, text } from "./signing.testkit.ts";

const services = Check.layer.pipe(
  Layer.provideMerge(Roster.layer),
  Layer.provide(Check.layerAttachBridge),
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
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE existing (v TEXT)`;
      yield* sql`INSERT INTO existing VALUES ('kept')`;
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
    }).pipe(Effect.provide(Sqlite.layerMemory)),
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

it.effect("an unreadable removal disables trust, not server startup", () =>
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
    yield* sql`UPDATE identity_log SET entry_json='{' WHERE created_at=${at(14)}`;
    yield* Effect.gen(function* () {
      const roster = yield* Roster.IdentityRoster;
      expect((yield* Effect.flip(roster.current)).code).toBe("storage_error");
      const check = yield* Check.SignatureCheck;
      expect((yield* Effect.flip(check.check(yield* signed(b), text))).code).toBe("storage_error");
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
