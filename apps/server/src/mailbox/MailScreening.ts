import {
  type IsoDateTime,
  MAIL_BATCH_MAX,
  MAIL_USER_WORDS_MAX_CHARS,
  type MailboxError,
  MailboxStorageError,
  type MailBundle,
  MailId,
  type MailQuestion,
  type MailReturnedWith,
  mailWriteBackProblem,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ServerSettingsService } from "../serverSettings.ts";
import * as MailCarriers from "./MailCarriers.ts";
import {
  admitted,
  agentMessagesOf,
  isMoney,
  type MailRecord,
  type PolicyQuestion,
  senderKindOf,
} from "./mailRecord.ts";
import { wordsForSender } from "./mailReturnedMessage.ts";
import { incomingOf } from "./mailStanding.ts";
import * as MailStore from "./MailStore.ts";
import { hasWordsOutsideQuotes } from "./userWordsIn.ts";

export class MailNotYoursToScreenError extends Schema.TaggedError<MailNotYoursToScreenError>()(
  "MailNotYoursToScreenError",
  { mailId: MailId, by: ThreadId },
) {
  override get message() {
    return "Only the side chat that was given this mail may decide on it.";
  }
}

export class MailScreenedAlreadyError extends Schema.TaggedError<MailScreenedAlreadyError>()(
  "MailScreenedAlreadyError",
  { mailId: MailId },
) {
  override get message() {
    return "This mail no longer waits for you: it was decided on, the 5 minutes are over, or the user took it up. There is nothing left to do here.";
  }
}

export class MailNotToReturnError extends Schema.TaggedError<MailNotToReturnError>()(
  "MailNotToReturnError",
  { mailId: MailId, problem: Schema.String },
) {
  override get message() {
    return `This mail wasn't returned: ${this.problem} It still waits for you.`;
  }
}

export class MailNotToBundleError extends Schema.TaggedError<MailNotToBundleError>()(
  "MailNotToBundleError",
  { mailId: MailId, problem: Schema.String },
) {
  override get message() {
    return `This mail can't be bundled that way: ${this.problem}. It still waits for you: admit it, or bundle it another way.`;
  }
}

export class MailQuestionRefusedError extends Schema.TaggedError<MailQuestionRefusedError>()(
  "MailQuestionRefusedError",
  { mailId: MailId, problem: Schema.String },
) {
  override get message() {
    return `Your question can't go with this mail. ${this.problem} The mail still waits for you: admit it without a question, or with another one.`;
  }
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export type QuestionOfPolicyAgent = Omit<MailQuestion, "id" | "predicted" | "card" | "icon">;

export interface BundleVerdict extends Omit<MailBundle, "id"> {
  readonly action: "bundle";
  readonly mailIds: ReadonlyArray<MailId>;
}

export interface ReturnVerdict {
  readonly action: "return";
  readonly userWords: string;
  readonly saidIn: MailReturnedWith["saidIn"];
  readonly note?: string;
}

export type MailVerdict =
  | { readonly action: "admit"; readonly question?: QuestionOfPolicyAgent }
  | BundleVerdict
  | ReturnVerdict;

export class MailScreening extends Context.Service<
  MailScreening,
  {
    readonly decide: (input: {
      readonly by: ThreadId;
      readonly mailId: MailId;
      readonly verdict: MailVerdict;
    }) => Effect.Effect<
      void,
      | MailNotYoursToScreenError
      | MailScreenedAlreadyError
      | MailNotToReturnError
      | MailNotToBundleError
      | MailQuestionRefusedError
      | MailboxError
    >;
  }
>()("t3/mailbox/MailScreening") {}

const make = Effect.gen(function* () {
  const store = yield* MailStore.MailStore;
  const carriers = yield* MailCarriers.MailCarriers;
  const settings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;

  const ask = Effect.fn("MailScreening.ask")(function* (
    mailId: MailId,
    asked: QuestionOfPolicyAgent,
  ) {
    const { mailbox } = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) => new MailboxStorageError({ operation: "screening.policyThread", cause }),
      ),
    );
    const askedBy = mailbox.screenerThreadId;
    const question = { ...asked, id: `policy-agent:${yield* random.uuidV4()}` };
    const problem =
      askedBy === null
        ? "No thread is set as the policy agent's, so nobody would get the answer."
        : mailWriteBackProblem([], { questions: [question] });
    if (askedBy === null || problem !== null) {
      return yield* new MailQuestionRefusedError({ mailId, problem: problem ?? "" });
    }
    const policyQuestion: PolicyQuestion = {
      question: { ...question, askedBy: "policy_agent" },
      askedBy,
    };
    yield* store.askForPolicyAgent(mailId, policyQuestion);
    return policyQuestion;
  });

  const bundleWith = Effect.fn("MailScreening.bundleWith")(function* (
    record: MailRecord,
    { mailIds, title, message }: BundleVerdict,
    now: IsoDateTime,
  ) {
    const refused = (problem: string) => new MailNotToBundleError({ mailId: record.id, problem });
    const loaded = (id: MailId) =>
      store
        .load(id, now)
        .pipe(Effect.catchTags({ MailNotFoundError: () => refused(`there is no mail ${id}`) }));
    const others = [...new Set(mailIds)].filter((id) => id !== record.id);
    const named = yield* Effect.forEach(others, loaded);
    if (named.length === 0) return yield* refused("name another mail the user has open");
    const taken = named.find(
      (each) => each.standing.state !== "open" || isMoney(each) || senderKindOf(each) === "t3",
    );
    if (taken !== undefined) {
      return yield* refused(`mail ${taken.id} isn't one of the open mails you were given`);
    }
    const isOutside = (each: MailRecord) => senderKindOf(each) === "external";
    if (named.some((each) => isOutside(each) !== isOutside(record))) {
      return yield* refused(
        "an outside client's mail is never in one bundle with our own threads'",
      );
    }
    const joined = [...new Set(named.flatMap(({ bundle }) => bundle?.id ?? []))];
    const together = yield* store.inBundles(joined);
    const rest = yield* Effect.forEach(
      together.filter((id) => !others.includes(id)),
      loaded,
    );
    const members = [...named, ...rest];
    if (members.length >= MAIL_BATCH_MAX) {
      return yield* refused(`a bundle holds ${MAIL_BATCH_MAX} mails at most`);
    }
    const bundle: MailBundle = {
      id: joined[0] ?? record.id,
      title,
      ...(message === undefined ? {} : { message }),
    };
    yield* Effect.forEach(members, (each) => store.update(each, { bundle }, now), {
      discard: true,
    });
    return bundle;
  });

  const waitingFor = Effect.fn("MailScreening.waitingFor")(function* (
    by: ThreadId,
    mailId: MailId,
    now: IsoDateTime,
  ) {
    const notYours = new MailNotYoursToScreenError({ mailId, by });
    const record = yield* store
      .load(mailId, now)
      .pipe(Effect.catchTags({ MailNotFoundError: () => Effect.fail(notYours) }));
    if (record.screenerThreadId !== by) return yield* notYours;
    if (incomingOf(record.standing)?.waitsFor !== "screener") {
      return yield* new MailScreenedAlreadyError({ mailId });
    }
    return record;
  });

  const letIn = Effect.fn("MailScreening.letIn")(function* (
    by: ThreadId,
    mailId: MailId,
    verdict: Exclude<MailVerdict, ReturnVerdict>,
  ) {
    const now = yield* nowIso;
    const record = yield* waitingFor(by, mailId, now);
    const isWithUser = record.standing.state !== "incoming";
    if (verdict.action === "bundle" && isWithUser) {
      return yield* new MailNotToBundleError({ mailId, problem: "the user has just answered it" });
    }
    if (verdict.action === "admit" && verdict.question !== undefined && isWithUser) {
      const problem = "The user has just answered it.";
      return yield* new MailQuestionRefusedError({ mailId, problem });
    }
    const bundle = verdict.action === "bundle" ? yield* bundleWith(record, verdict, now) : null;
    const policyQuestion =
      verdict.action === "admit" && verdict.question !== undefined
        ? yield* ask(mailId, verdict.question)
        : null;
    yield* store.update({ ...record, policyQuestion }, { ...admitted(record, now), bundle }, now);
    yield* store.event(mailId, "screened", now);
  }, store.change("screening.letIn"));

  const toReturn = Effect.fn("MailScreening.toReturn")(function* (
    by: ThreadId,
    mailId: MailId,
    now: IsoDateTime,
  ) {
    const record = yield* waitingFor(by, mailId, now);
    const admitIt = (why: string) =>
      new MailNotToReturnError({ mailId, problem: `${why} Admit it.` });
    if (senderKindOf(record) === "external") {
      return yield* admitIt("it is from an outside client.");
    }
    if (agentMessagesOf(record).length > 1) {
      return yield* admitIt("its sender has written again since you got it.");
    }
    if (record.standing.state !== "incoming" || (yield* store.wasOpened(mailId))) {
      return yield* admitIt("the user has opened it already.");
    }
    return record;
  });

  const lookUp = Effect.fn("MailScreening.lookUp")(function* (
    mailId: MailId,
    { userWords, saidIn, note }: ReturnVerdict,
  ): Effect.fn.Return<MailReturnedWith, MailNotToReturnError> {
    const { environmentId, threadId, messageId } = saidIn;
    const refused = (problem: string) => new MailNotToReturnError({ mailId, problem });
    const said = yield* carriers
      .to(environmentId)
      .userWords({ threadId, messageId, words: userWords })
      .pipe(
        Effect.mapError(() =>
          refused("the machine that has the user's message can't look it up now. Admit it."),
        ),
      );
    const otherWords = refused(
      "the user's own text in that message doesn't have these words. What they quoted or attached there, and an answer on a question card, doesn't count. Copy their words exactly, or admit it.",
    );
    switch (said.found) {
      case "words": {
        if (!hasWordsOutsideQuotes(said.message, userWords)) return yield* otherWords;
        const { message, threadTitle, at } = said;
        return {
          userWords,
          message,
          at,
          saidIn: { environmentId, threadId, messageId },
          threadTitle,
          machine: yield* carriers.nameOf(environmentId),
          ...(note === undefined ? {} : { note }),
        };
      }
      case "no_message":
        return yield* refused(
          "there is no such message in that thread. Name the message that has the words by the `sourceThreadId` and `messageId` that `t3_thread_read` gives for it, or admit it.",
        );
      case "not_the_users":
        return yield* refused(
          "the user didn't write that message, or it came with a moved or imported thread, where nobody can tell who wrote it. Name one of theirs that has the words, or admit it.",
        );
      case "other_words":
        return yield* otherWords;
      case "too_long":
        return yield* refused(
          `that message of the user's is longer than ${MAIL_USER_WORDS_MAX_CHARS} characters, too long to give its sender whole. Admit it.`,
        );
    }
  });

  const giveBack = Effect.fn("MailScreening.giveBack")(function* (
    by: ThreadId,
    mailId: MailId,
    returnedWith: MailReturnedWith,
  ) {
    const now = yield* nowIso;
    const record = yield* toReturn(by, mailId, now);
    const policyAgentWords = wordsForSender(returnedWith, {
      isLinkedMachine: returnedWith.saidIn.environmentId !== carriers.here,
    });
    const standing = {
      state: "closed",
      outcome: "returned",
      closedAt: now,
      policyAgentWords,
      returnedWith,
    } as const;
    yield* store.update(record, { standing }, now);
    yield* store.event(mailId, "returned", now);
  }, store.change("screening.giveBack"));

  const decide: MailScreening["Service"]["decide"] = Effect.fn("MailScreening.decide")(function* ({
    by,
    mailId,
    verdict,
  }) {
    if (verdict.action !== "return") return yield* letIn(by, mailId, verdict);
    yield* Effect.flatMap(nowIso, (now) => toReturn(by, mailId, now)).pipe(
      store.read("screening.toReturn"),
    );
    yield* giveBack(by, mailId, yield* lookUp(mailId, verdict));
  });

  return MailScreening.of({ decide });
});

export const layer = Layer.effect(MailScreening, make);
