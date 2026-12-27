import {
  EnvironmentId,
  type FireDelivery,
  FireDeliveryId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { mSource } from "gt-react-native";
import { expect, it } from "vite-plus/test";

import { fireDestinations, fireMoveRequest, fireRoutingStatus } from "./firePresentation";

const origin = { environmentId: EnvironmentId.make("source"), threadId: ThreadId.make("note") };
const to = {
  environmentId: EnvironmentId.make("destination"),
  threadId: ThreadId.make("new"),
  messageId: MessageId.make("copy"),
  title: "New topic",
};
const candidate = {
  environmentId: EnvironmentId.make("other"),
  threadId: ThreadId.make("existing"),
  title: "Existing topic",
};
const sent: FireDelivery = {
  id: FireDeliveryId.make("first"),
  state: "sent",
  started: true,
  to,
  at: "2026-01-02T03:45:00Z",
  candidates: [candidate],
};

it("opens the recorded destination but sends a move with only the selected ids to the original server", () => {
  expect(fireDestinations([sent], mSource)).toMatchObject([
    { label: "Started New topic", open: to, movable: sent },
  ]);
  expect(fireMoveRequest(origin, sent, candidate)).toEqual({
    environmentId: origin.environmentId,
    input: {
      firedThreadId: origin.threadId,
      deliveryId: sent.id,
      to: { environmentId: candidate.environmentId, threadId: candidate.threadId },
    },
  });
});

it("rebuilds a moved result from the shell and keeps the first thread openable only if it still runs", () => {
  const second: FireDelivery = {
    ...sent,
    id: FireDeliveryId.make("second"),
    started: false,
    to: { ...candidate, messageId: MessageId.make("moved") },
    candidates: [],
  };
  const moved: FireDelivery = { ...sent, state: "moved", movedTo: second.id };
  const arrived = { label: "Moved to Existing topic", open: second.to, movable: null };
  expect(fireDestinations([moved, second], mSource)).toMatchObject([arrived]);
  expect(fireDestinations([{ ...moved, leftRunning: true }, second], mSource)).toMatchObject([
    { label: "New topic is still running", open: to, movable: null },
    arrived,
  ]);
  expect(fireDestinations([second], mSource)[0]?.label).toBe("Added to Existing topic");
});

it("never claims arrival for a pending, failed, held, or future state", () => {
  const route = { status: "running", pendingRuntimeRequest: null } as const;
  expect(fireRoutingStatus(route, mSource)).toBe("Finding a thread…");
  expect(fireRoutingStatus({ ...route, status: "completed" }, mSource)).toBe("Not delivered");
  expect(fireDestinations([{ ...sent, state: "failed" }], mSource)).toMatchObject([
    { label: "Not delivered to New topic", open: null, movable: null },
  ]);
  expect(fireDestinations([{ ...sent, state: "held" }], mSource)[0]?.label).toBe(
    "Waiting for New topic",
  );
  expect(fireDestinations([{ ...sent, state: null }], mSource)[0]?.label).toBe(
    "Delivery status unknown for New topic",
  );
});
