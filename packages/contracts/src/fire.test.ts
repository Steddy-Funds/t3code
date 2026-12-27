import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OrchestrationMessageContext } from "./composerContext.ts";
import { FireDeliverInput, FireDelivery, FireReceiveInput, ThreadFired } from "./fire.ts";

const place = { environmentId: "environment-1", threadId: "thread-1", title: "Fix login flow" };
const at = "2026-01-01T00:00:00.000Z";
const delivery = {
  id: "delivery-1",
  to: { ...place, messageId: "message-2" },
  started: false,
  at,
  state: "sent",
};
const fired = { by: place, deliveryId: "delivery-1", note: "Sounds like the login work." };
const quote = {
  version: 1,
  contextId: "ctx_1",
  kind: "quote",
  label: "Fired message",
  request: { messageId: "message-1" },
};

const decodeFired = Schema.decodeUnknownSync(Schema.toCodecJson(ThreadFired));
const decodeContext = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationMessageContext));
const decodeReceiveInput = Schema.decodeUnknownOption(FireReceiveInput);
const decodeDeliverInput = Schema.decodeUnknownOption(FireDeliverInput);

describe("fire and forget records from a newer version", () => {
  it("decode without the fields this version doesn't know", () => {
    const thread = { messageId: "message-1", firedAt: at, deliveries: [delivery] };
    expect(
      decodeFired({
        ...thread,
        later: true,
        deliveries: [{ ...delivery, screenshot: "left_out", show: "beside" }],
      }),
    ).toEqual(thread);
    expect(
      decodeContext({
        version: 1,
        records: [{ ...quote, fired: { ...fired, leftOut: [{ name: "shot.png" }] } }],
      }).records,
    ).toEqual([{ ...quote, fired }]);
  });

  it("read a delivery state this version doesn't know as null", () => {
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(FireDelivery));
    expect(decode({ ...delivery, state: "recalled" }).state).toBeNull();
  });

  it("keep the quote when its fired mark can't be read", () => {
    expect(
      decodeContext({ version: 1, records: [{ ...quote, fired: { by: "somewhere" } }] }).records,
    ).toEqual([quote]);
  });
});

describe("FireReceiveInput", () => {
  const input = {
    to: { threadId: "thread-1" },
    chips: [],
    fired,
    pictures: [],
    deliveryId: "delivery-1",
  };
  const unsigned = {
    source: { environmentId: "environment-1", threadId: "thread-9", messageId: "message-1" },
    text: "Ship it",
    author: { createdBy: "user" },
    sentAt: at,
  };

  const accepts = (value: unknown) => Option.isSome(decodeReceiveInput(value));

  it("takes the signed block or the unsigned message, never both or neither", () => {
    expect(accepts({ ...input, carried: "signed block", focus: "Ship it" })).toBe(true);
    expect(accepts({ ...input, unsigned })).toBe(true);
    expect(accepts(input)).toBe(false);
    expect(accepts({ ...input, carried: "signed block", unsigned })).toBe(false);
  });

  it("refuses a quote marked with another delivery's id", () => {
    expect(accepts({ ...input, unsigned, deliveryId: "delivery-2" })).toBe(false);
  });
});

describe("FireDeliverInput", () => {
  it("takes candidates only with a new thread", () => {
    const accepts = (value: unknown) => Option.isSome(decodeDeliverInput(value));
    const candidates = [{ threadId: "thread-2" }];
    expect(accepts({ to: { title: "Fix login flow" }, candidates })).toBe(true);
    expect(accepts({ to: { threadId: "thread-1" } })).toBe(true);
    expect(accepts({ to: { threadId: "thread-1" }, candidates })).toBe(false);
  });
});
