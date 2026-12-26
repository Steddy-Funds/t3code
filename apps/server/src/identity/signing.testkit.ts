import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type SignedStatement,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import { buildSignedBytes } from "@t3tools/shared/signedText";
import {
  generateThrowawayKey,
  signBytesWithOpenPgp,
  signRosterEntry,
} from "@t3tools/shared/signatureVerify.testkit";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

export const at = (hour: number) => `2026-01-05T${String(hour).padStart(2, "0")}:00:00.000Z`;
export const clock = (hour: number) => TestClock.setTime(Date.parse(at(hour)));
export const key = (person: string) =>
  Effect.promise(async () => ({
    ...(await generateThrowawayKey(person, `${person}@example.test`, at(1))),
    person,
    github: [person],
  }));
type Key = Effect.Success<ReturnType<typeof key>>;
export const entry = (
  signer: Key,
  target: Key,
  hour: number,
  kind: SignedRosterEntry["kind"] = "key-add",
  signedHour = hour,
) =>
  Effect.promise(() =>
    signRosterEntry(
      {
        kind,
        person: target.person,
        github: target.github,
        role: "person",
        publicKey: target.publicKey,
        createdAt: at(hour),
        signedBy: signer.fingerprint,
      },
      signer.privateKey,
      at(signedHour),
    ),
  );
export const text = "Please check this change.";
export const signed = (signer: Key, overrides: Partial<SignedStatement> = {}) =>
  Effect.promise(async () => {
    const statement: SignedStatement = {
      version: 1,
      signers: [`github:${signer.person}`],
      to: {
        environmentId: EnvironmentId.make("environment:test"),
        threadId: ThreadId.make("thread:test"),
      },
      id: MessageId.make("message:test"),
      date: at(13),
      kind: "message",
      files: [],
      ...overrides,
    };
    return {
      statement,
      armored: (
        await signBytesWithOpenPgp(
          buildSignedBytes(statement, text),
          signer.privateKey,
          statement.date,
        )
      ).trim(),
    };
  });
