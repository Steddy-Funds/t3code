import { expect, it } from "@effect/vitest";
import {
  CommandId,
  IdentityError,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  messageStanding,
  type SignedStatement,
  type SignatureProblem,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { verifyMessageSignature } from "@t3tools/shared/signatureVerify";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import * as Queue from "effect/Queue";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as Registry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Roster from "./IdentityRoster.ts";
import * as Check from "./SignatureCheck.ts";
import { layerBase, watchRoster } from "./index.ts";
import { at, clock, entry, key, signed, text } from "./signing.testkit.ts";

const services = Check.layer.pipe(
  Layer.provideMerge(Check.layerAttachBridge),
  Layer.provideMerge(Roster.layer),
  Layer.provideMerge(Sqlite.layerMemory),
);
const other = MessageId.make("message:other");
const bad: ReadonlyArray<
  [SignatureProblem, Partial<SignedStatement>, Check.SignatureCheckContext]
> = [
  ["unreadable", {}, {}],
  ["mismatch", {}, {}],
  ["wrong_address", {}, { expectedMessageId: other }],
  [
    "wrong_address",
    {},
    {
      expectedTo: {
        environmentId: EnvironmentId.make("environment:test"),
        threadId: ThreadId.make("thread:other"),
      },
    },
  ],
  [
    "wrong_address",
    {},
    {
      expectedTo: {
        environmentId: EnvironmentId.make("environment:other"),
        threadId: ThreadId.make("thread:test"),
      },
    },
  ],
  ["outdated_edit", {}, { previousDate: at(14) }],
  ["outdated_edit", { kind: "edit" }, { previousDate: at(13) }],
  ["file_changed", {}, { files: [{ sha256: "a".repeat(64), name: "notes" }] }],
  ["context_changed", {}, { contextSha256: "a".repeat(64) }],
  ["context_changed", { contextSha256: "a".repeat(64) }, { hasContextExpectation: true }],
  ["wrong_signer", { signers: ["github:ash", "github:brook"] }, {}],
];
it.effect.each(bad.map(([why, fields, ctx]) => ({ why, fields, ctx })))(
  "reports $why for $ctx",
  ({ why, fields, ctx }) =>
    Effect.gen(function* () {
      const a = yield* key("ash");
      const roster = yield* Roster.IdentityRoster;
      yield* clock(10);
      yield* roster.pinFirst(a);
      const check = yield* Check.SignatureCheck;
      const sig = yield* signed(a, fields);
      const result = yield* check.check(
        why === "unreadable" ? { ...sig, armored: "not armor" } : sig,
        why === "mismatch" ? text + "!" : text,
        ctx,
      );
      expect(result.verdict).toEqual({ is: "bad", why });
    }).pipe(Effect.provide(services)),
);

it.effect("reports key_removed only for new checks and preserves a valid pre-removal check", () =>
  Effect.gen(function* () {
    const a = yield* key("ash");
    const b = yield* key("brook");
    const roster = yield* Roster.IdentityRoster;
    const check = yield* Check.SignatureCheck;
    yield* clock(10);
    yield* roster.pinFirst(a);
    yield* clock(13);
    yield* roster.append(yield* entry(a, b, 11));
    const sig = yield* signed(b);
    expect((yield* check.check(sig, text)).verdict.is).toBe("valid");
    yield* clock(15);
    yield* roster.append(yield* entry(a, b, 14, "key-remove"));
    expect((yield* check.check(sig, text)).verdict.is).toBe("valid");
    expect((yield* check.check(yield* signed(b, { id: other }), text)).verdict).toEqual({
      is: "bad",
      why: "key_removed",
    });
  }).pipe(Effect.provide(services)),
);

it.effect("only the matching id can claim and retry; the other is reused once claimed", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const a = yield* key("ash");
    const roster = yield* Roster.IdentityRoster;
    const check = yield* Check.SignatureCheck;
    yield* clock(10);
    yield* roster.pinFirst(a);
    const sig = yield* signed(a);
    const send = (id: MessageId) => check.check(sig, text, { expectedMessageId: id });
    const claims = yield* Effect.all([send(sig.statement.id), send(other)], {
      concurrency: "unbounded",
    });
    expect(claims[0].verdict).toEqual({ is: "valid" });
    expect(claims[1].verdict.is).toBe("bad");
    expect((yield* send(other)).verdict).toEqual({ is: "bad", why: "reused" });
    const winner = sig.statement.id;
    expect((yield* send(winner)).verdict.is).toBe("valid");
    expect(yield* sql`SELECT message_id FROM signed_messages`).toEqual([{ message_id: winner }]);
  }).pipe(Effect.provide(services)),
);

it.effect.each(["agent", "swarm"] as const)(
  "%s keys cannot give person standing, and only known authorities are checked",
  (role) =>
    Effect.gen(function* () {
      const a = yield* key("ash");
      const roster = yield* Roster.IdentityRoster;
      const check = yield* Check.SignatureCheck;
      yield* clock(10);
      const snapshot = yield* roster.pinFirst({ ...a, role });
      const sig = yield* signed(a, { signers: ["github:ash", "example:unknown"] });
      const signature = yield* check.check(sig, text);
      expect(signature.verdict.is).toBe("valid");
      expect(messageStanding({ createdBy: "user", signature }, snapshot)).toBe("agent");
      const detail = yield* Effect.promise(() => verifyMessageSignature(sig, text, snapshot));
      expect(detail.checkedSigners).toEqual(["github:ash"]);
      expect(detail.uncheckedSigners).toEqual(["example:unknown"]);
    }).pipe(Effect.provide(services)),
);

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("no provider session"),
} as ProviderAdapter.ProviderAdapter["Service"];
const real = Layer.merge(
  layerBase.pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(Sqlite.layerMemory)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "recheck" },
    Registry.layerFromAdapters([adapter]),
    { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
  ),
);
it.layer(real)("signature updates", (it) => {
  it.effect(
    "rechecks unknown_key in the thread on a peer add, then retracts trust on a late removal",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* OrchestratorV2;
        const check = yield* Check.SignatureCheck;
        const roster = yield* Roster.IdentityRoster;
        const bridge = yield* Check.SignatureAttachBridge;
        const attached = yield* Queue.unbounded<MessageId>();
        yield* bridge.bind((command) =>
          orchestrator
            .dispatch(command)
            .pipe(
              Effect.orDie,
              Effect.andThen(Queue.offer(attached, command.messageId)),
              Effect.asVoid,
            ),
        );
        yield* watchRoster;
        const a = yield* key("ash");
        const b = yield* key("brook");
        const c = yield* key("clay");
        const time = yield* TestClock.make();
        yield* time.setTime(Date.parse(at(15)));
        yield* roster.pinFirst(a);

        yield* roster.append(yield* entry(a, b, 11)).pipe(Effect.provideService(Clock.Clock, time));
        const sig = yield* signed(c);
        const {
          id: messageId,
          to: { threadId },
        } = sig.statement;
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:create"),
          threadId,
          projectId: ProjectId.make("project:test"),
          title: "Recheck",
          modelSelection: { instanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send"),
          threadId,
          messageId,
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const signature = yield* check.check(sig, text, {
          expectedMessageId: messageId,
          expectedTo: sig.statement.to,
        });
        expect(signature.verdict.is).toBe("unknown_key");
        yield* orchestrator.dispatch({
          type: "message.signature.attach",
          commandId: CommandId.make("command:initial"),
          threadId,
          messageId,
          signature,
        });
        const verdict = orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((t) => t.messages.find((m) => m.id === messageId)?.signature?.verdict.is),
          );
        expect(yield* verdict).toBe("unknown_key");
        expect(
          (yield* roster
            .sync([yield* entry(b, c, 13)])
            .pipe(Effect.provideService(Clock.Clock, time))).added,
        ).toBe(1);
        expect(yield* Queue.take(attached)).toBe(messageId);
        expect(yield* verdict).toBe("valid");

        yield* roster
          .sync([yield* entry(a, b, 12, "key-remove")])
          .pipe(Effect.provideService(Clock.Clock, time));
        expect(yield* Queue.take(attached)).toBe(messageId);
        expect(yield* verdict).toBe("unknown_key");
      }),
  );
});
it.effect("a misaddressed unknown signature never claims the real sender's id", () =>
  Effect.gen(function* () {
    const check = yield* Check.SignatureCheck;
    const sig = yield* signed(yield* key("ash"));
    expect((yield* check.check(sig, text, { expectedMessageId: other })).verdict).toEqual({
      is: "bad",
      why: "wrong_address",
    });
    expect((yield* check.check(sig, text)).verdict.is).toBe("unknown_key");
    expect(
      (yield* check.check(sig, text, {
        expectedTo: { ...sig.statement.to, threadId: ThreadId.make("thread:another") },
      })).verdict,
    ).toEqual({ is: "bad", why: "reused" });
  }).pipe(Effect.provide(services)),
);

it.effect(
  "the latest unknown retry replaces altered statement, text and context before recheck",
  () =>
    Effect.gen(function* () {
      const a = yield* key("ash");
      const sig = yield* signed(a);
      const check = yield* Check.SignatureCheck;
      const bridge = yield* Check.SignatureAttachBridge;
      const roster = yield* Roster.IdentityRoster;
      yield* clock(10);
      yield* check.check(
        { ...sig, statement: { ...sig.statement, signers: ["github:changed"] } },
        "altered",
        { contextSha256: "b".repeat(64) },
      );
      yield* check.check(sig, text, { expectedMessageId: sig.statement.id });
      const seen: string[] = [];
      yield* bridge.bind((command) =>
        Effect.sync(() => {
          seen.push(command.signature.verdict.is);
        }),
      );
      yield* roster.pinFirst(a);
      yield* check.recheckUnknown(a.fingerprint);
      expect(seen).toEqual(["valid"]);
    }).pipe(Effect.provide(services)),
);

it.effect("a held submission becomes valid on admission after its signing key is pinned", () =>
  Effect.gen(function* () {
    const a = yield* key("ash");
    const check = yield* Check.SignatureCheck;
    const roster = yield* Roster.IdentityRoster;
    yield* clock(10);
    const sig = yield* signed(a, { kind: "mail-reply" });
    const pending = { pendingAdmission: true };
    expect((yield* check.check(sig, text, pending)).verdict.is).toBe("unknown_key");
    yield* roster.pinFirst(a);
    expect((yield* check.check(sig, text, pending)).verdict.is).toBe("valid");
    const sql = yield* SqlClient.SqlClient;
    expect(
      yield* sql`SELECT verdict_is, json_extract(verdict_json, '$.is') AS verdict FROM signed_messages`,
    ).toEqual([{ verdict_is: "valid", verdict: "valid" }]);
  }).pipe(Effect.provide(services)),
);

it.effect("a missing or failing attachment leaves the row pending for the next recheck", () =>
  Effect.gen(function* () {
    const a = yield* key("ash");
    const check = yield* Check.SignatureCheck;
    const bridge = yield* Check.SignatureAttachBridge;
    const roster = yield* Roster.IdentityRoster;
    yield* clock(10);
    const sig = yield* signed(a);
    yield* check.check(sig, text);
    yield* roster.pinFirst(a);
    const sql = yield* SqlClient.SqlClient;
    const row = sql`SELECT verdict_is FROM signed_messages`;
    yield* check.recheckUnknown(a.fingerprint).pipe(Effect.result);
    expect(yield* row).toEqual([{ verdict_is: "unknown_key" }]);
    yield* bridge.bind(() =>
      Effect.fail(new IdentityError({ code: "storage_error", message: "still sending" })),
    );
    yield* check.recheckUnknown(a.fingerprint).pipe(Effect.result);
    expect(yield* row).toEqual([{ verdict_is: "unknown_key" }]);
    expect((yield* check.check(sig, text)).verdict.is).toBe("valid");
    yield* bridge.bind(() => Effect.void);
    expect(yield* check.recheckUnknown(a.fingerprint)).toBe(1);
    expect(yield* row).toEqual([{ verdict_is: "valid" }]);
  }).pipe(Effect.provide(services)),
);

it.effect("an unreadable row is reported without preventing the next attachment", () =>
  Effect.gen(function* () {
    const a = yield* key("ash");
    const check = yield* Check.SignatureCheck;
    const roster = yield* Roster.IdentityRoster;
    const sql = yield* SqlClient.SqlClient;
    const bridge = yield* Check.SignatureAttachBridge;
    const seen: MessageId[] = [];
    yield* bridge.bind((command) =>
      Effect.sync(() => {
        seen.push(command.messageId);
      }),
    );
    yield* check.check(yield* signed(a), text);
    yield* check.check(yield* signed(a, { id: other }), text);
    yield* sql`UPDATE signed_messages SET statement_json='{' WHERE message_id='message:test'`;
    yield* roster.pinFirst(a);
    expect((yield* Effect.flip(check.recheckUnknown(a.fingerprint))).code).toBe("storage_error");
    expect(seen).toEqual([other]);
    expect(yield* sql`SELECT verdict_is FROM signed_messages WHERE message_id=${other}`).toEqual([
      { verdict_is: "valid" },
    ]);
  }).pipe(Effect.provide(services)),
);

it.effect("rechecks a missing context against the exact original message revision", () =>
  Effect.gen(function* () {
    const a = yield* key("ash");
    const sig = yield* signed(a, { contextSha256: "a".repeat(64) });
    const check = yield* Check.SignatureCheck;
    const roster = yield* Roster.IdentityRoster;
    const bridge = yield* Check.SignatureAttachBridge;
    const seen: Check.MessageSignatureAttachCommand[] = [];
    yield* bridge.bind((command) =>
      Effect.sync(() => {
        seen.push(command);
      }),
    );
    const initial = yield* check.check(sig, text, { contextSha256: undefined });
    expect(initial.verdict.is).toBe("unknown_key");
    yield* roster.pinFirst(a);
    yield* check.recheckUnknown(a.fingerprint);
    expect(seen[0]?.expectedSignature).toEqual({ ...sig, text, verdict: initial.verdict });
    expect(seen[0]?.signature.verdict).toEqual({ is: "bad", why: "context_changed" });
  }).pipe(Effect.provide(services)),
);

it.effect.each(["before", "after"])(
  "a pending copy cannot block the actual owner %s pinning",
  (when) =>
    Effect.gen(function* () {
      const a = yield* key("ash");
      const sig = yield* signed(a);
      const check = yield* Check.SignatureCheck;
      const roster = yield* Roster.IdentityRoster;
      const bridge = yield* Check.SignatureAttachBridge;
      const sql = yield* SqlClient.SqlClient;
      yield* bridge.bind(() => Effect.void);
      yield* clock(14);
      const copy = { ...sig, statement: { ...sig.statement, id: other } };
      expect((yield* check.check(copy, text, { expectedMessageId: other })).verdict.is).toBe(
        "unknown_key",
      );
      if (when === "before") expect((yield* check.check(sig, text)).verdict.is).toBe("unknown_key");
      yield* clock(15);
      yield* roster.pinFirst(a);
      yield* check.recheckUnknown(a.fingerprint);
      expect((yield* check.check(sig, text)).verdict.is).toBe("valid");
      expect(yield* sql`SELECT message_id FROM signed_messages WHERE verdict_is='valid'`).toEqual([
        { message_id: sig.statement.id },
      ]);
      expect(yield* sql`SELECT verdict_is FROM signed_messages WHERE message_id=${other}`).toEqual([
        { verdict_is: "bad" },
      ]);
    }).pipe(Effect.provide(services)),
);

it.effect("a verified retry replaces a failed recheck and survives later removal", () =>
  Effect.gen(function* () {
    const a = yield* key("ash");
    const b = yield* key("brook");
    const sig = yield* signed(b);
    const check = yield* Check.SignatureCheck;
    const roster = yield* Roster.IdentityRoster;
    yield* (yield* Check.SignatureAttachBridge).bind(() => Effect.void);
    yield* clock(10);
    yield* roster.pinFirst(a);
    yield* clock(13);
    yield* check.check(sig, "altered");
    yield* roster.append(yield* entry(a, b, 11));
    yield* check.recheckUnknown(b.fingerprint);
    expect((yield* check.check(sig, text)).verdict.is).toBe("valid");
    yield* clock(15);
    yield* roster.append(yield* entry(a, b, 14, "key-remove"));
    expect((yield* check.check(sig, text)).verdict.is).toBe("valid");
  }).pipe(Effect.provide(services)),
);
