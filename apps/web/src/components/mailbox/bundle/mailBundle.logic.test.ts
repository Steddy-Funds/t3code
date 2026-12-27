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
  type BundleCurrentRowLike,
  type BundleRowReplySource,
  bundleSnapshotDrift,
  bundleYesAllPlan,
  captureBundleSendSnapshot,
  composeBundleRowText,
  draftCarriesSharedText,
  findYesOptionValue,
  initialBundleComposerText,
  isSingleInlineRowQuestion,
  leadMailIdForOpenMail,
  mailQueueRows,
  nextMailAfterBundle,
  offeredBundleRowActions,
  openBundleForMail,
  resolveMailRouteTarget,
  splitBundleDraftTexts,
  stripSharedSuffix,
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

const makeSummary = (id: string, overrides?: Partial<MailSummary>): MailSummary => ({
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

    const chat = makeSummary("66666666-6666-4666-8666-666666666666", {
      bundle: { id: "mixed", title: "Mixed" },
      status: { state: "open", waitingOnAgent: open.sentAt },
    });
    const all = [open, moneyByKind, moneyByAmount, closed, fromT3, chat];
    const rows = mailQueueRows(all);
    expect(rows.map(({ kind }) => kind)).toEqual(all.map(() => "mail"));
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

    const allPlan = bundleYesAllPlan([r1, r2, r3]);
    expect(allPlan?.mode).toBe("all");
    expect(allPlan?.count).toBe(3);

    const r2No = makeSource("22222222-2222-4222-8222-222222222222", {
      draft: { answers: { proceed: { picked: ["no"] } } },
    });
    const remPlan = bundleYesAllPlan([r1, r2No, r3]);
    expect(remPlan?.mode).toBe("remaining");
    expect(remPlan?.count).toBe(2);
    expect(remPlan?.answersByMailId.has(r2No.mail.id)).toBe(false);
    expect(remPlan?.answersByMailId.get(r1.mail.id)).toEqual({ proceed: { picked: ["yes"] } });
    expect(remPlan?.answersByMailId.get(r3.mail.id)).toEqual({ proceed: { picked: ["yes"] } });

    const rNoQ = makeSource("44444444-4444-4444-8444-444444444444", { questions: [] });
    expect(bundleYesAllPlan([r1, rNoQ])).toBeNull();
    const rNoQWithText = makeSource("44444444-4444-4444-8444-444444444444", {
      questions: [],
      draft: { text: "Looks good" },
    });
    expect(bundleYesAllPlan([r1, rNoQWithText])?.mode).toBe("all");
  });

  it("isolates per-row answers, notes, comments, and files when building batch entries", () => {
    const fileForRow2 = {
      sha256: MailFileHash.make("b".repeat(64)),
      name: "logs.txt",
      mimeType: "text/plain",
      bytes: 42,
    };
    const r1 = makeSource("11111111-1111-4111-8111-111111111111", {
      questions: [yesNoQuestion("same-id", "Deploy API?")],
      draft: {
        text: composeBundleRowText("Shared note", ""),
        answers: { "same-id": { picked: ["yes"] } },
      },
    });
    const r2 = makeSource("22222222-2222-4222-8222-222222222222", {
      questions: [yesNoQuestion("same-id", "Deploy Worker?")],
      draft: {
        text: composeBundleRowText("Shared note", "Wait for smoke"),
        answers: { "same-id": { picked: ["no"] } },
        comments: [
          {
            id: "c-row2",
            seq: 1,
            text: "Highlight note",
            on: {
              what: "text",
              file: null,
              quote: "Body",
              start: 0,
              end: 4,
              prefix: "",
              suffix: " for",
            },
          },
        ],
        files: [fileForRow2],
      },
    });
    const r3 = makeSource("33333333-3333-4333-8333-333333333333", {
      questions: [],
      draft: {
        text: composeBundleRowText("Shared note", ""),
      },
    });

    const built = buildBundleReplyEntries([r1, r2, r3]);
    expect(built.ok).toBe(true);
    if (!built.ok) throw new Error("expected ok");
    expect(built.entries.map(({ mail }) => mail.id)).toEqual([r1.mail.id, r2.mail.id, r3.mail.id]);
    expect(built.entries[0]!.reply).toEqual({
      text: "Shared note",
      answers: { "same-id": { picked: ["yes"] } },
      comments: [],
      files: [],
    });
    expect(built.entries[1]!.reply).toEqual({
      text: "Wait for smoke\n\nShared note",
      answers: { "same-id": { picked: ["no"] } },
      comments: [
        {
          id: "c-row2",
          seq: 1,
          text: "Highlight note",
          on: {
            what: "text",
            file: null,
            quote: "Body",
            start: 0,
            end: 4,
            prefix: "",
            suffix: " for",
          },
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

    const built = buildBundleReplyEntries([r1, r2]);
    expect(built).toMatchObject({
      ok: false,
      reason: "empty_row",
      mailId: r2.mail.id,
      rowIndex: 1,
    });
  });

  it("splits shared composer text and per-row notes reversibly from row drafts", () => {
    expect(composeBundleRowText("Shared", "")).toBe("Shared");
    expect(composeBundleRowText("", "Row note")).toBe("Row note");
    expect(composeBundleRowText("Shared", "Row note")).toBe("Row note\n\nShared");

    expect(splitBundleDraftTexts(["Same note", "Same note"])).toEqual({
      shared: "Same note",
      notes: ["", ""],
    });
    expect(splitBundleDraftTexts(["From the phone\n\nFrom here", "From here"])).toEqual({
      shared: "From here",
      notes: ["From the phone", ""],
    });
    expect(splitBundleDraftTexts(["Row 1\n\nPara A\n\nPara B", "Para A\n\nPara B"])).toEqual({
      shared: "Para A\n\nPara B",
      notes: ["Row 1", ""],
    });
    expect(splitBundleDraftTexts(["Row 1\n\n", ""])).toEqual({
      shared: "",
      notes: ["Row 1\n\n", ""],
    });
    expect(stripSharedSuffix("Only the API\n\nGo", "Go")).toBe("Only the API");
    expect(stripSharedSuffix("Go", "Go")).toBe("");
    expect(stripSharedSuffix("Only the API", "")).toBe("Only the API");
    expect(stripSharedSuffix("Note 1\n\n\n\nShared", "\n\nShared")).toBe("Note 1");
    expect(stripSharedSuffix("Edited on phone", "Go")).toBe("Edited on phone");
    expect(draftCarriesSharedText("Go", "")).toBe(true);
    expect(draftCarriesSharedText("Go", "Go")).toBe(true);
    expect(draftCarriesSharedText("Only the API\n\nGo", "Go")).toBe(true);
    expect(draftCarriesSharedText("Stop", "Go")).toBe(false);
    expect(draftCarriesSharedText("", "Go")).toBe(false);
    expect(draftCarriesSharedText("Only the API\nGo", "Go")).toBe(false);
    expect(splitBundleDraftTexts(["Note 1\n\n\nShared", "\nShared"])).toEqual({
      shared: "\nShared",
      notes: ["Note 1", ""],
    });
    expect(splitBundleDraftTexts(["Note 1\n\n\n\nShared", "\n\nShared"])).toEqual({
      shared: "\n\nShared",
      notes: ["Note 1", ""],
    });
    expect(splitBundleDraftTexts(["Note 1\n\n\n\n", "\n\n"])).toEqual({
      shared: "\n\n",
      notes: ["Note 1", ""],
    });
    expect(splitBundleDraftTexts(["Note 1\n\n\n\nShared", "Note 2\n\n\n\nShared"])).toEqual({
      shared: "\n\nShared",
      notes: ["Note 1", "Note 2"],
    });

    expect(
      initialBundleComposerText([
        { text: "Same note", answers: {}, comments: [], files: [] },
        { text: "Same note", answers: {}, comments: [], files: [] },
      ]),
    ).toBe("Same note");
  });

  it("keeps single-row draft text out of the shared composer and preserves it on that row only", () => {
    expect(
      initialBundleComposerText([
        { text: "Ship it, skip the migration", answers: {}, comments: [], files: [] },
        { text: "", answers: {}, comments: [], files: [] },
      ]),
    ).toBe("");
    expect(
      initialBundleComposerText([
        { text: "Note A", answers: {}, comments: [], files: [] },
        { text: "Note B", answers: {}, comments: [], files: [] },
      ]),
    ).toBe("");

    const r1 = makeSource("11111111-1111-4111-8111-111111111111", {
      draft: {
        text: "Ship it, skip the migration",
        answers: { proceed: { picked: ["yes"] } },
      },
    });
    const r2 = makeSource("22222222-2222-4222-8222-222222222222", {
      draft: {
        text: "",
        answers: { proceed: { picked: ["yes"] } },
      },
    });

    const built = buildBundleReplyEntries([r1, r2]);
    expect(built.ok).toBe(true);
    if (!built.ok) throw new Error("expected ok");
    expect(built.entries[0]!.reply.text).toBe("Ship it, skip the migration");
    expect(built.entries[1]!.reply.text).toBe("");
  });

  it("refuses Yes to all when any question is not a plain two-choice Yes/No", () => {
    const threeChoice: OpenMailQuestion = {
      id: "proceed",
      header: "Deploy",
      question: "Deploy now?",
      options: [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
        { label: "Only staging", value: "staging" },
      ],
    };
    const customYesNo: OpenMailQuestion = {
      ...yesNoQuestion("proceed", "Deploy now?"),
      allowCustomAnswer: true,
    };
    const yesMaybe: OpenMailQuestion = {
      id: "proceed",
      header: "Deploy",
      question: "Deploy now?",
      options: [
        { label: "Yes", value: "yes" },
        { label: "Maybe", value: "maybe" },
      ],
    };
    const duplicateYes: OpenMailQuestion = {
      id: "proceed",
      header: "Deploy",
      question: "Deploy now?",
      options: [
        { label: "Yes", value: "yes" },
        { label: "Yes", value: "yes2" },
      ],
    };
    const multiYesNo: OpenMailQuestion = {
      ...yesNoQuestion("proceed", "Deploy now?"),
      multiSelect: true,
    };
    const policyYesNo: OpenMailQuestion = {
      ...yesNoQuestion("policy-rule", "Always allow?"),
      askedBy: "policy_agent",
    };
    const hiddenYesValue: OpenMailQuestion = {
      id: "delete",
      header: "Delete",
      question: "Delete the branch?",
      options: [
        { label: "Delete it", value: "yes" },
        { label: "Keep", value: "no" },
      ],
    };
    const visibleYesCustomValue: OpenMailQuestion = {
      id: "proceed",
      header: "Deploy",
      question: "Deploy now?",
      options: [
        { label: "Yes", value: "approve" },
        { label: "No", value: "reject" },
      ],
    };

    expect(findYesOptionValue(threeChoice)).toBeNull();
    expect(findYesOptionValue(customYesNo)).toBeNull();
    expect(findYesOptionValue(yesMaybe)).toBeNull();
    expect(findYesOptionValue(duplicateYes)).toBeNull();
    expect(findYesOptionValue(multiYesNo)).toBeNull();
    expect(findYesOptionValue(policyYesNo)).toBeNull();
    expect(findYesOptionValue(hiddenYesValue)).toBeNull();
    expect(findYesOptionValue(visibleYesCustomValue)).toBe("approve");
    expect(isSingleInlineRowQuestion([policyYesNo])).toBe(false);

    const r1 = makeSource("11111111-1111-4111-8111-111111111111");
    const rThree = makeSource("22222222-2222-4222-8222-222222222222", {
      questions: [threeChoice],
    });
    const rCustom = makeSource("33333333-3333-4333-8333-333333333333", {
      questions: [customYesNo],
    });
    const rPolicy = makeSource("44444444-4444-4444-8444-444444444444", {
      questions: [yesNoQuestion("proceed", "Deploy API?"), policyYesNo],
    });

    expect(bundleYesAllPlan([r1, rThree])).toBeNull();
    expect(bundleYesAllPlan([r1, rCustom])).toBeNull();
    expect(bundleYesAllPlan([r1, rPolicy])).toBeNull();
  });

  it("detects joined, left, moved-on, and changed rows against a click-time send snapshot", () => {
    const toRow = (source: BundleRowReplySource, usersTurn = true): BundleCurrentRowLike => ({
      summary: { id: source.mail.id, title: source.mail.title },
      detail: source.mail,
      seen: source.lastSeen,
      usersTurn,
      openQuestions: source.openQuestions,
    });

    const r1 = toRow(makeSource("11111111-1111-4111-8111-111111111111", { title: "Deploy API" }));
    const r2 = toRow(makeSource("22222222-2222-4222-8222-222222222222", { title: "Run CI" }));
    const r3 = toRow(makeSource("33333333-3333-4333-8333-333333333333", { title: "Purge cache" }));
    const snapshot = captureBundleSendSnapshot([r1, r2]);

    expect(bundleSnapshotDrift(snapshot, [r1, r2])).toBeNull();
    expect(bundleSnapshotDrift(snapshot, [r1, r2, r3])).toEqual({
      kind: "joined",
      mailId: r3.summary.id,
      title: "Purge cache",
    });
    expect(bundleSnapshotDrift(snapshot, [r1])).toEqual({
      kind: "left",
      mailId: r2.summary.id,
    });

    const [firstMessage, ...restMessages] = r2.detail!.messages;
    const r2Moved = {
      ...r2,
      detail: {
        ...r2.detail!,
        messages: [
          firstMessage,
          ...restMessages,
          {
            id: MailMessageId.make("99999999-9999-4999-8999-999999999999"),
            seq: 2,
            at: "2026-12-26T10:05:00.000Z",
            by: "agent" as const,
            body: "New note",
            files: [],
          },
        ] as const,
      },
    };
    expect(bundleSnapshotDrift(snapshot, [r1, r2Moved])).toEqual({
      kind: "moved_on",
      mailId: r2.summary.id,
      newest: 2,
    });

    expect(bundleSnapshotDrift(snapshot, [r1, { ...r2, usersTurn: false }])).toEqual({
      kind: "changed",
      mailId: r2.summary.id,
      title: "Run CI",
    });
  });

  it("drops offered row actions when an agent question is open or it is not the user's turn", () => {
    const policyQuestion: OpenMailQuestion = {
      ...yesNoQuestion("policy-1", "Always allow?"),
      askedBy: "policy_agent",
    };
    const rWithAction = makeSource("11111111-1111-4111-8111-111111111111", {
      questions: [],
      draft: { text: "" },
    });
    const [firstMsg] = rWithAction.mail.messages;
    const msgWithAction = {
      ...firstMsg,
      actions: [{ id: "approve", label: "Approve" }],
    };
    const mailWithAction: MailDetail = {
      ...rWithAction.mail,
      actions: [{ id: "approve", label: "Approve" }],
      messages: [msgWithAction],
    };

    expect(offeredBundleRowActions(mailWithAction, mailWithAction.messages, [])).toEqual([
      { id: "approve", label: "Approve" },
    ]);
    expect(
      offeredBundleRowActions(mailWithAction, mailWithAction.messages, [policyQuestion]),
    ).toEqual([{ id: "approve", label: "Approve" }]);
    expect(
      offeredBundleRowActions(mailWithAction, mailWithAction.messages, [yesNoQuestion()]),
    ).toEqual([]);
    expect(
      offeredBundleRowActions(
        { status: { state: "closed", outcome: "answered", closedAt: "2026-12-26T10:05:00.000Z" } },
        mailWithAction.messages,
        [],
      ),
    ).toEqual([]);

    const followUpMessages = [
      msgWithAction,
      {
        id: MailMessageId.make("22222222-2222-4222-8222-222222222222"),
        seq: 2,
        at: "2026-12-26T10:05:00.000Z",
        by: "agent" as const,
        body: "Please confirm.",
        questions: [yesNoQuestion()],
        files: [],
      },
    ] as const;
    const built = buildBundleReplyEntries([
      {
        mail: { ...mailWithAction, messages: followUpMessages },
        shownMessages: followUpMessages,
        lastSeen: 2,
        draft: { text: "", answers: { proceed: { picked: ["no"] } }, comments: [], files: [] },
        action: { id: "approve", label: "Approve" },
        openQuestions: [yesNoQuestion()],
      },
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) throw new Error("expected ok");
    expect(built.entries[0]!.reply.action).toBeUndefined();
  });

  it("keeps a route on the remaining bundle or last open mail when the lead leaves without trapping other routes", () => {
    const m1 = makeSummary("11111111-1111-4111-8111-111111111111", {
      queuedAt: "2026-12-26T10:01:00.000Z",
      bundle: { id: "deploy-checks", title: "Deploy checks" },
    });
    const m2 = makeSummary("22222222-2222-4222-8222-222222222222", {
      queuedAt: "2026-12-26T10:02:00.000Z",
      bundle: { id: "deploy-checks", title: "Deploy checks" },
    });
    const m3 = makeSummary("33333333-3333-4333-8333-333333333333", {
      queuedAt: "2026-12-26T10:03:00.000Z",
      bundle: { id: "deploy-checks", title: "Deploy checks" },
    });
    const solo = makeSummary("44444444-4444-4444-8444-444444444444", {
      queuedAt: "2026-12-26T10:04:00.000Z",
    });

    const opened = resolveMailRouteTarget([m1, m2, m3, solo], m1.id);
    expect(opened.target.kind).toBe("bundle");
    expect(opened.target.mailId).toBe(m1.id);
    expect(opened.nextRemembered).toEqual({
      routeMailId: m1.id,
      targetMailId: m1.id,
      bundleId: "deploy-checks",
    });

    const afterLeadLeaves3To2 = resolveMailRouteTarget(
      [m2, m3, solo],
      m1.id,
      opened.nextRemembered,
    );
    expect(afterLeadLeaves3To2.target.kind).toBe("bundle");
    if (afterLeadLeaves3To2.target.kind !== "bundle") throw new Error("expected bundle");
    expect(afterLeadLeaves3To2.target.mailId).toBe(m2.id);
    expect(afterLeadLeaves3To2.target.bundle.mails.map(({ id }) => id)).toEqual([m2.id, m3.id]);
    expect(afterLeadLeaves3To2.nextRemembered).toEqual({
      routeMailId: m1.id,
      targetMailId: m2.id,
      bundleId: "deploy-checks",
    });

    const chainedLeadLeaves2To1 = resolveMailRouteTarget(
      [m3, solo],
      m2.id,
      afterLeadLeaves3To2.nextRemembered,
    );
    expect(chainedLeadLeaves2To1).toEqual({
      target: { kind: "mail", mailId: m3.id },
      nextRemembered: { routeMailId: m2.id, targetMailId: m3.id, bundleId: "deploy-checks" },
    });

    const settledOnLastMail = resolveMailRouteTarget(
      [m3, solo],
      m3.id,
      chainedLeadLeaves2To1.nextRemembered,
    );
    expect(settledOnLastMail).toEqual({
      target: { kind: "mail", mailId: m3.id },
      nextRemembered: null,
    });

    const settled2To2 = resolveMailRouteTarget(
      [m2, m3, solo],
      m2.id,
      afterLeadLeaves3To2.nextRemembered,
    );
    expect(settled2To2.target.kind).toBe("bundle");
    expect(settled2To2.target.mailId).toBe(m2.id);
    expect(settled2To2.nextRemembered).toEqual({
      routeMailId: m2.id,
      targetMailId: m2.id,
      bundleId: "deploy-checks",
    });

    const backToClosedM1 = resolveMailRouteTarget(
      [m2, m3, solo],
      m1.id,
      settled2To2.nextRemembered,
    );
    expect(backToClosedM1).toEqual({
      target: { kind: "mail", mailId: m1.id },
      nextRemembered: null,
    });

    const nonLeadLeaves2To1 = resolveMailRouteTarget([m2, solo], m2.id, settled2To2.nextRemembered);
    expect(nonLeadLeaves2To1).toEqual({
      target: { kind: "mail", mailId: m2.id },
      nextRemembered: null,
    });

    const navigatedElsewhere = resolveMailRouteTarget(
      [m1, m2, solo],
      solo.id,
      opened.nextRemembered,
    );
    expect(navigatedElsewhere).toEqual({
      target: { kind: "mail", mailId: solo.id },
      nextRemembered: null,
    });

    const incomingRemaining = makeSummary("55555555-5555-4555-8555-555555555555", {
      bundle: { id: "deploy-checks", title: "Deploy checks" },
      status: { state: "incoming", waitsFor: "writer" },
    });
    const allLeftOrUnbundleable = resolveMailRouteTarget(
      [incomingRemaining, solo],
      m1.id,
      opened.nextRemembered,
    );
    expect(allLeftOrUnbundleable).toEqual({
      target: { kind: "mail", mailId: m1.id },
      nextRemembered: null,
    });
  });
});
