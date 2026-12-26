import {
  MailboxStorageError,
  type MailUserWordsRequest,
  type MailUserWordsResponse,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isUnsent, isUserMessage } from "../threadRecords/userWords.ts";
import { userWordsIn } from "./userWordsIn.ts";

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

  const find: UserWords["Service"]["find"] = Effect.fn("UserWords.find")(
    function* ({ threadId, messageId, words }) {
      const noMessage = { found: "no_message" } as const;
      const thread = yield* threads.getThreadShell(threadId);
      if (thread === null || thread.deletedAt !== null) return noMessage;
      const message = (yield* threads.getMessagesById(threadId, [messageId])).get(messageId);
      if (message === undefined) return noMessage;
      if (!isUserMessage(message)) return { found: "not_the_users" } as const;
      const { runId } = message;
      if (runId !== null) {
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
        if (runs.some((run) => run.id === runId && isUnsent(run))) return noMessage;
      }
      const said = userWordsIn(message, words);
      if (said === null) return { found: "other_words" } as const;
      return {
        found: "words" as const,
        ...said,
        threadTitle: thread.title,
        at: DateTime.formatIso(message.createdAt),
      };
    },
    Effect.mapError((cause) => new MailboxStorageError({ operation: "userWords.find", cause })),
  );

  return UserWords.of({ find });
});

export const layer = Layer.effect(UserWords, make);
