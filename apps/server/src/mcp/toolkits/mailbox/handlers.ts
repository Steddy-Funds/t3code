import {
  AuthSessionId,
  type MailDraft,
  type MailDraftFile,
  type MailId,
  type MailThreadRef,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../../config.ts";
import { isHtmlFile } from "../../../htmlRender/HtmlRender.ts";
import * as MailOutbox from "../../../mailbox/MailOutbox.ts";
import { onTheirClock } from "../../../mailbox/mailReplyMessage.ts";
import { mailScreenedIn } from "../../../mailbox/mailScreenerChat.ts";
import * as MailScreening from "../../../mailbox/MailScreening.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { UserClock } from "../../../userClock/UserClock.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  type Caller,
  loadCaller,
  readCaller,
  threadNotFound,
  unavailable,
} from "../../threadAccess.ts";
import { mailFilePath } from "./mailFilePath.ts";
import {
  attachedPage,
  attachedPath,
  checkedDraft,
  checkedSaid,
  deliveryTime,
  given,
} from "./mailToSend.ts";
import { makeSandboxMailFiles } from "./sandboxMailFile.ts";
import {
  MAIL_READ_ACTIONS,
  type MailScreenParameters,
  type MailSendParameters,
  type MailThread,
  MailboxToolkit,
  type SaidParameters,
} from "./tools.ts";

const ANSWER_COMES_HERE =
  "Go on, or end your turn: don't wait or poll. The user's answer comes into this thread as their message.";
const ANSWER_STAYS_THERE = "Read the user's answer with `t3_mail` read.";

const whereTheAnswerGoes = ({ origin }: MailOutbox.MailCaller) =>
  origin === "internal" ? ANSWER_COMES_HERE : ANSWER_STAYS_THERE;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

type OutboxError = {
  [Method in keyof MailOutbox.MailOutbox["Service"]]: Effect.Error<
    ReturnType<MailOutbox.MailOutbox["Service"][Method]>
  >;
}[keyof MailOutbox.MailOutbox["Service"]];

const toFailure = (error: OutboxError) => {
  switch (error._tag) {
    case "MailboxNotAvailableError":
    case "MailboxStorageError":
    case "MailboxUnreachableError":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
    default:
      return invalid(error.message);
  }
};

const toScreeningFailure = (
  error: Effect.Error<ReturnType<MailScreening.MailScreening["Service"]["decide"]>>,
) => {
  switch (error._tag) {
    case "MailNotYoursToScreenError":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "MailScreenedAlreadyError":
    case "MailNotToBundleError":
    case "MailQuestionRefusedError":
    case "MailNotToReturnError":
      return invalid(error.message);
    default:
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const verdictOf = (
  { environmentId }: McpInvocationContext.McpInvocationScope,
  {
    action,
    question,
    userWords,
    saidIn,
    note,
    with: mailIds,
    title,
    message,
  }: MailScreenParameters,
): Effect.Effect<MailScreening.MailVerdict, OrchestratorMcpFailure> => {
  if (action === "admit") {
    return Effect.succeed({ action, ...(question === undefined ? {} : { question }) });
  }
  if (question !== undefined) {
    return Effect.fail(invalid("A `question` goes with `admit` only."));
  }
  if (action === "bundle") {
    return mailIds === undefined || title === undefined
      ? Effect.fail(invalid("Pass `with` and `title` to bundle a mail, or admit it."))
      : Effect.succeed({ action, mailIds, title, ...(message === undefined ? {} : { message }) });
  }
  if (userWords === undefined || saidIn === undefined) {
    return Effect.fail(
      invalid("Pass `userWords` and `saidIn` to return a mail. You have no such words: admit it."),
    );
  }
  return Effect.succeed({
    action,
    userWords,
    saidIn: { ...saidIn, environmentId: saidIn.environmentId ?? environmentId },
    ...(note === undefined ? {} : { note }),
  });
};

const NO_SECOND_MAIL =
  "If an earlier try with this `clientRequestId` got through, `t3_mail` list shows it: don't send it again.";

const mindfulOfRetries =
  (clientRequestId: string | undefined) =>
  <A, R>(built: Effect.Effect<A, OrchestratorMcpFailure, R>) =>
    clientRequestId === undefined
      ? built
      : built.pipe(
          Effect.mapError(
            ({ code, message }) =>
              new OrchestratorMcpFailure({ code, message: `${message} ${NO_SECOND_MAIL}` }),
          ),
        );

const toWriteFailure = (
  asked: SaidParameters["files"],
  passed: MailDraft["files"],
  error: OutboxError,
) => {
  if (error._tag !== "MailFileUnreadableError") return toFailure(error);
  const at = passed?.findIndex((file) => "path" in file && file.path === error.path) ?? -1;
  const named = asked?.[at];
  return invalid(
    named === undefined || !("path" in named)
      ? "Nothing was sent: one of the files couldn't be read."
      : `Nothing was sent: the file \`${named.path}\` couldn't be read.`,
  );
};

const mailCaller = Effect.fnUntraced(function* () {
  const { thread, client } = yield* McpInvocationContext.McpInvocationContext;
  if (thread !== undefined) {
    return { origin: "internal", threadId: thread.threadId } satisfies MailOutbox.MailCaller;
  }
  if (client === undefined || client.linked === true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Mail belongs to the thread that sends it. Use this tool on the thread's own machine.",
    });
  }
  return {
    origin: "external",
    sessionId: AuthSessionId.make(client.sessionId),
    client: client.label,
  } satisfies MailOutbox.MailCaller;
});

const threadRef = Effect.fnUntraced(function* (
  { scope, threads }: Caller,
  named: MailThread,
): Effect.fn.Return<MailThreadRef, OrchestratorMcpFailure> {
  if (named.threadId === undefined && named.environmentId !== undefined) {
    return yield* invalid("Pass `threadId` beside `environmentId`.");
  }
  const threadId = named.threadId ?? scope.thread?.threadId;
  if (threadId === undefined) {
    return yield* invalid("Pass `threadId`: this client isn't running inside a T3 thread.");
  }
  const environmentId = named.environmentId ?? scope.environmentId;
  if (environmentId !== scope.environmentId) return { environmentId, threadId };
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (shell === null || shell.deletedAt !== null) {
    return yield* threadNotFound(
      threads,
      scope,
      threadId,
      `There is no thread \`${threadId}\` here.`,
    );
  }
  return { environmentId, threadId };
});

const summary = ({
  id,
  title,
  kind,
  sentAt,
  status,
  mailboxName,
  waitingReply,
  cancelledReplyId,
}: MailOutbox.SentMail) => ({
  mailId: id,
  title,
  kind,
  sentAt,
  status,
  ...given({ mailbox: mailboxName, waitingReply, cancelledReplyId }),
});

const afterReply = (
  { status, mailboxName }: MailOutbox.SentMail,
  caller: MailOutbox.MailCaller,
  timeZone?: string,
) => {
  switch (status.state) {
    case "quiet":
      return "Added quietly under Answered. They marked this mail Done. If they must act now, ask in `questions`. For news they need now, send a new mail.";
    case "waiting":
      return `The mailbox on ${mailboxName} holds this reply until ${onTheirClock(status.deliverAt, timeZone)}. Say nothing before then.`;
    case "open":
      return `The mail is open in front of the user. ${whereTheAnswerGoes(caller)}`;
    case "queued":
      return status.stuck === "mailbox_too_old"
        ? "Queued here until the mailbox is updated. It cannot take a timed reply yet."
        : "Queued here. The mailbox has not confirmed it yet. T3 will keep trying.";
    case "accepted":
      return "The mailbox took the reply but didn't say whether the mail came back.";
    case "refused":
      return "The mailbox refused the reply. Read the mail before trying again.";
    case "cancelled":
      return "That waiting reply was taken back or replaced.";
    case "delayed":
      return "Added to the mail. It stays delayed until the time the user chose.";
    case "incoming":
    case "not_due":
      return "Added to the mail. It has not reached the user yet.";
    default:
      return whereTheAnswerGoes(caller);
  }
};

const messageOf = (message: MailOutbox.SentMailMessage) => {
  if (message.by === "user") {
    const { by, at, reply, delivery, bundle } = message;
    return {
      by,
      at,
      reply: { ...reply, files: reply.files.map(({ name }) => name) },
      delivery,
      ...given({ bundle }),
    };
  }
  const { by, seq, at, body, questions, combined, actions, documents, cards, files } = message;
  return {
    by,
    seq,
    at,
    body,
    ...given({ questions, combined, actions, documents, cards }),
    files: files.map(({ name, caption }) => ({ name, ...given({ caption }) })),
  };
};

const make = Effect.gen(function* () {
  const outbox = yield* MailOutbox.MailOutbox;
  const screening = yield* MailScreening.MailScreening;
  const projects = yield* ProjectService.ProjectService;
  const clock = yield* UserClock;
  const sandboxFiles = yield* makeSandboxMailFiles;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >();

  const sandboxOf = (scope: Caller["scope"]) =>
    McpInvocationContext.isComputeBound(scope.compute) ? scope.thread?.threadId : undefined;

  const sending = <A, E, R>(caller: Caller, send: Effect.Effect<A, E, R>) => {
    const sandbox = sandboxOf(caller.scope);
    return sandbox === undefined ? send : sandboxFiles.whileCopied(sandbox, send);
  };

  const checkoutOf = Effect.fnUntraced(function* ({ caller }: Caller) {
    if (caller === undefined) return null;
    if (caller.worktreePath !== null) return caller.worktreePath;
    const project = yield* projects.getById(caller.projectId).pipe(Effect.mapError(unavailable));
    return Option.getOrNull(project)?.workspaceRoot ?? null;
  });

  const partsOf = Effect.fnUntraced(function* (
    caller: Caller,
    { questions, combined, actions, documents, cards, panel, files, deliverAt }: SaidParameters,
  ) {
    const sandbox = sandboxOf(caller.scope);
    const needsCheckout =
      (files?.some((file) => "path" in file) ?? false) || (panel != null && "path" in panel);
    const checkout = needsCheckout ? yield* checkoutOf(caller) : null;
    const here = (path: string) =>
      sandbox === undefined
        ? mailFilePath({
            path,
            checkout,
            anywhere: caller.limits.runtimeMode === "full-access",
          }).pipe(Effect.provideContext(context))
        : sandboxFiles.copyHere(sandbox, path);
    const attachFile = Effect.fnUntraced(function* (
      file: NonNullable<SaidParameters["files"]>[number],
    ): Effect.fn.Return<MailDraftFile, OrchestratorMcpFailure> {
      return "html" in file ? attachedPage(file) : attachedPath(file, yield* here(file.path));
    });
    const attached = yield* Effect.forEach(files ?? [], attachFile);
    const parts = given({
      deliverAt: yield* deliveryTime(clock, deliverAt),
      questions,
      combined,
      actions,
      documents,
      cards,
      files: files && attached,
    });
    if (!panel || "html" in panel) return { ...parts, ...given({ panel }) };
    const file = yield* here(panel.path);
    if (!isHtmlFile(sandbox === undefined ? file.path : panel.path)) {
      return yield* invalid("Pass a .html file for the panel, or pass its HTML.");
    }
    return { ...parts, panel: { ...panel, path: file.path } };
  });

  const draftOf = Effect.fnUntraced(function* (caller: Caller, input: MailSendParameters) {
    const { title, body, kind, risk, amount, about, userAskedIn, clientRequestId } = input;
    const { refs, askedIn, parts } = yield* Effect.all({
      refs: Effect.forEach(about ?? [], (named) => threadRef(caller, named)),
      askedIn: userAskedIn === undefined ? Effect.undefined : threadRef(caller, userAskedIn),
      parts: partsOf(caller, input),
    }).pipe(mindfulOfRetries(clientRequestId));
    return yield* checkedDraft({
      title,
      body,
      kind,
      questions: [],
      ...given({ risk, amount, about: about && refs, userAskedIn: askedIn }),
      ...parts,
    });
  });

  const saidOf = Effect.fnUntraced(function* (caller: Caller, body: string, parts: SaidParameters) {
    return yield* checkedSaid({
      body,
      ...(yield* partsOf(caller, parts).pipe(mindfulOfRetries(parts.clientRequestId))),
    });
  });

  const requireMailId = (mailId: MailId | undefined) =>
    mailId === undefined
      ? Effect.fail(invalid("Pass `mailId`. `list` has them."))
      : Effect.succeed(mailId);

  return {
    t3_mail_send: McpToolAccess.writes(
      (input) =>
        Effect.gen(function* () {
          const caller = yield* mailCaller();
          const from = yield* loadCaller();
          const { clientRequestId } = input;
          const sent = yield* sending(
            from,
            draftOf(from, input).pipe(
              Effect.flatMap((draft) =>
                outbox
                  .send({ caller, draft, ...given({ clientRequestId }) })
                  .pipe(
                    Effect.mapError((error) => toWriteFailure(input.files, draft.files, error)),
                  ),
              ),
            ),
          );
          return { mail: summary(sent), next: whereTheAnswerGoes(caller) };
        }),
      { linkedCallers: "allowed" },
    ),
    t3_mail: McpToolAccess.either(
      ({ action }) => MAIL_READ_ACTIONS.some((read) => read === action),
      McpToolAccess.reads(({ action, mailId }) =>
        Effect.gen(function* () {
          yield* readCaller();
          const caller = yield* mailCaller();
          if (action === "list") {
            const mails = yield* outbox.list({ caller }).pipe(Effect.mapError(toFailure));
            return {
              mails: mails.map(summary).toSorted((a, b) => b.sentAt.localeCompare(a.sentAt)),
            };
          }
          const mail = yield* outbox
            .read({ caller, mailId: yield* requireMailId(mailId) })
            .pipe(Effect.mapError(toFailure));
          return { mail: summary(mail), messages: mail.messages.map(messageOf) };
        }),
      ),
      McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const caller = yield* mailCaller();
            const mailId = yield* requireMailId(input.mailId);
            if (input.action === "done") {
              const mail = yield* outbox.done({ caller, mailId }).pipe(Effect.mapError(toFailure));
              return {
                mail: summary(mail),
                next:
                  mail.status.state === "queued"
                    ? "Queued here. The mailbox can't be reached yet; T3 will try closing it again once it's back."
                    : "Closed. The mail moved to Answered; reply later if you have news for the user.",
              };
            }
            if (input.action === "withdraw") {
              const mail = yield* outbox
                .withdraw({ caller, mailId, ...given({ reason: input.reason }) })
                .pipe(Effect.mapError(toFailure));
              return mail.cancelledReplyId === undefined
                ? { mail: summary(mail) }
                : {
                    mail: summary(mail),
                    next:
                      mail.status.state === "closed" && mail.status.closing.outcome === "withdrawn"
                        ? "The mail and its waiting reply were taken back."
                        : "The waiting reply was taken back. The mail stays closed.",
                  };
            }
            const { body, clientRequestId } = input;
            if (body === undefined) return yield* invalid("Pass `body`, what you write back.");
            const from = yield* loadCaller();
            const mail = yield* sending(
              from,
              saidOf(from, body, input).pipe(
                Effect.flatMap((said) =>
                  outbox
                    .reply({
                      caller,
                      mailId,
                      said,
                      waitForMailbox: true,
                      ...given({ clientRequestId }),
                    })
                    .pipe(
                      Effect.mapError((error) => toWriteFailure(input.files, said.files, error)),
                    ),
                ),
              ),
            );
            const next = afterReply(mail, caller, (yield* clock.current)?.timeZone);
            return { mail: summary(mail), next };
          }),
        { linkedCallers: "allowed" },
      ),
    ),
    t3_mail_screen: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const { thread } = scope;
        const mailId = thread === undefined ? null : mailScreenedIn(thread.threadId);
        if (thread === undefined || mailId === null) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only the side chat that was given a mail to screen may use this tool.",
          });
        }
        const verdict = yield* verdictOf(scope, input);
        yield* screening
          .decide({ by: thread.threadId, mailId, verdict })
          .pipe(Effect.mapError(toScreeningFailure));
        return { next: "Done. End your turn." };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof MailboxToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MailboxToolkit, make);
