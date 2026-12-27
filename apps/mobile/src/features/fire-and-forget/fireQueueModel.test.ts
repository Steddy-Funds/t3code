import { EnvironmentId, FireError, FireInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { mSource } from "gt-react-native";
import { expect, it } from "vite-plus/test";

import {
  fireQueueFailure,
  fireSubmission,
  parseFireQueueItem,
  resolveFireTarget,
  type FireQueueTarget,
} from "./fireQueueModel";

const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");
const legacy = EnvironmentId.make("legacy");
const fire = { environmentId: first, method: "fire.send" } as const;
const other = { environmentId: second, method: "fire.send" } as const;
const scratch = { environmentId: legacy, method: "scratch" } as const;
const recent = () => [second, legacy, first];
const connected = (
  targets: readonly FireQueueTarget[],
  preferred: EnvironmentId | null = null,
) => ({ targets, preferred, ready: true });
const siri = {
  id: "one",
  commandId: "fire:one",
  messageId: "message",
  threadId: "thread",
  firedAt: "2026-01-01T00:00:00Z",
  source: "siri",
  status: "pending",
  text: "A message",
};
const restart = (value: unknown) => parseFireQueueItem(JSON.parse(JSON.stringify(value)))!;
const decodeFireInput = Schema.decodeUnknownSync(FireInput);

it("routes new notes to the chosen connected server, a capable server, then the most recent scratch server", () => {
  const targets = [scratch, fire, other];
  expect(resolveFireTarget(connected(targets, second), undefined, recent)).toEqual(other);
  expect(resolveFireTarget(connected(targets, legacy), undefined, recent)).toEqual(scratch);
  expect(resolveFireTarget(connected(targets), undefined, recent)).toEqual(fire);
  const fallback: FireQueueTarget = { environmentId: second, method: "scratch" };
  expect(resolveFireTarget(connected([scratch, fallback]), undefined, recent)).toEqual(fallback);
  expect(resolveFireTarget(connected([]))).toBe("offline");
});

it("waits for a preferred machine to load and falls back only for new notes when it cannot accept a note", () => {
  const loading = { environmentId: first, method: "loading" } as const;
  const unavailable = { environmentId: first, method: "unavailable" } as const;
  const chosen = { ready: true, preferred: first, targets: [unavailable, scratch, other] };
  expect(resolveFireTarget({ ...chosen, ready: false })).toBe("loading");
  expect(resolveFireTarget({ ...chosen, targets: [loading, other] })).toBe("loading");
  expect(resolveFireTarget({ ...chosen, targets: [unavailable] })).toBe("unavailable");
  expect(resolveFireTarget(chosen)).toEqual(other);
  expect(resolveFireTarget(chosen, fire)).toBe("unavailable");
  expect(resolveFireTarget(connected([other], first))).toEqual(other);
  expect(resolveFireTarget(connected([other], first), fire)).toBe("offline");
});

it("holds an automatic scratch fallback until other connected machines finish loading", () => {
  const loading = { environmentId: first, method: "loading" } as const;
  const automatic = { ready: true, preferred: null, targets: [scratch, loading] };
  expect(resolveFireTarget(automatic)).toBe("loading");
  expect(resolveFireTarget({ ...automatic, preferred: legacy })).toEqual(scratch);
  expect(resolveFireTarget(automatic, scratch)).toEqual(scratch);
  expect(resolveFireTarget({ ...automatic, targets: [scratch, loading, other] })).toEqual(other);
  expect(resolveFireTarget(connected([scratch, fire]))).toEqual(fire);
  expect(
    resolveFireTarget({
      ...automatic,
      targets: [scratch, { environmentId: first, method: "unavailable" }],
    }),
  ).toEqual(scratch);
  expect(resolveFireTarget(connected([scratch]))).toEqual(scratch);
});

it("recovers a legacy Siri entry and replays a lost reply only on its original server and protocol", () => {
  const item = restart(siri);
  const firstTry = fireSubmission(item, fire, siri.text);
  const pending = restart(firstTry.sending);
  expect(pending.status).toBe("pending");
  expect(resolveFireTarget(connected([other, scratch], second), pending.target)).toBe("offline");
  expect(resolveFireTarget(connected([{ ...fire, method: "scratch" }]), pending.target)).toBe(
    "unavailable",
  );
  const retry = resolveFireTarget(connected([other, fire], second), pending.target);
  expect(retry).toEqual(fire);
  if (typeof retry === "string") throw new Error(retry);
  expect(fireSubmission(pending, retry, pending.text!).input).toEqual(
    decodeFireInput({
      commandId: siri.commandId,
      threadId: siri.threadId,
      messageId: siri.messageId,
      firedAt: siri.firedAt,
      clientSurface: "mobile",
      text: siri.text,
      attachments: [],
    }),
  );
  expect(parseFireQueueItem({ ...siri, target: { method: "fire.send" } })).toBeNull();
});

it("keeps a recorded note and transcript when offline, but a refusal waits for Retry even after a disconnect", () => {
  const note = restart({
    ...siri,
    source: "voice-note",
    text: undefined,
    audioFileName: "one.m4a",
  });
  const { sending } = fireSubmission(
    { ...note, transcriptionModel: "configured" },
    fire,
    "Voice message",
  );
  expect(
    fireQueueFailure(sending, { _tag: "EnvironmentRpcUnavailableError" }, true, mSource).status,
  ).toBe("pending");
  const detail = "This server accepts only signed messages.";
  const error = new FireError({ detail, reason: "refused", signedOnly: { reason: "unsigned" } });
  expect(restart(fireQueueFailure(sending, error, false, mSource))).toMatchObject({
    status: "failed",
    error: detail,
    target: fire,
    text: "Voice message",
    audioFileName: "one.m4a",
    transcriptionModel: "configured",
  });
});

it("keeps a signing refusal visible even when the phone disconnects", () => {
  const error = { _tag: "MessageSigningFailedError", message: "Unlock the key" };
  const failed = fireQueueFailure(restart(siri), error, false, mSource);
  expect(failed.status).toBe("failed");
  expect(failed.text).toBe(siri.text);
});
