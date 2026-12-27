import { EnvironmentId, MailId, MailMessageId, type MailSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chosenMailbox,
  compareWorkingMails,
  isMailDelayed,
  isMailWaitingForUser,
  isMailWorking,
  machinesToTell,
  machinesWithAnotherMailbox,
  mailboxAwayTarget,
  mailboxReadyAway,
  mailDelayed,
  mailDelayedCount,
  mailQueue,
  mailRowTime,
  mailToOpenNextFrom,
  mailWorking,
  mergeClosedMailPages,
  nextMailboxView,
  replyBringingMailBack,
} from "./mailbox.ts";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");
const elsewhere = EnvironmentId.make("elsewhere");

const machine = (environmentId: EnvironmentId, mailbox: EnvironmentId | null) => ({
  environmentId,
  label: environmentId,
  settings: { environmentId: mailbox, screenerThreadId: null, spendGuidelinesPath: null },
});

describe("which machine holds the mail", () => {
  it.each([
    ["the app's own machine while nobody picked one", null, null, laptop],
    ["the machine another one names, so its mail isn't missed", null, server, server],
    ["the app's own pick over another machine's", server, laptop, server],
    ["a picked machine this app isn't connected to", elsewhere, null, elsewhere],
  ] as const)("is %s", (_, ofLaptop, ofServer, expected) => {
    const machines = [machine(server, ofServer), machine(laptop, ofLaptop)];
    expect(chosenMailbox(machines, laptop)).toBe(expected);
  });

  it("names the machines whose mail goes somewhere else, one that keeps its own included", () => {
    const machines = [machine(laptop, server), machine(server, null), machine(elsewhere, null)];
    expect(
      machinesWithAnotherMailbox(machines, server).map(({ environmentId }) => environmentId),
    ).toEqual([elsewhere]);
  });

  it("stays with the picked machine once the others are gone", () => {
    const before = [machine(laptop, null), machine(server, null)];
    const told = new Set(machinesToTell(before, server).map(({ environmentId }) => environmentId));
    const later = [machine(server, told.has(server) ? server : null), machine(elsewhere, null)];
    expect(chosenMailbox(later, elsewhere)).toBe(server);
  });
});

it("keeps an icon the server sent once for every later snapshot", () => {
  const snapshot = {
    now: "2026-12-25T12:00:00.000Z",
    mails: [],
    counts: { open: 0, incoming: 0 },
    closedRevision: 0,
    stuck: [],
  };
  const icon = { kind: "emoji", emoji: "📮" } as const;
  const first = nextMailboxView({}, { ...snapshot, newIcons: { a: icon } });
  const second = nextMailboxView(first.icons, { ...snapshot, newIcons: {} });
  expect(second.icons).toEqual({ a: icon });
});

const summary = (
  id: string,
  status: MailSummary["status"],
  queuedAt = "2026-12-25T11:00:00.000Z",
): MailSummary => ({
  id: MailId.make(id),
  revision: 1,
  kind: "decision",
  title: id,
  origin: {
    arrivedOver: { via: "this_machine", machine: "server" },
    claimed: { environmentId: server, machine: "server", origin: "internal" },
  },
  sentAt: "2026-12-25T10:00:00.000Z",
  queuedAt,
  status,
  opened: true,
  questionCount: 0,
  fileCount: 0,
});

it("lists delayed mails soonest first, counts only delayed mails, and reads their wake time", () => {
  const later = summary("00000000-0000-4000-8000-000000000011", {
    state: "delayed",
    until: "2026-12-26T09:00:00.000Z",
  });
  const soonestOlder = summary(
    "00000000-0000-4000-8000-000000000012",
    { state: "delayed", until: "2026-12-25T14:00:00.000Z" },
    "2026-12-25T10:30:00.000Z",
  );
  const soonestNewer = summary(
    "00000000-0000-4000-8000-000000000013",
    { state: "delayed", until: "2026-12-25T14:00:00.000Z" },
    "2026-12-25T11:30:00.000Z",
  );
  const open = summary("00000000-0000-4000-8000-000000000014", { state: "open" });
  const incoming = summary("00000000-0000-4000-8000-000000000015", {
    state: "incoming",
    waitsFor: "writer",
  });
  const held = summary("00000000-0000-4000-8000-000000000016", {
    state: "held",
    outcome: "answered",
    undoUntil: "2026-12-25T12:00:10.000Z",
  });
  const closed = summary("00000000-0000-4000-8000-000000000017", {
    state: "closed",
    outcome: "done",
    closedAt: "2026-12-25T12:00:00.000Z",
  });
  const mails = [later, open, soonestOlder, incoming, held, soonestNewer, closed];

  expect(isMailDelayed(later)).toBe(true);
  expect(isMailDelayed(open)).toBe(false);
  expect(mailDelayedCount(mails)).toBe(3);
  expect(mailDelayedCount([open, incoming, held, closed])).toBe(0);
  expect(mailDelayed(mails).map(({ id }) => id)).toEqual([
    soonestNewer.id,
    soonestOlder.id,
    later.id,
  ]);
  expect(mailQueue(mails).map(({ id }) => id)).toEqual([open.id, incoming.id]);
  expect(mailRowTime(later)).toBe("2026-12-26T09:00:00.000Z");
});

it("advances to the next delayed mail from Delayed, never to waiting from Delayed or Answered", () => {
  const openNew = summary(
    "00000000-0000-4000-8000-000000000021",
    { state: "open" },
    "2026-12-25T12:00:00.000Z",
  );
  const openOld = summary(
    "00000000-0000-4000-8000-000000000022",
    { state: "open" },
    "2026-12-25T11:00:00.000Z",
  );
  const delayedFirst = summary(
    "00000000-0000-4000-8000-000000000023",
    { state: "delayed", until: "2026-12-25T14:00:00.000Z" },
    "2026-12-25T11:30:00.000Z",
  );
  const delayedTie = summary(
    "00000000-0000-4000-8000-000000000024",
    { state: "delayed", until: "2026-12-25T14:00:00.000Z" },
    "2026-12-25T10:30:00.000Z",
  );
  const delayedLast = summary(
    "00000000-0000-4000-8000-000000000025",
    { state: "delayed", until: "2026-12-26T09:00:00.000Z" },
    "2026-12-25T11:00:00.000Z",
  );
  const closedMail = summary("00000000-0000-4000-8000-000000000026", {
    state: "closed",
    outcome: "answered",
    closedAt: "2026-12-25T12:00:00.000Z",
  });
  const mails = [delayedLast, openOld, delayedTie, closedMail, openNew, delayedFirst];

  expect(mailToOpenNextFrom(mails, delayedFirst)?.id).toBe(delayedTie.id);
  expect(mailToOpenNextFrom(mails, delayedTie)?.id).toBe(delayedLast.id);
  expect(mailToOpenNextFrom(mails, delayedLast)?.id).toBe(delayedTie.id);
  expect(mailToOpenNextFrom([openNew, delayedFirst], delayedFirst)).toBeNull();
  expect(mailToOpenNextFrom(mails, closedMail)).toBeNull();
  expect(mailToOpenNextFrom(mails, openNew)?.id).toBe(openOld.id);
});

it("lists a closed mail by its pending reply without moving an open mail or changing a user's delay", () => {
  const waitingReply = {
    id: MailMessageId.make("00000000-0000-4000-8000-000000000090"),
    deliverAt: "2026-12-25T14:00:00.000Z",
  };
  const withReply = (id: number, status: MailSummary["status"]) => ({
    ...summary(`00000000-0000-4000-8000-00000000000${id}`, status),
    waitingReply,
  });
  const open = withReply(1, { state: "open" });
  const held = withReply(2, {
    state: "held",
    outcome: "done",
    undoUntil: "2026-12-25T12:00:10.000Z",
  });
  const closed = withReply(3, {
    state: "closed",
    outcome: "answered",
    closedAt: "2026-12-25T11:00:00.000Z",
  });
  const until = "2026-12-26T11:00:00.000Z";
  const delayed = withReply(4, { state: "delayed", until });
  const view = nextMailboxView(
    {},
    {
      now: "2026-12-25T12:00:00.000Z",
      mails: [delayed, open, held],
      closedWithWaitingReply: [closed],
      counts: { open: 1, incoming: 0 },
      closedRevision: 1,
      newIcons: {},
      stuck: [],
    },
  );
  expect(mailQueue(view.mails)).toEqual([open]);
  expect(mailRowTime(open)).toBe(open.queuedAt);
  expect(mailDelayedCount(view.mails)).toBe(3);
  expect(mailDelayed(view.mails)).toEqual([held, closed, delayed]);
  expect(mailRowTime(closed)).toBe(waitingReply.deliverAt);
  expect(replyBringingMailBack(closed)).toBe(waitingReply);
  expect(mailRowTime(delayed)).toBe(until);
  expect(replyBringingMailBack(delayed)).toBeUndefined();
});

it("merges closed mail pages in order without repeating overlap, and reads closed time", () => {
  const closedA = summary("00000000-0000-4000-8000-00000000000a", {
    state: "closed",
    outcome: "answered",
    closedAt: "2026-12-25T12:00:00.000Z",
  });
  const closedB = summary("00000000-0000-4000-8000-00000000000b", {
    state: "closed",
    outcome: "done",
    closedAt: "2026-12-25T11:30:00.000Z",
  });
  const openC = summary("00000000-0000-4000-8000-00000000000c", { state: "open" });
  const iconA = { kind: "emoji", emoji: "📮" } as const;
  const iconB = { kind: "emoji", emoji: "📦" } as const;

  expect(mailRowTime(closedA)).toBe("2026-12-25T12:00:00.000Z");
  expect(mailRowTime(openC)).toBe("2026-12-25T11:00:00.000Z");
  expect(
    mergeClosedMailPages([
      { mails: [closedA, closedB], icons: { a: iconA }, nextCursor: "cursor-1" },
      { mails: [closedB], icons: { b: iconB }, nextCursor: null },
    ]),
  ).toEqual({
    mails: [closedA, closedB],
    icons: { a: iconA, b: iconB },
    nextCursor: null,
  });
});

it("classifies ready mailbox connection phases and targets away states", () => {
  expect(mailboxReadyAway("connected")).toEqual({ away: null });
  expect(mailboxReadyAway("connecting")).toEqual({ away: "reconnecting" });
  expect(mailboxReadyAway("reconnecting")).toEqual({ away: "reconnecting" });
  expect(mailboxReadyAway("offline")).toEqual({ away: "offline" });
  expect(mailboxReadyAway("error")).toBeNull();
  expect(mailboxReadyAway("unsupported")).toBeNull();

  expect(mailboxAwayTarget({ state: "loading" })).toBeNull();
  expect(mailboxAwayTarget({ state: "ready", environmentId: server, away: null })).toBeNull();
  expect(mailboxAwayTarget({ state: "ready", environmentId: server, away: "offline" })).toEqual({
    environmentId: server,
    away: "offline",
  });
  expect(
    mailboxAwayTarget({ state: "ready", environmentId: server, away: "reconnecting" }),
  ).toEqual({
    environmentId: server,
    away: "reconnecting",
  });
});

it("keeps waiting-on-agent mails out of the top queue", () => {
  const waitingForUser = summary(
    "00000000-0000-4000-8000-000000000031",
    { state: "open" },
    "2026-12-25T11:30:00.000Z",
  );
  const incoming = summary(
    "00000000-0000-4000-8000-000000000032",
    { state: "incoming", waitsFor: "writer" },
    "2026-12-25T11:20:00.000Z",
  );
  const workingNewer = summary(
    "00000000-0000-4000-8000-000000000033",
    { state: "open", waitingOnAgent: "2026-12-25T12:05:00.000Z" },
    "2026-12-25T11:00:00.000Z",
  );
  const workingOlder = summary(
    "00000000-0000-4000-8000-000000000034",
    { state: "open", waitingOnAgent: "2026-12-25T11:55:00.000Z" },
    "2026-12-25T11:40:00.000Z",
  );
  const delayed = summary("00000000-0000-4000-8000-000000000035", {
    state: "delayed",
    until: "2026-12-26T09:00:00.000Z",
  });
  const workingTieOlder = summary(
    "00000000-0000-4000-8000-000000000036",
    { state: "open", waitingOnAgent: "2026-12-25T11:55:00.000Z" },
    "2026-12-25T11:10:00.000Z",
  );
  const mails = [workingTieOlder, workingOlder, delayed, incoming, workingNewer, waitingForUser];

  expect(isMailWaitingForUser(waitingForUser)).toBe(true);
  expect(isMailWaitingForUser(incoming)).toBe(true);
  expect(isMailWaitingForUser(workingNewer)).toBe(false);
  expect(isMailWorking(workingNewer)).toBe(true);
  expect(isMailWorking(waitingForUser)).toBe(false);
  expect(isMailWorking(delayed)).toBe(false);
  expect(mailQueue(mails).map(({ id }) => id)).toEqual([waitingForUser.id, incoming.id]);
  expect(mailWorking(mails).map(({ id }) => id)).toEqual([
    workingNewer.id,
    workingOlder.id,
    workingTieOlder.id,
  ]);
  const closedOlder = summary(
    workingOlder.id,
    {
      state: "closed",
      outcome: "answered",
      closedAt: "2026-12-25T12:20:00.000Z",
      closedBy: "agent",
    },
    "2026-12-25T11:40:00.000Z",
  );
  const keptOrder = [closedOlder, workingNewer, workingTieOlder].sort((left, right) =>
    compareWorkingMails(left, right, (mail) =>
      mail.id === closedOlder.id ? "2026-12-25T11:55:00.000Z" : mailRowTime(mail),
    ),
  );
  expect(keptOrder.map(({ id }) => id)).toEqual([
    workingNewer.id,
    closedOlder.id,
    workingTieOlder.id,
  ]);
});
