import {
  ComposerAction,
  EnvironmentId,
  IsoDateTime,
  MailClosing,
  MailCombinedAnswer,
  MailDelivery,
  MailDraft,
  MailFile,
  MailId,
  MailKind,
  MailQuestion,
  MailReply,
  MailStuck,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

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

const AskedQuestion = Schema.Struct({
  id: questionFields.id,
  header: questionFields.header,
  question: questionFields.question,
  options: Schema.Array(
    Schema.Struct({ label: optionFields.label, description: optionFields.description }),
  ),
  multiSelect: questionFields.multiSelect.annotate({
    description: "The user may pick several, or none.",
  }),
  allowCustomAnswer: questionFields.allowCustomAnswer.annotate({
    description: "Adds a text field. Without `options` it must be true.",
  }),
  predicted: questionFields.predicted.annotate({
    description: "Your guess, by label. The user never sees it before they answer.",
  }),
});

const MailThread = Schema.Struct({
  threadId: Schema.optional(ThreadId).annotate({ description: "Omit for this thread." }),
  environmentId: Schema.optional(EnvironmentId),
});
export type MailThread = typeof MailThread.Type;

const draftFields = MailDraft.fields;
const actionFields = draftFields.actions.schema.value.fields;

const saidParameters = {
  questions: Schema.optional(Schema.Array(AskedQuestion)),
  combined: Schema.optional(Schema.Array(MailCombinedAnswer)).annotate({
    description:
      "One click that answers several questions, such as `Yes to all`: option labels by question id.",
  }),
  actions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        ...actionFields,
        says: actionFields.says.annotate({ description: "What you then read. Omit: the label." }),
      }),
    ),
  ).annotate({ description: "One-click replies, such as `Ship it`, for what no question asks." }),
  files: Schema.optional(
    Schema.Array(
      Schema.Struct({
        path: TrimmedNonEmptyString,
        name: Schema.optional(MailFile.fields.name),
        caption: MailFile.fields.caption,
        group: Schema.optional(MailFile.fields.group.schema).annotate({
          description: "Heading it stands under.",
        }),
      }),
    ),
  ).annotate({ description: "Pictures and other files of any size." }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
};
export type SaidParameters = Schema.Struct.Type<typeof saidParameters>;

const MailSendParameters = Schema.Struct({
  title: draftFields.title,
  body: draftFields.body.annotate({ description: "Markdown." }),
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
    description: "The thread where the user asked for this. An `update` is refused without it.",
  }),
  deliverAt: Schema.optional(draftFields.deliverAt.schema).annotate({
    description:
      "ISO time with offset. For a time this machine may sleep through, send it now with this.",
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
  Schema.Struct({ state: Schema.Literals(["open", "answered"]) }),
  Schema.Struct({ state: Schema.Literal("closed"), closing: MailClosing }),
]);

const SentMail = Schema.Struct({
  mailId: MailId,
  title: Schema.String,
  kind: MailKind,
  sentAt: IsoDateTime,
  status: SentMailState,
});

const SentMailMessage = Schema.Union([
  Schema.Struct({
    by: Schema.Literal("agent"),
    at: IsoDateTime,
    body: Schema.String,
    questions: Schema.optionalKey(Schema.Array(MailQuestion)),
    combined: Schema.optionalKey(Schema.Array(MailCombinedAnswer)),
    actions: Schema.optionalKey(Schema.Array(ComposerAction)),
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
  }),
]);

const MailSendTool = Tool.make("t3_mail_send", {
  ...shared,
  description:
    "Mail the user what needs them: a decision, money, pictures to review, something that broke, a reminder they asked for. They read the mail, not this thread, so it must stand on its own. Ask for much at once: every open question, a whole gallery. Never mail one small ask, bundle several. Something broke: first do the safe part, find the cause and propose the lasting fix. Prefer options, one click each, to typing. Retry with the same `clientRequestId`.",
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
    "The mail this thread sent the user. reply: write back in it. Answer the user there and not only in this thread: they read the mail. `questions`, `combined` and `actions` stay as they were when omitted, `[]` takes them away. list: newest first. read: one with the user's answers: `picked: []` means none of the options, no entry means left blank. withdraw: one that no longer needs the user.",
  parameters: Schema.Struct({
    action: Schema.Literals([...MAIL_READ_ACTIONS, "reply", "withdraw"]),
    mailId: Schema.optional(NamedMailId),
    body: Schema.optional(draftFields.body),
    ...saidParameters,
  }),
  success: Schema.Union([
    Schema.Struct({ mails: Schema.Array(SentMail) }),
    Schema.Struct({ mail: SentMail, messages: Schema.Array(SentMailMessage) }),
    Schema.Struct({ mail: SentMail, next: Schema.optionalKey(Schema.String) }),
  ]),
})
  .annotate(Tool.Title, "Answer and manage mail")
  .annotate(Tool.Destructive, true);

export const MailboxToolkit = Toolkit.make(MailSendTool, MailTool);
