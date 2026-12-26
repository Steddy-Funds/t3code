import {
  EnvironmentId,
  MailFileHash,
  MailId,
  MailMessageId,
  type MailDetail,
  type MailReply,
  type MailSummary,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildBundleReplyEntries,
  type BundleRowReplySource,
  bundleYesAllPlan,
  findYesOptionValue,
  initialBundleComposerText,
  isSingleInlineRowQuestion,
  leadMailIdForOpenMail,
  mailQueueRows,
  nextMailAfterBundle,
  openBundleForMail,
  rowCommentTarget,
  withRowComment,
} from "./mailBundle.logic";

const ENV_ID = EnvironmentId.make("bundle-logic-test-env");

const makeOrigin = (agent: string, external = false): MailSummary["origin"] => ({
  arrivedOver: { via: "this_machine", machine: "Desk" },
  claimed: {
    environmentId: ENV_ID,
    machine: "Desk",
    origin: external ? "external" : "internal",
    client: agent,
  },
});

const makeSummary = (
  id: string,
  overrides?: Partial<MailSummary>,
): MailSummary => ({
  id: MailId.make(id),
  revision: 1,
  kind: "decision",
  title: `Mail ${id}`,
  origin: makeOrigin(`Agent ${id}`),
  sentAt: "2026-12-26T10:00:00.000Z",
  queuedAt: "2026-12-26T10:00:00.000Z",
  status: { state: "open" },
  opened: false,
  questionCount: 1,
  fileCount: 0,
  ...overrides,
});

const yesNoQuestion = (id = "proceed", question = "Proceed?"): OpenMailQuestion => ({
  id,
  header: "Confirm",
  question,
  options: [
    { label: "Yes", value: "yes" },
    { label: "No", value: "no" },
  ],
});

const makeSource = (
  id: string,
  options?: {
    readonly title?: string;
    readonly questions?: ReadonlyArray<OpenMailQuestion>;
    readonly draft?: Partial<MailReply>;
    readonly lastSeen?: number;
  },
): BundleRowReplySource => {
  const questions = options?.questions ?? [yesNoQuestion()];
  const mailId = MailId.make(id);
  const firstMessage = {
    id: MailMessageId.make(id),
    seq: 1,
    at: "2026-12-26T10:00:00.000Z",
    by: "agent" as const,
    body: `Body for ${id}`,
    ...(questions.length > 0 ? { questions: [...questions] } : {}),
    files: [],
  };
  const mail: MailDetail = {
    id: mailId,
    revision: 1,
    kind: "decision",
    title: options?.title ?? `Title ${id}`,
    originalTitle: options?.title ?? `Title ${id}`,
    origin: makeOrigin(`Agent ${id}`),
    sentAt: "2026-12-26T10:00:00.000Z",
    queuedAt: "2026-12-26T10:00:00.000Z",
    status: { state: "open" },
    opened: false,
    questionCount: questions.length,
    fileCount: 0,
    written: null,
    questions: [...questions],
    combined: [],
    actions: [],
    panel: null,
    predictions: {},
    draft: null,
    messages: [firstMessage],
    about: [],
    closing: null,
  };
  return {
    mail,
    shownMessages: mail.messages,
    lastSeen: options?.lastSeen ?? 1,
    draft: {
      text: "",
      answers: {},
      comments: [],
      files: [],
      ...options?.draft,
    },
    openQuestions: questions,
  };
};

describe("mailBundle.logic", () => {
  it("collapses two or more open mails in a bundle into one row ordered by newest queuedAt and members oldest-first", () => {
    const m1 = makeSummary("11111111-1111-4111-8111-111111111111", {
      origin: makeOrigin("Deploy bot"),
      queuedAt: "2026-12-26T10:01:00.000Z",
      opened: true,
      bundle: { id: "deploy-checks", title: "Old title" },
    });
    const solo = makeSummary("22222222-2222-4222-8222-222222222222", {
      origin: makeOrigin("Billing"),
      queuedAt: "2026-12-26T10:02:00.000Z",
    });
    const m2 = makeSummary("33333333-3333-4333-8333-333333333333", {
      origin: makeOrigin("CI watcher"),
      queuedAt: "2026-12-26T10:05:00.000Z",
      opened: false,
      bundle: { id: "deploy-checks", title: "Deploy checks", message: "Batch before release" },
    });

    const rows = mailQueueRows([m2, solo, m1]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.kind).toBe("bundle");
    if (rows[0]!.kind !== "bundle") throw new Error("expected bundle row");
    expect(rows[0]!.bundle.title).toBe("Deploy checks");
    expect(rows[0]!.bundle.message).toBe("Batch before release");
    expect(rows[0]!.bundle.queuedAt).toBe("2026-12-26T10:05:00.000Z");
    expect(rows[0]!.bundle.opened).toBe(false);
    expect(rows[0]!.bundle.mails.map(({ id }) => id)).toEqual([m1.id, m2.id]);
    expect(rows[0]!.bundle.leadMailId).toBe(m1.id);
    expect(rows[0]!.bundle.senders).toEqual(["Deploy bot", "CI watcher"]);

    expect(openBundleForMail([m2, solo, m1], m2.id)?.id).toBe("deploy-checks");
    expect(leadMailIdForOpenMail([m2, solo, m1], m2.id)).toBe(m1.id);
    expect(nextMailAfterBundle([m2, solo, m1], rows[0]!.bundle)).toBe(solo.id);
  });

  it("shows a bundle with only one open mail as that single mail", () => {
    const m1 = makeSummary("11111111-1111-4111-8111-111111111111", {
      bundle: { id: "deploy-checks", title: "Deploy checks" },
      status: { state: "open" },
    });
    const incoming = makeSummary("22222222-2222-4222-8222-222222222222", {
      bundle: { id: "deploy-checks", title: "Deploy checks" },
      status: { state: "incoming", waitsFor: "writer" },
    });

    const rows = mailQueueRows([m1, incoming]);
    expect(rows.map(({ kind }) => kind)).toEqual(["mail", "mail"]);
    expect(openBundleForMail([m1, incoming], m1.id)).toBeNull();
  });

  it("keeps money mails, closed mails, and T3's own mails out of bundles", () => {
    const open = makeSummary("11111111-1111-4111-8111-111111111111", {
      bundle: { id: "mixed", title: "Mixed" },
      status: { state: "open" },
    });
    const moneyByKind = makeSummary("22222222-2222-4222-8222-222222222222", {
      kind: "money",
      bundle: { id: "mixed", title: "Mixed" },
      status: { state: "open" },
    });
    const moneyByAmount = makeSummary("33333333-3333-4333-8333-333333333333", {
      kind: "decision",
      amount: "$420",
      bundle: { id: "mixed", title: "Mixed" },
      status: { state: "open" },
    });
    const closed = makeSummary("44444444-4444-4444-8444-444444444444", {
      bundle: { id: "mixed", title: "Mixed" },
      status: { state: "closed", outcome: "answered", closedAt: "2026-12-26T10:05:00.000Z" },
    });
    const fromT3 = makeSummary("55555555-5555-4555-8555-555555555555", {
      bundle: { id: "mixed", title: "Mixed" },
      status: { state: "open" },
      origin: {
        arrivedOver: { via: "this_machine", machine: "Desk" },
        claimed: {
          environmentId: ENV_ID,
          machine: "Desk",
          origin: "t3",
        },
      },
    });

    const all = [open, moneyByKind, moneyByAmount, closed, fromT3];
    const rows = mailQueueRows(all);
    expect(rows.map(({ kind }) => kind)).toEqual(["mail", "mail", "mail", "mail", "mail"]);
    for (const each of all) {
      expect(openBundleForMail(all, each.id)).toBeNull();
    }
  });

  it("identifies inline row questions and builds Yes to all / Yes to remaining plans", () => {
    const q = yesNoQuestion("proceed", "Deploy web?");
    expect(isSingleInlineRowQuestion([q])).toBe(true);
    expect(findYesOptionValue(q)).toBe("yes");

    const r1 = makeSource("11111111-1111-4111-8111-111111111111");
    const r2 = makeSource("22222222-2222-4222-8222-222222222222");
    const r3 = makeSource("33333333-3333-4333-8333-333333333333");

    const allPlan = bundleYesAllPlan([r1, r2, r3], "");
    expect(allPlan?.mode).toBe("all");
    expect(allPlan?.count).toBe(3);

    const r2No = makeSource("22222222-2222-4222-8222-222222222222", {
      draft: { answers: { proceed: { picked: ["no"] } } },
    });
    const remPlan = bundleYesAllPlan([r1, r2No, r3], "");
    expect(remPlan?.mode).toBe("remaining");
    expect(remPlan?.count).toBe(2);
    expect(remPlan?.answersByMailId.has(r2No.mail.id)).toBe(false);
    expect(remPlan?.answersByMailId.get(r1.mail.id)).toEqual({ proceed: { picked: ["yes"] } });
    expect(remPlan?.answersByMailId.get(r3.mail.id)).toEqual({ proceed: { picked: ["yes"] } });

    const rNoQ = makeSource("44444444-4444-4444-8444-444444444444", { questions: [] });
    expect(bundleYesAllPlan([r1, rNoQ], "")).toBeNull();
    expect(bundleYesAllPlan([r1, rNoQ], "Looks good")?.mode).toBe("all");
  });

  it("isolates per-row answers, comments, and files while broadcasting composer text to every row", () => {
    const fileForRow2 = {
      sha256: MailFileHash.make("b".repeat(64)),
      name: "logs.txt",
      mimeType: "text/plain",
      bytes: 42,
    };
    const r1 = makeSource("11111111-1111-4111-8111-111111111111", {
      questions: [yesNoQuestion("same-id", "Deploy API?")],
      draft: { answers: { "same-id": { picked: ["yes"] } } },
    });
    const r2 = makeSource("22222222-2222-4222-8222-222222222222", {
      questions: [yesNoQuestion("same-id", "Deploy Worker?")],
      draft: {
        answers: { "same-id": { picked: ["no"] } },
        comments: [
          {
            id: "c-row2",
            seq: 1,
            text: "Wait for smoke",
            on: { what: "question", question: "same-id" },
          },
        ],
        files: [fileForRow2],
      },
    });
    const r3 = makeSource("33333333-3333-4333-8333-333333333333", {
      questions: [],
    });

    const built = buildBundleReplyEntries([r1, r2, r3], "Shared note");
    expect(built.ok).toBe(true);
    if (!built.ok) throw new Error("expected ok");
    expect(built.entries.map(({ mail }) => mail.id)).toEqual([
      r1.mail.id,
      r2.mail.id,
      r3.mail.id,
    ]);
    expect(built.entries[0]!.reply).toEqual({
      text: "Shared note",
      answers: { "same-id": { picked: ["yes"] } },
      comments: [],
      files: [],
    });
    expect(built.entries[1]!.reply).toEqual({
      text: "Shared note",
      answers: { "same-id": { picked: ["no"] } },
      comments: [
        {
          id: "c-row2",
          seq: 1,
          text: "Wait for smoke",
          on: { what: "question", question: "same-id" },
        },
      ],
      files: [fileForRow2],
    });
    expect(built.entries[2]!.reply).toEqual({
      text: "Shared note",
      answers: {},
      comments: [],
      files: [],
    });
  });

  it("reports which row is empty when sending without composer text", () => {
    const r1 = makeSource("11111111-1111-4111-8111-111111111111", {
      draft: { answers: { proceed: { picked: ["yes"] } } },
    });
    const r2 = makeSource("22222222-2222-4222-8222-222222222222");

    const built = buildBundleReplyEntries([r1, r2], "");
    expect(built).toMatchObject({
      ok: false,
      reason: "empty_row",
      mailId: r2.mail.id,
      rowIndex: 1,
    });
  });

  it("targets question or title text comments and deduplicates initial composer text", () => {
    const r1 = makeSource("11111111-1111-4111-8111-111111111111");
    const target = rowCommentTarget(r1.mail, r1.shownMessages, r1.openQuestions);
    expect(target).toEqual({ seq: 1, on: { what: "question", question: "proceed" } });

    const added = withRowComment(r1.draft, target, "Only for row 1", "c1");
    expect(added.comments).toHaveLength(1);
    const updated = withRowComment(added, target, "Updated note", "c2");
    expect(updated.comments).toEqual([
      { id: "c1", seq: 1, text: "Updated note", on: target.on },
    ]);
    const cleared = withRowComment(updated, target, "   ", "c3");
    expect(cleared.comments).toEqual([]);

    expect(
      initialBundleComposerText([
        { text: "Same note", answers: {}, comments: [], files: [] },
        { text: "Same note", answers: {}, comments: [], files: [] },
      ]),
    ).toBe("Same note");
  });
});
