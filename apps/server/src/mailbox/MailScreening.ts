import {
  type IsoDateTime,
  MAIL_BATCH_MAX,
  type MailboxError,
  MailboxStorageError,
  type MailBundle,
  MailId,
  type MailQuestion,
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
import { admitted, type MailRecord, type PolicyQuestion, senderKindOf } from "./mailRecord.ts";
import { incomingOf } from "./mailStanding.ts";
import * as MailStore from "./MailStore.ts";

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

export class MailWithUserError extends Schema.TaggedError<MailWithUserError>()(
  "MailWithUserError",
  { mailId: MailId },
) {
  override get message() {
    return "The user has opened this mail already, so it can't be returned. Admit it.";
  }
}

export class MailNotToBundleError extends Schema.TaggedError<MailNotToBundleError>()(
  "MailNotToBundleError",
  { mailId: MailId, problem: Schema.String },
) {
  override get message() {
    return `This mail can't be bundled that way: ${this.problem}. It still waits for you: bundle it with other mails, or admit it.`;
  }
}

export class MailQuestionRefusedError extends Schema.TaggedError<MailQuestionRefusedError>()(
  "MailQuestionRefusedError",
  { mailId: MailId, problem: Schema.String },
) {
  override get message() {
    return `Your question can't go with this mail. ${this.problem} The mail still waits for you.`;
  }
}

export type QuestionOfPolicyAgent = Omit<MailQuestion, "id" | "predicted" | "card" | "icon">;

export interface BundleVerdict extends Omit<MailBundle, "id"> {
  readonly action: "bundle";
  readonly mailIds: ReadonlyArray<MailId>;
}

export type MailVerdict =
  | { readonly action: "admit"; readonly question?: QuestionOfPolicyAgent }
  | BundleVerdict
  | { readonly action: "return"; readonly policyAgentWords: string };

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
      | MailWithUserError
      | MailNotToBundleError
      | MailQuestionRefusedError
      | MailboxError
    >;
  }
>()("t3/mailbox/MailScreening") {}

const make = Effect.gen(function* () {
  const store = yield* MailStore.MailStore;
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
      (each) =>
        each.standing.state !== "open" ||
        each.envelope.draft.kind === "money" ||
        senderKindOf(each) === "t3",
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

  const decide: MailScreening["Service"]["decide"] = Effect.fn("MailScreening.decide")(function* ({
    by,
    mailId,
    verdict,
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const notYours = new MailNotYoursToScreenError({ mailId, by });
    const record = yield* store
      .load(mailId, now)
      .pipe(Effect.catchTags({ MailNotFoundError: () => Effect.fail(notYours) }));
    if (record.screenerThreadId !== by) return yield* notYours;
    if (incomingOf(record.standing)?.waitsFor !== "screener") {
      return yield* new MailScreenedAlreadyError({ mailId });
    }
    if (verdict.action !== "return") {
      const bundle = verdict.action === "bundle" ? yield* bundleWith(record, verdict, now) : null;
      const policyQuestion =
        verdict.action === "admit" && verdict.question !== undefined
          ? yield* ask(mailId, verdict.question)
          : null;
      yield* store.update({ ...record, policyQuestion }, { ...admitted(record, now), bundle }, now);
      yield* store.event(mailId, "screened", now);
      return;
    }
    if (record.standing.state !== "incoming" || (yield* store.wasOpened(mailId))) {
      return yield* new MailWithUserError({ mailId });
    }
    const { policyAgentWords } = verdict;
    yield* store.update(
      record,
      { standing: { state: "closed", outcome: "returned", closedAt: now, policyAgentWords } },
      now,
    );
    yield* store.event(mailId, "returned", now);
  }, store.change("screening.decide"));

  return MailScreening.of({ decide });
});

export const layer = Layer.effect(MailScreening, make);
