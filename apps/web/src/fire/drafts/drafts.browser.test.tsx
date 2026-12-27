import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  DesktopSnapShotId,
  EnvironmentId,
  FireError,
  type FireRemindInput,
  MailId,
  MailMessageId,
  type MailDetail,
  type MailSummary,
  type SnapShotSource,
  type ViewContextRecord,
} from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { MailQuestions } from "~/components/mailbox/MailQuestions";
import type { MailReplyControl } from "~/components/mailbox/useMailReply";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { ToastProvider } from "~/components/ui/toast";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { randomUUID } from "~/lib/utils";
import { act, render, stubGlobal } from "../../../test/render";
import { FireHost } from "../FireHost";
import { openFireBox } from "../box";
import { openFiredMessagesList } from "../list";
import { FiredMessagesDialog } from "../list/FiredMessagesList";
import { fireEntries } from "../outbox";
import { createFireCaptures } from "../outbox/captures";
import { FIRE_DATABASE, type FireEntryPicture } from "../outbox/database";
import { transcribeRecording } from "../outbox/runner";
import { createFireEntries, pendingPicture } from "../outbox/store";
import { FIRE_DEVICE_STORAGE_KEY } from "./device";
import { DRAFT_DELETE_RETENTION_MS } from "./model";
import {
  __resetFireReminderOutcomesForTests,
  readFireReminderOutcome,
  recordFireReminderOutcome,
} from "./outcomes";
import {
  FIRE_REMINDER_SYNC_STORAGE_KEY,
  processFireReminderAnswersOnce,
  sweepDraftEntries,
  syncFireRemindersOnce,
} from "./reminders";

const attic = EnvironmentId.make("attic");
const baseTime = "2026-12-27T12:00:00.000Z";

function makeView(title: string, link = "https://example.com/recipes"): ViewContextRecord {
  return {
    version: 1,
    kind: "view",
    contextId: toKindScopedComposerContextId("view", title),
    label: title,
    payload: {
      inFront: true,
      thread: {
        threadId: title.toLowerCase().replaceAll(/\s+/g, "-"),
        environmentId: attic,
        title,
        atEnd: true,
        messageIds: ["m1"],
        startsWith: "Latest update",
      },
      lastLink: { url: link, at: baseTime },
    },
  };
}

function makePicture(
  id: string,
  appName: string,
  extra: Partial<FireEntryPicture> = {},
): FireEntryPicture {
  const source: SnapShotSource = {
    kind: "snap-shot",
    capturedAt: baseTime,
    appName,
    windowTitle: `${appName} — Preview`,
    accessibleText: "private text",
  };
  return {
    id,
    captureId: id,
    name: `${id}.png`,
    mimeType: "image/png",
    blob: new Blob([id], { type: "image/png" }),
    source,
    ...extra,
  };
}

function resetEnvironment() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fireEnvironmentId: attic });
  __resetFireReminderOutcomesForTests();
  localStorage.removeItem(FIRE_REMINDER_SYNC_STORAGE_KEY);
  localStorage.removeItem(FIRE_DEVICE_STORAGE_KEY);
  localStorage.removeItem("t3:fire:origin-threads");
  return {
    async [Symbol.asyncDispose]() {
      __resetClientSettingsPersistenceForTests();
      __resetFireReminderOutcomesForTests();
      localStorage.removeItem(FIRE_REMINDER_SYNC_STORAGE_KEY);
      localStorage.removeItem(FIRE_DEVICE_STORAGE_KEY);
      localStorage.removeItem("t3:fire:origin-threads");
      await fireEntries.close();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(FIRE_DATABASE);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
    },
  };
}

function makeReminderDetail(options: {
  readonly mailId: MailId;
  readonly device: string;
  readonly questions: ReadonlyArray<{
    readonly draftId: string;
    readonly rev: number;
    readonly text: string;
    readonly pictures?: number;
    readonly apps?: readonly string[];
  }>;
  readonly answers: Readonly<Record<string, { readonly picked: readonly string[] }>>;
  readonly undoUntil?: string;
}): MailDetail {
  const { mailId, device, questions, answers, undoUntil } = options;
  const mailQuestions = questions.map((item, index) => {
    const words = item.text.trim();
    const count = item.pictures ?? 0;
    const summary = [
      count > 0 ? `${count} picture${count === 1 ? "" : "s"}` : "",
      (item.apps ?? []).join(", "),
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      id: JSON.stringify(["fire", device, item.draftId, item.rev]),
      header: words && count > 0 ? summary : `Draft ${index + 1}`,
      question: words || summary,
      options: [{ label: words ? "Fire" : "Open" }, { label: "Keep" }, { label: "Delete" }],
      required: false,
    };
  });
  const origin = {
    arrivedOver: { via: "this_machine" as const, machine: device },
    claimed: { environmentId: attic, machine: device, origin: "t3" as const },
  };
  return {
    id: mailId,
    revision: 2,
    kind: "reminder",
    title: `${questions.length} drafts you didn't send`,
    originalTitle: `${questions.length} drafts you didn't send`,
    origin,
    sentAt: "2026-12-27T18:00:00.000Z",
    queuedAt: "2026-12-27T18:00:00.000Z",
    status: undoUntil
      ? { state: "held", outcome: "answered", undoUntil }
      : { state: "closed", outcome: "answered", closedAt: "2026-12-27T18:05:00.000Z" },
    opened: true,
    questionCount: 0,
    fileCount: 0,
    written: null,
    questions: [],
    combined: [],
    actions: [],
    panel: null,
    predictions: {},
    draft: null,
    about: [],
    closing: null,
    messages: [
      {
        id: MailMessageId.make(randomUUID()),
        seq: 1,
        at: "2026-12-27T18:00:00.000Z",
        by: "agent",
        body: `Do you still want to send these drafts from ${device}?`,
        questions: mailQuestions,
        files: [],
      },
      {
        id: MailMessageId.make(randomUUID()),
        seq: 2,
        at: "2026-12-27T18:04:00.000Z",
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        ...(undoUntil ? { undoUntil } : {}),
        delivery: { reached: "nobody", at: "2026-12-27T18:05:00.000Z", reason: "outside_client" },
        reply: {
          text: "",
          answers: Object.fromEntries(
            Object.entries(answers).map(([k, v]) => [k, { picked: [...v.picked] }]),
          ),
          comments: [],
          files: [],
        },
      },
    ],
  };
}

it("drops a single-screenshot-only box cleanly on Escape and calls discardCapture", async () => {
  await using _env = resetEnvironment();
  const discarded: string[] = [];
  using _bridge = stubGlobal("desktopBridge", {
    discardCapture: async (id: string) => {
      discarded.push(id);
    },
    onFireKey: () => () => {},
    onCapture: () => () => {},
    onSnapShotEvent: () => () => {},
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => false,
    getSnapShotState: async () => ({ shortcutRegistered: true }),
  });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const entry = await fireEntries.create(
    attic,
    makeView("Release captain"),
    makePicture("shot-1", "Browser"),
  );
  openFireBox({ entryId: entry.id });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.poll(() => fireEntries.all().length).toBe(0);
  expect(discarded).toEqual(["shot-1"]);
});

it("resumes within 5 minutes across restart with hidden pills and view omissions, starts fresh after 5m01s, and New shelves immediately", async () => {
  await using _env = resetEnvironment();
  let now = Date.parse("2026-12-27T12:00:00.000Z");
  using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const first = await fireEntries.create(
    attic,
    makeView("Release captain"),
    makePicture("shot-a", "Browser"),
  );
  await fireEntries.edit(first.id, {
    text: "The photo picker should look like this.",
    viewLeftOut: ["lastLink"],
    pictures: [makePicture("shot-a", "Browser", { hidden: true })],
  });
  openFireBox({ entryId: first.id });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();

  const closedAt = Date.parse(fireEntries.record(first.id)!.entry.closedAt!);
  await fireEntries.close();
  await fireEntries.refresh();
  now = closedAt + 4 * 60_000 + 59_000;

  openFireBox({ view: makeView("Import checker") });
  await expect.element(dialog).toBeVisible();
  const field = dialog.getByRole("textbox", { name: "Message" });
  await expect.element(field).toHaveValue("The photo picker should look like this.");
  const textarea = field.element() as HTMLTextAreaElement;
  expect(textarea.selectionStart).toBe("The photo picker should look like this.".length);
  await expect.element(dialog.getByRole("button", { name: "Show", exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Import checker" })).toBeVisible();
  await dialog.getByRole("button", { name: "Import checker" }).click();
  await expect.element(dialog.getByRole("button", { name: "Restore Last link" })).toBeVisible();

  await dialog.getByRole("button", { name: "New", exact: true }).click();
  await expect.element(field).toHaveValue("");
  expect(fireEntries.current(now)).not.toMatchObject({ id: first.id });
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(fireEntries.current(now)).toBeUndefined();

  openFireBox({ view: makeView("Release captain") });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("textbox", { name: "Message" }).fill("After sleep check");
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  const second = fireEntries.all().find((item) => item.input.text === "After sleep check")!;
  now = Date.parse(second.closedAt!) + 5 * 60_000 + 1_000;
  expect(fireEntries.current(now)).toBeUndefined();
  openFireBox({ view: makeView("Release captain") });
  await expect.element(dialog.getByRole("textbox", { name: "Message" })).toHaveValue("");
  expect(fireEntries.all().some((item) => item.id === second.id)).toBe(true);
});

it("renders Drafts above Waiting/Stuck/Fired with picture-only rows, Open/Fire/Delete, and 7-day Restore/Purge", async () => {
  await using _env = resetEnvironment();
  const discarded: string[] = [];
  using _bridge = stubGlobal("desktopBridge", {
    discardCapture: async (id: string) => {
      discarded.push(id);
    },
    onFireKey: () => () => {},
    onCapture: () => () => {},
    onSnapShotEvent: () => () => {},
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => false,
    getSnapShotState: async () => ({ shortcutRegistered: true }),
  });

  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const sixDaysAgo = new Date(now - 6 * 24 * 60 * 60_000).toISOString();
  const eightDaysAgo = new Date(now - DRAFT_DELETE_RETENTION_MS - 24 * 60 * 60_000).toISOString();

  const wordsDraft = await fireEntries.create(attic, makeView("Release captain"));
  await fireEntries.edit(wordsDraft.id, { text: "Remember the holiday hours" });
  await fireEntries.shelve(wordsDraft.id);

  const pictureDraft = await fireEntries.create(attic, makeView("Release captain"));
  await fireEntries.edit(pictureDraft.id, {
    pictures: [makePicture("p-browser", "Browser"), makePicture("p-editor", "Editor")],
  });
  await fireEntries.shelve(pictureDraft.id);

  const deletedSixDays = await fireEntries.create(attic, makeView("Release captain"));
  await fireEntries.edit(deletedSixDays.id, {
    text: "Bring me back",
    pictures: [makePicture("p-restore", "Safari")],
    deletedAt: sixDaysAgo,
  });

  const expiredEightDays = await fireEntries.create(attic, makeView("Release captain"));
  await fireEntries.edit(expiredEightDays.id, {
    text: "Too old to keep",
    pictures: [makePicture("p-expired", "Terminal")],
    deletedAt: eightDaysAgo,
  });

  await sweepDraftEntries({
    entries: fireEntries,
    captures: {
      discard: async (id) => {
        discarded.push(id);
      },
    },
    isOpen: () => false,
    now,
  });
  expect(fireEntries.record(expiredEightDays.id)).toBeUndefined();
  expect(discarded).toContain("p-expired");

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <SharedTooltipProvider>
        <ToastProvider>
          <FireHost />
          <FiredMessagesDialog />
        </ToastProvider>
      </SharedTooltipProvider>
    </AppAtomRegistryProvider>,
  );

  await act(() => openFiredMessagesList());
  const listDialog = page.getByRole("dialog", { name: "Fired messages" });
  await expect.element(listDialog).toBeVisible();
  await expect.element(listDialog.getByRole("heading", { name: "Drafts" })).toBeVisible();
  await expect.element(listDialog.getByText("2 pictures · Browser, Editor")).toBeVisible();
  await expect.element(listDialog.getByText("Remember the holiday hours")).toBeVisible();
  await expect.element(listDialog.getByText("Bring me back")).toBeVisible();
  await expect.element(listDialog.getByText("Deleted", { exact: true })).toBeVisible();
  expect(document.body.textContent).not.toContain("Too old to keep");

  expect(listDialog.getByRole("button", { name: "Fire", exact: true }).elements()).toHaveLength(1);
  expect(listDialog.getByRole("button", { name: "Open", exact: true }).elements()).toHaveLength(2);

  await listDialog.getByRole("button", { name: "Fire", exact: true }).click();
  await expect.element(listDialog.getByRole("heading", { name: "Waiting" })).toBeVisible();
  expect(fireEntries.record(wordsDraft.id)?.entry.state).toBe("waiting");

  await listDialog.getByRole("button", { name: "Restore", exact: true }).click();
  const fireDialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(fireDialog).toBeVisible();
  await expect
    .element(fireDialog.getByRole("textbox", { name: "Message" }))
    .toHaveValue("Bring me back");
  expect(fireEntries.record(deletedSixDays.id)?.entry.deletedAt).toBeUndefined();
  expect(fireEntries.record(deletedSixDays.id)?.entry.pictures).toHaveLength(1);
});

it("syncs daily fire.remind safely, executes Fire/Keep/Delete/Open with strict rev guard, and displays row statuses in MailQuestions", async () => {
  await using _env = resetEnvironment();
  const dbName = `fire-remind-test-${randomUUID()}`;
  const store = createFireEntries(dbName);
  using _cleanup = {
    [Symbol.dispose]: () => {
      void store.close().then(() => indexedDB.deleteDatabase(dbName));
    },
  };

  const sentReminds: FireRemindInput[] = [];
  const dFire = await store.create(attic, makeView("Logo"));
  await store.edit(dFire.id, {
    text: "Try a darker crust on the logo",
    pictures: [makePicture("s1", "Browser"), makePicture("s2", "Banking", { hidden: true })],
  });
  const dKeep = await store.create(attic, makeView("Hours"));
  await store.edit(dKeep.id, { text: "Add holiday hours" });
  const dDelete = await store.create(attic, makeView("Old"));
  await store.edit(dDelete.id, { text: "Throw this away" });
  const dEdited = await store.create(attic, makeView("Edited"));
  await store.edit(dEdited.id, { text: "Original words" });

  const beforeDue = new Date(2026, 11, 27, 17, 30, 0, 0).getTime();
  await syncFireRemindersOnce({
    entries: store,
    environmentId: attic,
    device: "laptop",
    reminderAt: "18:00",
    sendRemind: async (_envId, input) => {
      sentReminds.push(input);
    },
    now: beforeDue,
  });
  expect(sentReminds).toHaveLength(1);
  expect(sentReminds[0]?.day).toBe("2026-12-27");
  expect(sentReminds[0]?.drafts).toHaveLength(4);
  expect(JSON.stringify(sentReminds[0])).not.toMatch(/Banking|private text|Preview/);

  await expect(
    syncFireRemindersOnce({
      entries: store,
      environmentId: attic,
      device: "laptop",
      reminderAt: "18:00",
      sendRemind: async () => {
        throw new FireError({ reason: "unavailable", detail: "This server has no mailbox." });
      },
      now: beforeDue + 1_000,
    }),
  ).resolves.toBeDefined();

  const editedOldRev = store.record(dEdited.id)!.entry.rev;
  await store.edit(dEdited.id, { text: "Updated words after mail" });

  const mailId = MailId.make(randomUUID());
  const qFire = JSON.stringify(["fire", "laptop", dFire.id, store.record(dFire.id)!.entry.rev]);
  const qKeep = JSON.stringify(["fire", "laptop", dKeep.id, store.record(dKeep.id)!.entry.rev]);
  const qDelete = JSON.stringify([
    "fire",
    "laptop",
    dDelete.id,
    store.record(dDelete.id)!.entry.rev,
  ]);
  const qStale = JSON.stringify(["fire", "laptop", dEdited.id, editedOldRev]);

  const detail = makeReminderDetail({
    mailId,
    device: "laptop",
    questions: [
      {
        draftId: dFire.id,
        rev: store.record(dFire.id)!.entry.rev,
        text: "Try a darker crust on the logo",
      },
      { draftId: dKeep.id, rev: store.record(dKeep.id)!.entry.rev, text: "Add holiday hours" },
      { draftId: dDelete.id, rev: store.record(dDelete.id)!.entry.rev, text: "Throw this away" },
      { draftId: dEdited.id, rev: editedOldRev, text: "Original words" },
    ],
    answers: {
      [qFire]: { picked: ["Fire"] },
      [qKeep]: { picked: ["Keep"] },
      [qDelete]: { picked: ["Delete"] },
      [qStale]: { picked: ["Fire"] },
    },
  });

  const summary: MailSummary = {
    id: detail.id,
    revision: detail.revision,
    kind: detail.kind,
    title: detail.title,
    origin: detail.origin,
    sentAt: detail.sentAt,
    ...(detail.queuedAt ? { queuedAt: detail.queuedAt } : {}),
    status: detail.status,
    opened: detail.opened,
    questionCount: 0,
    fileCount: 0,
  };

  const heldDetail = makeReminderDetail({
    mailId: MailId.make(randomUUID()),
    device: "laptop",
    questions: [
      {
        draftId: dFire.id,
        rev: store.record(dFire.id)!.entry.rev,
        text: "Try a darker crust on the logo",
      },
    ],
    answers: { [qFire]: { picked: ["Fire"] } },
    undoUntil: "2026-12-27T18:04:10.000Z",
  });
  await processFireReminderAnswersOnce({
    entries: store,
    device: "laptop",
    environmentId: attic,
    liveMails: [
      {
        ...summary,
        id: heldDetail.id,
        status: heldDetail.status,
      },
    ],
    fetchClosedMails: async () => ({ mails: [], icons: {}, nextCursor: null }),
    fetchMail: async () => heldDetail,
    openDraft: () => {},
    now: Date.parse("2026-12-27T18:04:02.000Z"),
  });
  expect(store.record(dFire.id)?.entry.state).toBe("draft");

  const afterDue = new Date(2026, 11, 27, 18, 10, 0, 0).getTime();
  await processFireReminderAnswersOnce({
    entries: store,
    device: "laptop",
    environmentId: attic,
    liveMails: [],
    fetchClosedMails: async () => ({ mails: [summary], icons: {}, nextCursor: null }),
    fetchMail: async () => detail,
    openDraft: () => {},
    now: afterDue,
  });

  expect(store.record(dFire.id)?.entry.state).toBe("waiting");
  expect(store.record(dKeep.id)?.entry.keptFor).toBe(store.record(dKeep.id)!.entry.rev);
  expect(store.record(dDelete.id)?.entry.deletedAt).toBeDefined();
  expect(store.record(dEdited.id)?.entry.state).toBe("draft");
  expect(store.record(dEdited.id)?.entry.input.text).toBe("Updated words after mail");

  expect(readFireReminderOutcome(mailId, qFire)?.status).toBe("fired");
  expect(readFireReminderOutcome(mailId, qKeep)?.status).toBe("kept");
  expect(readFireReminderOutcome(mailId, qDelete)?.status).toBe("deleted");
  expect(readFireReminderOutcome(mailId, qStale)).toMatchObject({
    status: "stale",
    reason: "edited",
  });

  await syncFireRemindersOnce({
    entries: store,
    environmentId: attic,
    device: "laptop",
    reminderAt: "18:00",
    sendRemind: async (_envId, input) => {
      sentReminds.push(input);
    },
    now: afterDue,
  });
  expect(sentReminds.at(-1)?.day).toBe("2026-12-28");
  expect(sentReminds.at(-1)?.drafts.map((d) => d.id)).toEqual([dEdited.id]);

  await syncFireRemindersOnce({
    entries: store,
    environmentId: attic,
    device: "laptop",
    reminderAt: null,
    sendRemind: async (_envId, input) => {
      sentReminds.push(input);
    },
    now: afterDue + 1_000,
  });
  expect(sentReminds.at(-1)).toMatchObject({ day: "2026-12-28", drafts: [] });

  localStorage.setItem(FIRE_DEVICE_STORAGE_KEY, "laptop");
  const registry = AtomRegistry.make();
  using _reg = { [Symbol.dispose]: () => registry.dispose() };
  const control = {
    mailRef: { environmentId: attic, mailId },
    mail: detail,
    agent: "laptop",
    messages: detail.messages,
    questions: [],
    answerableQuestions: [],
    canReply: false,
    sending: false,
    reply: { text: "", answers: {}, comments: [], files: [] },
    setAnswer: () => {},
  } as unknown as MailReplyControl;

  const [firstMessage] = detail.messages;
  if (firstMessage.by !== "agent") throw new Error("expected agent message");

  await using screen = await render(
    <RegistryContext value={registry}>
      <MailQuestions control={control} message={firstMessage} />
    </RegistryContext>,
    { router: false },
  );
  await expect.element(screen.getByText("Fired", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Kept", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Deleted", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("Left unsent: edited after this mail", { exact: true }))
    .toBeVisible();

  __resetFireReminderOutcomesForTests();
  localStorage.setItem(FIRE_DEVICE_STORAGE_KEY, "phone");
  recordFireReminderOutcome(MailId.make(randomUUID()), MailMessageId.make(randomUUID()), "x", {
    status: "kept",
    at: baseTime,
  });
  await using otherScreen = await render(
    <RegistryContext value={registry}>
      <MailQuestions control={control} message={firstMessage} />
    </RegistryContext>,
    { router: false },
  );
  await expect
    .poll(() => otherScreen.getByText("Fires from laptop", { exact: true }).elements().length)
    .toBe(2);
  await expect
    .element(otherScreen.getByText("Fires from laptop", { exact: true }).first())
    .toBeVisible();
});

it("drops silent Escape recordings, keeps failed transcriptions in Drafts with Retry, and deduplicates consecutive screenshots on resume", async () => {
  await using _env = resetEnvironment();
  const dbName = `fire-voice-dedup-${randomUUID()}`;
  const store = createFireEntries(dbName);
  using _cleanup = {
    [Symbol.dispose]: () => {
      void store.close().then(() => indexedDB.deleteDatabase(dbName));
    },
  };
  const discarded: string[] = [];
  const signal = new AbortController().signal;

  const silent = await store.create(
    attic,
    makeView("Silence"),
    makePicture("shot-silent", "Browser"),
  );
  await store.recordSpeech(silent.id, new Blob(["silence"]), 400, 0, "grant-1");
  await store.pause(silent.id);
  await transcribeRecording(store, store.record(silent.id)!, async () => "   ", signal);
  expect(store.record(silent.id)?.entry.state).toBe("draft");
  expect(store.record(silent.id)?.entry.input.text).toBe("");
  await sweepDraftEntries({
    entries: store,
    captures: {
      discard: async (id) => {
        discarded.push(id);
      },
    },
    isOpen: () => false,
    now: Date.parse(baseTime),
  });
  expect(store.record(silent.id)).toBeUndefined();
  expect(discarded).toContain("shot-silent");

  const failed = await store.create(attic, makeView("Voice"));
  await store.recordSpeech(failed.id, new Blob(["audio"]), 900, 0, "grant-1");
  await store.pause(failed.id);
  await transcribeRecording(
    store,
    store.record(failed.id)!,
    async () => {
      throw new Error("dictation offline");
    },
    signal,
  );
  expect(store.record(failed.id)?.entry.state).toBe("untranscribed");
  expect(store.record(failed.id)?.entry.draft).toBe(true);
  expect(store.record(failed.id)?.order).toBeUndefined();
  await store.retry(failed.id);
  expect(store.record(failed.id)?.entry.state).toBe("transcribing");
  expect(store.record(failed.id)?.order).toBeUndefined();
  await transcribeRecording(
    store,
    store.record(failed.id)!,
    async () => "Speak into draft",
    signal,
  );
  expect(store.record(failed.id)?.entry.state).toBe("draft");
  expect(store.record(failed.id)?.entry.input.text).toBe("Speak into draft");

  const pngA =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const pngB =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const cap1 = DesktopSnapShotId.make(randomUUID());
  const cap2 = DesktopSnapShotId.make(randomUUID());
  const cap3 = DesktopSnapShotId.make(randomUUID());
  const payloads = new Map<DesktopSnapShotId, { dataUrl: string; appName: string }>([
    [cap1, { dataUrl: pngA, appName: "Browser" }],
    [cap2, { dataUrl: pngA, appName: "Browser" }],
    [cap3, { dataUrl: pngB, appName: "Editor" }],
  ]);
  const dedupDiscarded: string[] = [];
  const captures = createFireCaptures(
    store,
    {
      readCapture: async (id) => {
        const item = payloads.get(id)!;
        return {
          id,
          name: `${id}.png`,
          mimeType: "image/png",
          sizeBytes: item.dataUrl.length,
          dataUrl: item.dataUrl,
          source: {
            kind: "snap-shot",
            capturedAt: baseTime,
            appName: item.appName,
            windowTitle: `${item.appName} Preview`,
          },
        };
      },
      discardCapture: async (id) => {
        dedupDiscarded.push(id);
      },
      acknowledgeCapture: async () => {},
    },
    () => {},
    () => {},
  );
  const resumed = await store.create(attic, makeView("Dedup"), pendingPicture(cap1, "Browser"));
  await captures.receive({ id: cap1, state: "ready" });
  await store.updatePictures(resumed.id, (items) => [...items, pendingPicture(cap2, "Browser")]);
  await captures.receive({ id: cap2, state: "ready" });
  expect(store.record(resumed.id)?.entry.pictures).toHaveLength(1);
  expect(dedupDiscarded).toContain(cap2);

  await store.updatePictures(resumed.id, (items) => [...items, pendingPicture(cap3, "Editor")]);
  await captures.receive({ id: cap3, state: "ready" });
  expect(store.record(resumed.id)?.entry.pictures).toHaveLength(2);
});
