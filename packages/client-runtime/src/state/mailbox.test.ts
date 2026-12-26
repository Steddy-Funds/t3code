import { EnvironmentId, MailId, type MailSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chosenMailbox,
  machinesToTell,
  machinesWithAnotherMailbox,
  mailboxAwayTarget,
  mailboxReadyAway,
  mailRowTime,
  mergeClosedMailPages,
  nextMailboxView,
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

const summary = (id: string, status: MailSummary["status"]): MailSummary => ({
  id: MailId.make(id),
  revision: 1,
  kind: "decision",
  title: id,
  origin: {
    arrivedOver: { via: "this_machine", machine: "server" },
    claimed: { environmentId: server, machine: "server", origin: "internal" },
  },
  sentAt: "2026-12-25T10:00:00.000Z",
  queuedAt: "2026-12-25T11:00:00.000Z",
  status,
  opened: true,
  questionCount: 0,
  fileCount: 0,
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
