import { EnvironmentId, MailId, type MailSummary, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chosenMailbox,
  isEscalatedMail,
  machinesToTell,
  machinesWithAnotherMailbox,
  mailQueue,
  mailRootThread,
  mailRowTime,
  mailThreads,
  mergeClosedMailPages,
  nextMailboxView,
  rootThreadsWithPendingMail,
  threadMailQueue,
  threadWaitingMailCount,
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

describe("root-thread mailbox selectors", () => {
  const rootA = {
    environmentId: server,
    threadId: ThreadId.make("thread-root-a"),
    title: "Checkout refactor",
  };
  const rootB = {
    environmentId: server,
    threadId: ThreadId.make("thread-root-b"),
    title: "Billing migration",
  };
  const childA = {
    environmentId: server,
    threadId: ThreadId.make("thread-child-a"),
    title: "Parser subagent",
  };

  it("keeps global queue separate from thread-scoped queues and counts", () => {
    const globalOpen: MailSummary = {
      ...summary("00000000-0000-4000-8000-000000000010", { state: "open" }),
      scope: "global",
      queuedAt: "2026-12-25T11:00:00.000Z",
    };
    const escalatedOpen: MailSummary = {
      ...summary("00000000-0000-4000-8000-000000000011", { state: "open" }),
      scope: "global",
      rootThread: rootA,
      escalation: { at: "2026-12-25T11:30:00.000Z", by: "agent", reason: "Needs sign-off" },
      queuedAt: "2026-12-25T11:30:00.000Z",
    };
    const threadOpenA: MailSummary = {
      ...summary("00000000-0000-4000-8000-000000000012", { state: "open" }),
      scope: "thread",
      rootThread: rootA,
      queuedAt: "2026-12-25T11:10:00.000Z",
    };
    const threadIncomingA: MailSummary = {
      ...summary("00000000-0000-4000-8000-000000000013", {
        state: "incoming",
        waitsFor: "screener",
      }),
      scope: "thread",
      rootThread: { environmentId: rootA.environmentId, threadId: rootA.threadId },
      queuedAt: "2026-12-25T11:20:00.000Z",
    };
    const threadOpenB: MailSummary = {
      ...summary("00000000-0000-4000-8000-000000000014", { state: "open" }),
      scope: "thread",
      rootThread: rootB,
      queuedAt: "2026-12-25T11:40:00.000Z",
    };

    expect(mailQueue([globalOpen, escalatedOpen, threadOpenA]).map(({ id }) => id)).toEqual([
      escalatedOpen.id,
      globalOpen.id,
    ]);

    expect(
      threadMailQueue([threadOpenA, threadIncomingA, threadOpenB, escalatedOpen], rootA).map(
        ({ id }) => id,
      ),
    ).toEqual([threadIncomingA.id, threadOpenA.id]);

    expect(threadWaitingMailCount([threadOpenA, threadIncomingA, threadOpenB], rootA)).toBe(1);
    expect(isEscalatedMail(escalatedOpen)).toBe(true);
    expect(isEscalatedMail(globalOpen)).toBe(false);
    expect(isEscalatedMail(threadOpenA)).toBe(false);

    expect(rootThreadsWithPendingMail([threadIncomingA, threadOpenA, threadOpenB])).toEqual([
      {
        rootThread: rootB,
        openCount: 1,
        incomingCount: 0,
        latestAt: "2026-12-25T11:40:00.000Z",
        latestMailId: threadOpenB.id,
      },
      {
        rootThread: rootA,
        openCount: 1,
        incomingCount: 1,
        latestAt: "2026-12-25T11:20:00.000Z",
        latestMailId: threadIncomingA.id,
      },
    ]);
  });

  it("includes rootThread in mailThreads and derives fallback rootThread from sender", () => {
    const childOrigin = {
      arrivedOver: { via: "this_machine" as const, machine: "server" },
      claimed: {
        environmentId: server,
        machine: "server",
        origin: "internal" as const,
        thread: { threadId: childA.threadId, title: childA.title },
      },
    };
    expect(
      mailThreads({
        origin: childOrigin,
        about: [],
        rootThread: rootA,
      }),
    ).toEqual([childA, rootA]);
    expect(mailRootThread({ origin: childOrigin })).toEqual(childA);
    expect(mailRootThread({ origin: childOrigin, rootThread: rootA })).toEqual(rootA);
  });
});
