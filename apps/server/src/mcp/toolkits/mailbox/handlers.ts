import {
  AuthSessionId,
  MailDraft,
  type MailId,
  MailSaidDraft,
  type MailThreadRef,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as SchemaIssue from "effect/SchemaIssue";

import * as ServerConfig from "../../../config.ts";
import * as MailOutbox from "../../../mailbox/MailOutbox.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, loadCaller, threadNotFound, unavailable } from "../../threadAccess.ts";
import { mailFilePath } from "./mailFilePath.ts";
import { makeSandboxMailFiles } from "./sandboxMailFile.ts";
import {
  MAIL_READ_ACTIONS,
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
  return { environmentId, threadId, title: shell.title };
});

const issueText = SchemaIssue.makeFormatterDefault();

const refusal = (issue: SchemaIssue.Issue) => invalid(`Nothing was sent. ${issueText(issue)}`);

type Given<Fields> = { [Key in keyof Fields]?: Exclude<Fields[Key], undefined> };

const given = <Fields extends object>(fields: Fields) =>
  Record.filter({ ...fields }, Predicate.isNotUndefined) as Given<Fields>;

const summary = ({ id, title, kind, sentAt, status }: MailOutbox.SentMail) => ({
  mailId: id,
  title,
  kind,
  sentAt,
  status,
});

const messageOf = (message: MailOutbox.SentMailMessage) => {
  if (message.by === "user") {
    const { by, at, reply, delivery } = message;
    return { by, at, reply: { ...reply, files: reply.files.map(({ name }) => name) }, delivery };
  }
  const { by, at, body, questions, combined, actions, files } = message;
  return {
    by,
    at,
    body,
    ...given({ questions, combined, actions }),
    files: files.map(({ name, caption }) => ({ name, ...given({ caption }) })),
  };
};

const make = Effect.gen(function* () {
  const outbox = yield* MailOutbox.MailOutbox;
  const projects = yield* ProjectService.ProjectService;
  const sandboxFiles = yield* makeSandboxMailFiles;
  const context = yield* Effect.context<Path.Path | ServerConfig.ServerConfig>();

  const sandboxOf = ({ scope }: Pick<Caller, "scope">) =>
    McpInvocationContext.isComputeBound(scope.compute) ? scope.thread?.threadId : undefined;

  const sending = <A, E, R>(caller: Caller, send: Effect.Effect<A, E, R>) => {
    const sandbox = sandboxOf(caller);
    return sandbox === undefined ? send : sandboxFiles.whileCopied(sandbox, send);
  };

  const withoutSavedValues = <A>(scope: Caller["scope"], said: A) => {
    const sandbox = sandboxOf({ scope });
    return sandbox === undefined
      ? Effect.succeed(said)
      : sandboxFiles.withoutSavedValues(sandbox, said).pipe(Effect.mapError(unavailable));
  };

  const checkoutOf = Effect.fnUntraced(function* ({ caller }: Caller) {
    if (caller === undefined) return null;
    if (caller.worktreePath !== null) return caller.worktreePath;
    const project = yield* projects.getById(caller.projectId).pipe(Effect.mapError(unavailable));
    return Option.getOrNull(project)?.workspaceRoot ?? null;
  });

  const partsOf = Effect.fnUntraced(function* (
    caller: Caller,
    { questions, combined, actions, files }: SaidParameters,
  ) {
    const sandbox = sandboxOf(caller);
    const checkout = files === undefined ? null : yield* checkoutOf(caller);
    const here = (path: string) =>
      sandbox === undefined
        ? mailFilePath({
            path,
            checkout,
            anywhere: caller.limits.runtimeMode === "full-access",
          }).pipe(Effect.provideContext(context))
        : sandboxFiles.copyHere(sandbox, path);
    const attached = yield* Effect.forEach(files ?? [], ({ path, name, caption, group }) =>
      Effect.map(here(path), (file) => ({
        path: file.path,
        ...given({ name: name ?? file.name, caption, group }),
      })),
    );
    return given({ questions, combined, actions, files: files && attached });
  });

  const draftOf = Effect.fnUntraced(function* (caller: Caller, input: MailSendParameters) {
    const { title, body, kind, risk, amount, deliverAt, about, userAskedIn } = input;
    const refs = yield* Effect.forEach(about ?? [], (named) => threadRef(caller, named));
    const askedIn = userAskedIn === undefined ? undefined : yield* threadRef(caller, userAskedIn);
    const draft = {
      title,
      body,
      kind,
      questions: [],
      ...given({ risk, amount, deliverAt, about: about && refs, userAskedIn: askedIn }),
      ...(yield* partsOf(caller, input)),
    };
    return yield* MailDraft.makeEffect(yield* withoutSavedValues(caller.scope, draft)).pipe(
      Effect.mapError(refusal),
    );
  });

  const saidOf = Effect.fnUntraced(function* (caller: Caller, body: string, parts: SaidParameters) {
    const said = { body, ...(yield* partsOf(caller, parts)) };
    return yield* MailSaidDraft.makeEffect(yield* withoutSavedValues(caller.scope, said)).pipe(
      Effect.mapError(refusal),
    );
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
                  .pipe(Effect.mapError(toFailure)),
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
          const caller = yield* mailCaller();
          const scope = yield* McpInvocationContext.McpInvocationContext;
          if (action === "list") {
            const mails = yield* outbox.list({ caller }).pipe(Effect.mapError(toFailure));
            return yield* withoutSavedValues(scope, {
              mails: mails.map(summary).toSorted((a, b) => b.sentAt.localeCompare(a.sentAt)),
            });
          }
          const mail = yield* outbox
            .read({ caller, mailId: yield* requireMailId(mailId) })
            .pipe(Effect.mapError(toFailure));
          return yield* withoutSavedValues(scope, {
            mail: summary(mail),
            messages: mail.messages.map(messageOf),
          });
        }),
      ),
      McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const caller = yield* mailCaller();
            const mailId = yield* requireMailId(input.mailId);
            if (input.action === "withdraw") {
              const mail = yield* outbox
                .withdraw({ caller, mailId })
                .pipe(Effect.mapError(toFailure));
              return { mail: summary(mail) };
            }
            const { body, clientRequestId } = input;
            if (body === undefined) return yield* invalid("Pass `body`, what you write back.");
            const from = yield* loadCaller();
            const mail = yield* sending(
              from,
              saidOf(from, body, input).pipe(
                Effect.flatMap((said) =>
                  outbox
                    .reply({ caller, mailId, said, ...given({ clientRequestId }) })
                    .pipe(Effect.mapError(toFailure)),
                ),
              ),
            );
            return { mail: summary(mail), next: whereTheAnswerGoes(caller) };
          }),
        { linkedCallers: "allowed" },
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof MailboxToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MailboxToolkit, make);
