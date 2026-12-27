import {
  MAIL_USER_WORDS_MAX_CHARS,
  MAIL_USER_WORDS_TITLE_MAX_CHARS,
  MailboxStorageError,
  type MailUserWordsRequest,
  type MailUserWordsResponse,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isUnsent } from "../threadRecords/userWords.ts";
import { isTheUsersOwn, userWroteWordsIn, wholeMessage } from "./userWordsIn.ts";

export class UserWords extends Context.Service<
  UserWords,
  {
    readonly find: (
      input: MailUserWordsRequest,
    ) => Effect.Effect<MailUserWordsResponse, MailboxStorageError>;
  }
>()("t3/mailbox/UserWords") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const identities = yield* IdentityRoster.IdentityRoster;

  const find: UserWords["Service"]["find"] = Effect.fn("UserWords.find")(
    function* ({ threadId, messageId, words }) {
      const noMessage = { found: "no_message" } as const;
      const thread = yield* threads.getThreadShell(threadId);
      if (thread === null || thread.deletedAt !== null) return noMessage;
      const message = (yield* threads.getMessagesById(threadId, [messageId])).get(messageId);
      if (message === undefined) return noMessage;
      const { runId } = message;
      const isImported = runId === null;
      if (isImported || !isTheUsersOwn(message, yield* identities.current))
        return { found: "not_the_users" } as const;
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      if (runs.some((run) => run.id === runId && isUnsent(run))) return noMessage;
      if (!userWroteWordsIn(message, words)) return { found: "other_words" } as const;
      const whole = wholeMessage(message);
      if (whole.length > MAIL_USER_WORDS_MAX_CHARS) return { found: "too_long" } as const;
      return {
        found: "words" as const,
        message: whole,
        threadTitle: thread.title.slice(0, MAIL_USER_WORDS_TITLE_MAX_CHARS).toWellFormed(),
        at: DateTime.formatIso(message.createdAt),
      };
    },
    Effect.mapError((cause) => new MailboxStorageError({ operation: "userWords.find", cause })),
  );

  return UserWords.of({ find });
});

export const layer = Layer.effect(UserWords, make);
