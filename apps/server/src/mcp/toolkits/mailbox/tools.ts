import {
  ComposerAction,
  EnvironmentId,
  IsoDateTime,
  MailAgentMessage,
  MailBundle,
  MailBundlePlace,
  MailCard,
  MailCardId,
  MailCards,
  MailClosing,
  MailCombinedAnswer,
  MailDelivery,
  MailDocument,
  MailDraft,
  MailFile,
  MailId,
  MailKind,
  MailQuestion,
  MailReply,
  MailStuck,
  MailUserWordsRequest,
  MailWaitingReply,
  MailWithdrawReason,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const questionFields = MailQuestion.fields;
const optionFields = questionFields.options.value.fields;

const askedFields = {
  header: questionFields.header,
  question: questionFields.question,
  options: Schema.Array(
    Schema.Struct({ label: optionFields.label, description: optionFields.description }),
  ),
  multiSelect: questionFields.multiSelect.annotate({
    description: "The user may pick several or none.",
  }),
  allowCustomAnswer: questionFields.allowCustomAnswer.annotate({
    description: "Adds a text field. With `options: []` it must be true.",
  }),
};

const AskedQuestion = Schema.Struct({
  id: questionFields.id,
  ...askedFields,
  predicted: questionFields.predicted.annotate({
    description: "Your guess, by label. The user never sees it before they answer.",
  }),
  card: questionFields.card,
  icon: questionFields.icon,
});

const MailThread = Schema.Struct({
  threadId: Schema.optional(ThreadId).annotate({ description: "Omit for this thread." }),
  environmentId: Schema.optional(EnvironmentId),
});
export type MailThread = typeof MailThread.Type;

const draftFields = MailDraft.fields;
const actionFields = draftFields.actions.schema.value.fields;
const pageFields = MailFile.fields.page.schema.fields;

const body = draftFields.body.annotate({
  description:
    "Markdown. The questions and options show below it. What an option means goes in its `description`, not here.",
});

const cards = Schema.Record(Schema.String, MailCard).check(Schema.isPropertyNames(MailCardId));

const saidParameters = {
  deliverAt: Schema.optional(draftFields.deliverAt.schema).annotate({
    description:
      "ISO time with offset. Send now. The mailbox holds it until then, even if this machine sleeps.",
  }),
  panel: Schema.optional(draftFields.panel.schema).annotate({
    description:
      "Self-contained HTML above this mail's reply. On click window.t3Fill(text) fills plain text, never sends; composer chip links return false and clear its last fill. It starts anew each time the user comes back: with several picks, call t3Fill(text, state) (small JSON) and start from window.t3State. Omit to keep, null to clear.",
  }),
  questions: Schema.optional(Schema.Array(AskedQuestion)),
  combined: Schema.optional(Schema.Array(MailCombinedAnswer)).annotate({
    description: "One click for several questions, such as `Yes to all`: labels by question id.",
  }),
  actions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        ...actionFields,
        says: actionFields.says.annotate({ description: "What it tells you. Omit: the label." }),
      }),
    ),
  ).annotate({ description: "One-click replies beside the questions, such as `Ship it`." }),
  documents: Schema.optional(Schema.Array(MailDocument)).annotate({
    description: "Contents list, Markdown.",
  }),
  cards: Schema.optional(cards).annotate({
    description:
      "`[text](card:id)` or `questions[].card`. Preview required. For exact comments use a preset, not HTML.",
  }),
  files: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          path: TrimmedNonEmptyString,
          name: Schema.optional(MailFile.fields.name),
          caption: MailFile.fields.caption,
          group: Schema.optional(MailFile.fields.group.schema).annotate({
            description: "Its heading.",
          }),
          mobile: Schema.optional(MailFile.fields.mobile.schema).annotate({
            description: "The `name` of the same screen's phone picture.",
          }),
        }),
        Schema.Struct({
          html: Schema.NonEmptyString,
          name: Schema.optional(MailFile.fields.name),
          title: pageFields.title,
          height: pageFields.height,
          group: Schema.optional(MailFile.fields.group.schema),
        }),
      ]),
    ),
  ).annotate({
    description:
      'A screen shown on desktop and phone is one picture: put both in `files` and set `mobile` on the desktop one. Mark HTML parts with `data-comment="<name>"`.',
  }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
};
export type SaidParameters = Schema.Struct.Type<typeof saidParameters>;

const MailSendParameters = Schema.Struct({
  title: draftFields.title,
  body,
  kind: draftFields.kind,
  ...saidParameters,
  about: Schema.optional(Schema.Array(MailThread)).annotate({
    description: "Other threads it is about.",
  }),
  risk: Schema.optional(draftFields.risk.schema).annotate({
    description: "What a bad pick breaks.",
  }),
  amount: Schema.optional(draftFields.amount.schema).annotate({ description: "Money asked for." }),
  userAskedIn: Schema.optional(MailThread).annotate({
    description: "Where the user asked for this. An `update` needs it.",
  }),
});
export type MailSendParameters = typeof MailSendParameters.Type;

const SentMailState = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("queued"),
    stuck: Schema.NullOr(MailStuck.fields.reason),
  }),
  Schema.Struct({
    state: Schema.Literal("scheduled"),
    deliverAt: IsoDateTime,
    atMailbox: Schema.Boolean,
  }),
  Schema.Struct({
    state: Schema.Literal("waiting"),
    deliverAt: IsoDateTime,
    atMailbox: Schema.Literal(true),
  }),
  Schema.Struct({
    state: Schema.Literals([
      "open",
      "answered",
      "quiet",
      "cancelled",
      "delayed",
      "incoming",
      "not_due",
      "accepted",
      "refused",
    ]),
  }),
  Schema.Struct({ state: Schema.Literal("closed"), closing: MailClosing }),
]);

const SentMail = Schema.Struct({
  mailId: MailId,
  title: Schema.String,
  kind: MailKind,
  sentAt: IsoDateTime,
  status: SentMailState,
  mailbox: Schema.optionalKey(Schema.String),
  waitingReply: Schema.optionalKey(
    Schema.Struct({ ...MailWaitingReply.fields, atMailbox: Schema.Boolean, body: Schema.String }),
  ),
  cancelledReplyId: Schema.optionalKey(MailWaitingReply.fields.id),
});

const SentMailMessage = Schema.Union([
  Schema.Struct({
    by: Schema.Literal("agent"),
    seq: Schema.NullOr(MailAgentMessage.fields.seq),
    at: IsoDateTime,
    body: Schema.String,
    questions: Schema.optionalKey(Schema.Array(MailQuestion)),
    combined: Schema.optionalKey(Schema.Array(MailCombinedAnswer)),
    actions: Schema.optionalKey(Schema.Array(ComposerAction)),
    documents: Schema.optionalKey(Schema.Array(MailDocument)),
    cards: Schema.optionalKey(MailCards),
    files: Schema.Array(
      Schema.Struct({ name: MailFile.fields.name, caption: MailFile.fields.caption }),
    ),
  }),
  Schema.Struct({
    by: Schema.Literal("user"),
    at: IsoDateTime,
    reply: Schema.Struct({
      ...MailReply.fields,
      files: Schema.Array(MailFile.fields.name),
    }),
    delivery: MailDelivery,
    bundle: Schema.optionalKey(MailBundlePlace),
  }),
]);

const MailSendTool = Tool.make("t3_mail_send", {
  ...shared,
  description:
    "Mail what they ask to see or be told, must act on or need to know now. One topic per mail. Others wait until actionable. Ask for much at once if related: every open question, a whole gallery, small asks bundled. Prefer options. They see only the mail, so make it stand alone. Something broke? Do the safe part, find the cause, propose the lasting fix. Take back wrong or needless mail with `t3_mail` action `withdraw`. Retry with the same `clientRequestId`.",
  parameters: MailSendParameters,
  success: Schema.Struct({ mail: SentMail, next: Schema.String }),
})
  .annotate(Tool.Title, "Mail the user")
  .annotate(Tool.Destructive, false);

export const MAIL_READ_ACTIONS = ["list", "read"] as const;

const NamedMailId = Schema.String.pipe(Schema.decodeTo(MailId));

const MailTool = Tool.make("t3_mail", {
  ...shared,
  description:
    "This thread's mail. reply: answer questions here. Work first. Only what they asked to see or be told, action or news needed now. No receipt or progress. For later, reply now with `deliverAt` and body alone to bring back open questions. Each reply replaces the waiting one. After Done only a timed reply, `questions` or `actions` brings it back. Put new asks in `questions` with fresh ids. Omit to keep, [] clears. list: newest first. read: `picked: []` means none, missing means blank. withdraw: take back open mail or a closed mail's waiting reply.",
  parameters: Schema.Struct({
    action: Schema.Literals([...MAIL_READ_ACTIONS, "reply", "withdraw"]),
    mailId: Schema.optional(NamedMailId),
    body: Schema.optional(body),
    ...saidParameters,
    reason: Schema.optional(MailWithdrawReason).annotate({
      description: "For `withdraw`: a few words that tell the user why.",
    }),
    cards: Schema.optional(
      Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.decodeTo(cards)),
    ).annotate({ description: "As in `t3_mail_send`." }),
  }),
  success: Schema.Union([
    Schema.Struct({ mails: Schema.Array(SentMail) }),
    Schema.Struct({ mail: SentMail, messages: Schema.Array(SentMailMessage) }),
    Schema.Struct({ mail: SentMail, next: Schema.optionalKey(Schema.String) }),
  ]),
})
  .annotate(Tool.Title, "Answer and manage mail")
  .annotate(Tool.Destructive, true);

const userWordsFields = MailUserWordsRequest.fields;

const MailScreenParameters = Schema.Struct({
  action: Schema.Literals(["admit", "bundle", "return"]),
  question: Schema.optional(Schema.Struct(askedFields)).annotate({
    description: "For `admit`: your own question, for a rule. Its answer reaches only you.",
  }),
  with: Schema.optional(Schema.Array(NamedMailId)).annotate({
    description: "For `bundle`: ids of mails the user has open.",
  }),
  title: Schema.optional(MailBundle.fields.title).annotate({
    description: "For `bundle`: the row's title.",
  }),
  message: Schema.optional(MailBundle.fields.title).annotate({
    description: "For `bundle`: one line under it.",
  }),
  userWords: Schema.optional(userWordsFields.words).annotate({
    description: "For `return`: what the user wrote, word for word.",
  }),
  saidIn: Schema.optional(
    Schema.Struct({
      threadId: userWordsFields.threadId,
      messageId: userWordsFields.messageId,
      environmentId: Schema.optional(EnvironmentId),
    }),
  ).annotate({
    description:
      "For `return`: their message, by `t3_thread_read`'s `sourceThreadId` and `messageId`.",
  }),
  note: Schema.optional(MailBundle.fields.title).annotate({
    description: "For `return`: how those words answer the mail.",
  }),
});
export type MailScreenParameters = typeof MailScreenParameters.Type;

const MailScreenTool = Tool.make("t3_mail_screen", {
  ...shared,
  description:
    "Decide on the mail this side chat was given, once. admit: the user gets it. bundle: they get it in one row with open mails, for small asks on one subject. return: only when the user's own words answer everything it asks. They never see it, and its sender goes on by those words.",
  parameters: MailScreenParameters,
  success: Schema.Struct({ next: Schema.String }),
})
  .annotate(Tool.Title, "Screen a mail")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyWhereMailIsScreened);

export const MailboxToolkit = Toolkit.make(MailSendTool, MailTool, MailScreenTool);
