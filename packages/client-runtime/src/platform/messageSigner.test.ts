import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type SignedStatement,
  type Signer,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as MessageSigner from "./messageSigner.ts";

describe("MessageSigner (A3)", () => {
  it.effect("provides unavailableLayer returning client unavailable", () =>
    Effect.gen(function* () {
      const statement: SignedStatement = {
        version: 1,
        signers: ["github:octocat" as Signer],
        to: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("thread-1") },
        id: MessageId.make("msg-1"),
        date: "2026-12-25T19:32:15.747Z",
        kind: "message",
        files: [],
      };
      const signer = yield* MessageSigner.MessageSigner;
      const result = yield* signer.sign(statement, "hello");
      expect(result).toEqual({ is: "unavailable", why: "client" });
    }).pipe(Effect.provide(MessageSigner.unavailableLayer)),
  );
});
