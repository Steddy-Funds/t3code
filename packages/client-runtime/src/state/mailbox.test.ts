import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chosenMailbox,
  machinesToTell,
  machinesWithAnotherMailbox,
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
