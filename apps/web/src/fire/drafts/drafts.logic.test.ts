import {
  CommandId,
  EnvironmentId,
  MailId,
  MessageId,
  type SnapShotSource,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import type { FireEntry, FireEntryPicture, FireRecord } from "../outbox/database";
import {
  canFireDraft,
  DRAFT_DELETE_RETENTION_MS,
  draftHistoryPartitions,
  eligibleReminderDrafts,
  isDraftWorthKeeping,
  isPictureOnlyDraft,
} from "./model";
import {
  formatLocalDay,
  isFireReminderMail,
  msUntilLocalDayRollover,
  nextReminderSlot,
  parseFireReminderQuestionId,
} from "./schedule";

const env = EnvironmentId.make("laptop");
const at = "2026-12-27T12:00:00.000Z";

function shot(
  id: string,
  appName: string,
  extra: Partial<FireEntryPicture> = {},
): FireEntryPicture {
  const source: SnapShotSource = {
    kind: "snap-shot",
    capturedAt: at,
    appName,
    windowTitle: `${appName} window`,
    accessibleText: "sensitive page text",
  };
  return {
    id,
    captureId: id,
    name: `${id}.png`,
    mimeType: "image/png",
    blob: new Blob(["png"]),
    source,
    ...extra,
  };
}

function paste(id: string): FireEntryPicture {
  return {
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    blob: new Blob(["paste"]),
  };
}

function draftEntry(id: string, fields: Partial<FireEntry> = {}): FireEntry {
  return {
    id,
    rev: 1,
    environmentId: env,
    createdAt: at,
    updatedAt: at,
    draft: true,
    state: "draft",
    pictures: [],
    input: {
      commandId: CommandId.make(`cmd-${id}`),
      threadId: ThreadId.make(`thread-${id}`),
      messageId: MessageId.make(`msg-${id}`),
      text: "",
      firedAt: at,
      attachments: [],
    },
    ...fields,
  };
}

it("classifies worth-keeping drafts across words, pastes, multiple screenshots, recordings, and single auto-screenshot", () => {
  expect(isDraftWorthKeeping(draftEntry("empty"))).toBe(false);
  expect(isDraftWorthKeeping(draftEntry("one-shot", { pictures: [shot("s1", "Browser")] }))).toBe(
    false,
  );
  expect(
    isDraftWorthKeeping(
      draftEntry("one-hidden", { pictures: [shot("s1", "Browser", { hidden: true })] }),
    ),
  ).toBe(false);
  expect(
    isDraftWorthKeeping(
      draftEntry("words", {
        input: { ...draftEntry("words").input, text: "Check the footer spacing" },
      }),
    ),
  ).toBe(true);
  expect(isDraftWorthKeeping(draftEntry("pasted", { pictures: [paste("p1")] }))).toBe(true);
  expect(
    isDraftWorthKeeping(
      draftEntry("two-shots", { pictures: [shot("s1", "Browser"), shot("s2", "Editor")] }),
    ),
  ).toBe(true);
  expect(
    isDraftWorthKeeping(
      draftEntry("failed-voice", {
        state: "untranscribed",
        recording: new Blob(["audio"]),
        transcriptionError: "Offline",
      }),
    ),
  ).toBe(true);
  const silentEntry = draftEntry("silent-voice", {
    pictures: [shot("s1", "Browser")],
    recording: new Blob(["silence"]),
  });
  const silentRow: Pick<FireRecord, "recording" | "pendingRecordings" | "previousRecordings"> = {
    recording: { id: "t1", at: 0, grantId: "g1", inserted: "   " },
  };
  expect(isDraftWorthKeeping(silentEntry, silentRow)).toBe(false);
});

it("builds eligible reminder drafts without leaking hidden screenshots, deleted drafts, kept drafts, or picture bytes", () => {
  const words = draftEntry("words", {
    rev: 2,
    updatedAt: "2026-12-27T12:05:00.000Z",
    pictures: [shot("s1", "Browser"), shot("s2", "Banking", { hidden: true })],
    input: { ...draftEntry("words").input, text: "Try a darker crust on the logo" },
  });
  const picOnly = draftEntry("pics", {
    rev: 3,
    updatedAt: "2026-12-27T12:04:00.000Z",
    pictures: [shot("s3", "Browser"), shot("s4", "Editor"), shot("s5", "Browser")],
  });
  const kept = draftEntry("kept", {
    rev: 2,
    keptFor: 2,
    input: { ...draftEntry("kept").input, text: "Do not ask yet" },
  });
  const editedAfterKeep = draftEntry("edited-after-keep", {
    rev: 3,
    keptFor: 2,
    updatedAt: "2026-12-27T12:03:00.000Z",
    input: { ...draftEntry("edited-after-keep").input, text: "Changed my mind" },
  });
  const deleted = draftEntry("deleted", {
    deletedAt: at,
    input: { ...draftEntry("deleted").input, text: "Deleted draft" },
  });
  const singleShot = draftEntry("single", { pictures: [shot("s6", "Browser")] });
  const transcribing = draftEntry("transcribing", {
    state: "transcribing",
    recording: new Blob(["audio"]),
  });
  const allHidden = draftEntry("all-hidden", {
    pictures: [shot("s7", "Banking", { hidden: true }), shot("s8", "Private", { hidden: true })],
  });

  const eligible = eligibleReminderDrafts([
    words,
    picOnly,
    kept,
    editedAfterKeep,
    deleted,
    singleShot,
    transcribing,
    allHidden,
  ]);
  expect(eligible).toEqual([
    {
      id: "words",
      rev: 2,
      text: "Try a darker crust on the logo",
      pictures: 1,
      apps: ["Browser"],
    },
    {
      id: "pics",
      rev: 3,
      text: "",
      pictures: 3,
      apps: ["Browser", "Editor"],
    },
    {
      id: "edited-after-keep",
      rev: 3,
      text: "Changed my mind",
      pictures: 0,
      apps: [],
    },
  ]);
  expect(JSON.stringify(eligible)).not.toMatch(/Banking|Private|sensitive page text|window/);
  expect(isPictureOnlyDraft(picOnly)).toBe(true);
  expect(canFireDraft(picOnly)).toBe(false);
  expect(canFireDraft(words)).toBe(true);
});

it("partitions active, restorable deleted (<7d), and expired deleted (>=7d) drafts", () => {
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const sixDaysAgo = new Date(now - 6 * 24 * 60 * 60_000).toISOString();
  const overWeekAgo = new Date(now - DRAFT_DELETE_RETENTION_MS - 1_000).toISOString();

  const active = draftEntry("active", {
    input: { ...draftEntry("active").input, text: "Keep this" },
  });
  const restorable = draftEntry("restorable", {
    deletedAt: sixDaysAgo,
    input: { ...draftEntry("restorable").input, text: "Deleted 6 days ago" },
  });
  const expired = draftEntry("expired", {
    deletedAt: overWeekAgo,
    input: { ...draftEntry("expired").input, text: "Deleted 8 days ago" },
  });
  const emptyAuto = draftEntry("empty-auto", { pictures: [shot("s1", "Browser")] });

  const result = draftHistoryPartitions([active, restorable, expired, emptyAuto], undefined, now);
  expect(result.active.map((item) => item.id)).toEqual(["active"]);
  expect(result.deleted.map((item) => item.id)).toEqual(["restorable"]);
  expect(result.expiredDeleted.map((item) => item.id)).toEqual(["expired"]);
});

it("schedules today before fireReminderAt, tomorrow at or after fireReminderAt or once sent today, and null when off", () => {
  const before = new Date(2026, 11, 27, 17, 30, 0, 0);
  const atDue = new Date(2026, 11, 27, 18, 0, 0, 0);
  const after = new Date(2026, 11, 27, 18, 15, 0, 0);
  const expectedToday = new Date(2026, 11, 27, 18, 0, 0, 0);
  const expectedTomorrow = new Date(2026, 11, 28, 18, 0, 0, 0);

  expect(nextReminderSlot(before.getTime(), "18:00")).toEqual({
    day: "2026-12-27",
    at: expectedToday.toISOString(),
    atMs: expectedToday.getTime(),
  });
  expect(nextReminderSlot(atDue.getTime(), "18:00")).toEqual({
    day: "2026-12-28",
    at: expectedTomorrow.toISOString(),
    atMs: expectedTomorrow.getTime(),
  });
  expect(nextReminderSlot(after.getTime(), "18:00")).toEqual({
    day: "2026-12-28",
    at: expectedTomorrow.toISOString(),
    atMs: expectedTomorrow.getTime(),
  });
  expect(nextReminderSlot(before.getTime(), "19:00", "2026-12-27")).toEqual({
    day: "2026-12-28",
    at: new Date(2026, 11, 28, 19, 0, 0, 0).toISOString(),
    atMs: new Date(2026, 11, 28, 19, 0, 0, 0).getTime(),
  });
  expect(nextReminderSlot(before.getTime(), null)).toBeNull();
  expect(formatLocalDay(before)).toBe("2026-12-27");
  expect(msUntilLocalDayRollover(before.getTime())).toBeGreaterThan(0);
});

it("parses exact P3 reminder question ids and identifies threadless T3 reminder mails", () => {
  expect(parseFireReminderQuestionId(JSON.stringify(["fire", "laptop", "draft-1", 4]))).toEqual({
    device: "laptop",
    draftId: "draft-1",
    rev: 4,
  });
  expect(parseFireReminderQuestionId(JSON.stringify(["other", "laptop", "draft-1", 4]))).toBeNull();
  expect(parseFireReminderQuestionId(JSON.stringify(["fire", "", "draft-1", 4]))).toBeNull();
  expect(parseFireReminderQuestionId(JSON.stringify(["fire", "laptop", "draft-1", -1]))).toBeNull();
  expect(parseFireReminderQuestionId("not-json")).toBeNull();

  const mail = {
    id: MailId.make("11111111-1111-4111-8111-111111111111"),
    kind: "reminder" as const,
    origin: {
      arrivedOver: { via: "this_machine" as const, machine: "laptop" },
      claimed: { environmentId: env, machine: "laptop", origin: "t3" as const },
    },
  };
  expect(isFireReminderMail(mail)).toBe(true);
  expect(
    isFireReminderMail({
      ...mail,
      origin: {
        ...mail.origin,
        claimed: { ...mail.origin.claimed, thread: { threadId: ThreadId.make("t1") } },
      },
    }),
  ).toBe(false);
  expect(isFireReminderMail({ ...mail, kind: "decision" })).toBe(false);
});
