import { EnvironmentId, MailId, type MailStatus, type MailSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { newWaitingMails } from "./mailNotifications.ts";

const environmentId = EnvironmentId.make("desk");
const original = "2026-12-25T10:00:00.000Z";
const until = "2026-12-25T12:00:00.000Z";
const open = { state: "open" } as const;
const delayed = { state: "delayed", until } as const;

const mail = (id: number, status: MailStatus, queuedAt = original): MailSummary => ({
  id: MailId.make(`00000000-0000-4000-8000-00000000000${id}`),
  revision: 1,
  kind: "decision",
  title: `Mail ${id}`,
  origin: {
    arrivedOver: { via: "this_machine", machine: "desk" },
    claimed: { environmentId, machine: "desk", origin: "internal" },
  },
  sentAt: original,
  queuedAt,
  status,
  opened: false,
  questionCount: 0,
  fileCount: 0,
});

describe("newWaitingMails", () => {
  it("announces the agent's reply but neither a chat nor an Undo", () => {
    const waiting = { ...open, waitingOnAgent: original };
    const before = newWaitingMails(null, { environmentId, mails: [mail(1, open), mail(2, open)] });
    const sent = newWaitingMails(before.snapshot, {
      environmentId,
      mails: [mail(1, waiting), mail(2, waiting)],
    });
    expect(sent.arrived).toEqual([]);
    const after = newWaitingMails(sent.snapshot, {
      environmentId,
      mails: [mail(1, open, until), mail(2, open)],
    });
    expect(after.arrived).toEqual([mail(1, open, until)]);
  });

  it("skips the initial snapshot, then reports only new turns to the user", () => {
    const incoming = { state: "incoming", waitsFor: "writer" } as const;
    const held = { state: "held", outcome: "answered", undoUntil: until } as const;
    const first = newWaitingMails(null, {
      environmentId,
      mails: [mail(1, open), mail(2, incoming), mail(3, held)],
    });
    expect(first.arrived).toEqual([]);
    const second = newWaitingMails(first.snapshot, {
      environmentId,
      mails: [mail(1, open), mail(2, open), mail(3, open, until), mail(4, open), mail(5, incoming)],
    });
    expect(second.arrived).toEqual([mail(2, open), mail(3, open, until), mail(4, open)]);
    const third = newWaitingMails(second.snapshot, {
      environmentId,
      mails: [mail(1, open), mail(2, open), mail(5, delayed)],
    });
    expect(third.arrived).toEqual([]);
  });

  it.each(["answered", "done"] as const)(
    "stays quiet on Undo of %s but notifies when the agent gives the turn back",
    (outcome) => {
      const held = { state: "held", outcome, undoUntil: until } as const;
      const first = newWaitingMails(null, { environmentId, mails: [mail(1, held), mail(2, held)] });
      const returned = mail(2, open, "2026-12-25T10:01:00.000Z");
      const next = { environmentId, mails: [mail(1, open), returned] };
      const second = newWaitingMails(first.snapshot, next);
      expect(second.arrived).toEqual([returned]);
      expect(newWaitingMails(second.snapshot, next).arrived).toEqual([]);
    },
  );

  it("notifies once at the scheduled return, never on Undo or Bring back now", () => {
    const first = newWaitingMails(null, {
      environmentId,
      mails: [mail(1, delayed), mail(2, delayed), mail(3, delayed)],
    });
    const next = {
      environmentId,
      mails: [mail(1, open, until), mail(2, open), mail(3, open, "2026-12-25T10:01:00.000Z")],
    };
    const second = newWaitingMails(first.snapshot, next);
    expect(second.arrived).toEqual([mail(1, open, until)]);
    expect(newWaitingMails(second.snapshot, next).arrived).toEqual([]);
  });

  it("announces a due reply once on open or closed mail and stays quiet on early return", () => {
    const closed = { state: "closed", outcome: "done", closedAt: original } as const;
    const first = newWaitingMails(null, {
      environmentId,
      mails: [mail(1, open), mail(2, closed), mail(3, closed), mail(4, open)],
    });
    const next = {
      environmentId,
      mails: [
        mail(1, open, until),
        mail(2, open, until),
        { ...mail(3, open, until), broughtBack: true as const },
        mail(4, open),
      ],
    };
    const second = newWaitingMails(first.snapshot, next);
    expect(second.arrived).toEqual([mail(1, open, until), mail(2, open, until)]);
    expect(newWaitingMails(second.snapshot, next).arrived).toEqual([]);
  });

  it("keeps a delayed conversation quiet and uses its latest return time", () => {
    const first = newWaitingMails(null, { environmentId, mails: [mail(1, delayed)] });
    const later = "2026-12-26T09:00:00.000Z";
    const second = newWaitingMails(first.snapshot, {
      environmentId,
      mails: [{ ...mail(1, { state: "delayed", until: later }), revision: 2 }],
    });
    expect(second.arrived).toEqual([]);
    const returned = mail(1, open, later);
    expect(newWaitingMails(second.snapshot, { environmentId, mails: [returned] }).arrived).toEqual([
      returned,
    ]);
  });

  it("resets without notifying when switching mailbox environments", () => {
    const first = newWaitingMails(null, { environmentId, mails: [mail(1, open)] });
    const switched = newWaitingMails(first.snapshot, {
      environmentId: EnvironmentId.make("laptop"),
      mails: [mail(2, open)],
    });
    expect(switched.arrived).toEqual([]);
  });
});
