import type { EnvironmentId, MailSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { newWaitingMails } from "./mailNotificationDiff";

const envA = "env-a" as EnvironmentId;
const envB = "env-b" as EnvironmentId;

const summary = (id: string, state: MailSummary["status"]["state"]): MailSummary =>
  ({
    id,
    title: `Mail ${id}`,
    status:
      state === "incoming"
        ? { state: "incoming", waitsFor: "writer" }
        : state === "delayed"
          ? { state: "delayed", until: "2026-12-26T00:00:00.000Z" }
          : { state },
  }) as unknown as MailSummary;

describe("newWaitingMails", () => {
  it("ignores the initial snapshot and notifies only on new turns to the user", () => {
    const first = newWaitingMails(null, {
      environmentId: envA,
      mails: [summary("m1", "open"), summary("m2", "incoming"), summary("m3", "held")],
    });
    expect(first.arrived).toEqual([]);

    const second = newWaitingMails(first.snapshot, {
      environmentId: envA,
      mails: [
        summary("m1", "open"),
        summary("m2", "open"),
        summary("m3", "open"),
        summary("m4", "open"),
        summary("m5", "incoming"),
      ],
    });
    expect(second.arrived.map(({ id }) => id)).toEqual(["m2", "m3", "m4"]);

    const third = newWaitingMails(second.snapshot, {
      environmentId: envA,
      mails: [summary("m1", "open"), summary("m2", "open"), summary("m5", "delayed")],
    });
    expect(third.arrived).toEqual([]);
  });

  it("resets without notifying when switching mailbox environments", () => {
    const first = newWaitingMails(null, {
      environmentId: envA,
      mails: [summary("m1", "open")],
    });
    const switched = newWaitingMails(first.snapshot, {
      environmentId: envB,
      mails: [summary("m2", "open")],
    });
    expect(switched.arrived).toEqual([]);
  });
});
