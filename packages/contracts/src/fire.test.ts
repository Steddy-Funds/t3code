import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OrchestrationMessageContext } from "./composerContext.ts";
import {
  FireDeliverInput,
  FireDelivery,
  FireInput,
  FireReceiveInput,
  ThreadFired,
} from "./fire.ts";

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
const decodeDelivery = Schema.decodeUnknownSync(Schema.toCodecJson(FireDelivery));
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
        deliveries: [{ ...delivery, screenshot: "left_out", show: "later", screenshots: [] }],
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
    expect(decodeDelivery({ ...delivery, state: "recalled" }).state).toBeNull();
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

  it("accepts only view and image records on a delivery", () => {
    const view = { version: 1, kind: "view", contextId: "view", label: "View", payload: {} };
    expect(accepts({ ...input, unsigned, records: [view] })).toBe(true);
    expect(accepts({ ...input, unsigned, records: [quote] })).toBe(false);
  });

  it("refuses a quote marked with another delivery's id", () => {
    expect(accepts({ ...input, unsigned, deliveryId: "delivery-2" })).toBe(false);
  });
});

describe("FireDeliverInput", () => {
  it("takes candidates for new and existing destinations but not when following an earlier fire", () => {
    const accepts = (value: unknown) => Option.isSome(decodeDeliverInput(value));
    const candidates = [{ threadId: "thread-2" }];
    expect(accepts({ to: { title: "Fix login flow" }, candidates })).toBe(true);
    expect(accepts({ to: { threadId: "thread-1" } })).toBe(true);
    expect(accepts({ to: { threadId: "thread-1" }, candidates })).toBe(true);
    const to = { sameAsFiredThreadId: "fire-1" };
    expect(accepts({ to })).toBe(true);
    expect(accepts({ to, candidates })).toBe(false);
  });

  it("distinguishes no screenshots from an omitted choice and uses one-based indices", () => {
    const to = { threadId: "thread-1" };
    for (const choice of [{}, { screenshots: [] }, { screenshots: [1, 3], show: "main" }]) {
      const input = { to, ...choice };
      expect(Option.getOrThrow(decodeDeliverInput(input))).toStrictEqual(input);
    }
    expect(Option.isNone(decodeDeliverInput({ to, screenshots: [0] }))).toBe(true);
  });
});

it("keeps mobile intake compatible and carries desktop context and screenshot choices", () => {
  const decode = Schema.decodeUnknownSync(Schema.toCodecJson(FireInput));
  const mobile = {
    commandId: "cmd",
    threadId: "t",
    messageId: "m",
    text: "go",
    attachments: [],
    firedAt: at,
  };
  expect(decode(mobile)).toStrictEqual(mobile);
  const view = {
    version: 1,
    contextId: "ctx_view",
    kind: "view",
    label: "View",
    payload: { future: true },
  };
  const desktop = { ...mobile, clientSurface: "desktop", context: { version: 1, records: [view] } };
  expect(decode(desktop)).toStrictEqual(desktop);
  const sent = { ...delivery, screenshots: { passed: [2], of: 2 }, show: "beside" };
  expect(decodeDelivery(sent)).toEqual(sent);
  const mark = {
    ...fired,
    screenshots: { passed: 1, of: 2 },
    leftOut: [{ name: "shot.png", sha256: "a".repeat(64) }],
  };
  const context = { version: 1, records: [{ ...quote, fired: mark }] };
  expect(decodeContext(context)).toEqual(context);
});
