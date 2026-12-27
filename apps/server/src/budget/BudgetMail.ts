import type {
  EnvironmentId,
  MailDraft,
  ThreadBudget,
  ThreadBudgetSettings,
  ThreadId,
} from "@t3tools/contracts";
import { isStoppedByOwnBudget } from "@t3tools/shared/threadBudgetGoOn";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { MailFromT3, type MailFromT3Ref } from "../mailbox/MailOutbox.ts";
import { OutboxStore } from "../mailbox/OutboxStore.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { UserClock } from "../userClock/UserClock.ts";
import { durationText, mailOffer, mailStopKey } from "./budgetMailAction.ts";
import { alertsStillOn, type BudgetStanding, dueOf } from "./budgetPolicy.ts";
import { usdText } from "./budgetText.ts";
import type { BudgetThread } from "./budgetTree.ts";

const PREFIX = "budget-mail:";

interface Budgeted {
  readonly thread: BudgetThread;
  readonly budget: ThreadBudget;
  readonly isTop: boolean;
  readonly standing: BudgetStanding;
}

const wantedMail = (one: Budgeted, settings: ThreadBudgetSettings) => {
  const { thread, budget, standing } = one;
  if (!one.isTop || thread.isSettled || thread.isArchived || thread.isDeleted) return null;
  const stopped = standing.isOutOfMoney || standing.isOutOfTime;
  if (stopped && budget.goOnTo)
    return {
      ...one,
      stopped,
      money: standing.isOutOfMoney,
      time: standing.isOutOfTime,
      key: `${PREFIX}stop:${mailStopKey(budget)}`,
    };
  const alerts = alertsStillOn(budget.alerts, budget, standing, settings);
  const current = (at: DateTime.Utc | undefined, extended: boolean) =>
    at !== undefined && (!extended || DateTime.isGreaterThanOrEqualTo(at, budget.changedAt));
  const money = current(alerts?.over?.at, budget.wentOnTo.usd !== undefined);
  const time = current(alerts?.late?.at, budget.wentOnTo.at !== undefined);
  if (stopped || (!money && !time)) return null;
  return {
    ...one,
    stopped,
    money,
    time,
    key: `${PREFIX}${budget.id}:${budget.changedAt.epochMilliseconds}:${money ? "over" : ""}:${time ? "late" : ""}`,
  };
};

type WantedMail = NonNullable<ReturnType<typeof wantedMail>>;

const draftOf = Effect.fn("BudgetMail.draftOf")(function* (
  { thread, budget, standing, stopped, money, time }: WantedMail,
  environmentId: EnvironmentId,
  clock: UserClock["Service"],
): Effect.fn.Return<MailDraft> {
  const now = yield* DateTime.now;
  const subject = stopped
    ? money && time
      ? "reached both limits"
      : money
        ? "stopped at its spending limit"
        : "stopped at its time limit"
    : money && time
      ? "is over budget and late"
      : money
        ? "is over budget"
        : "is late";
  const title = thread.title.length > 80 ? thread.title.slice(0, 79).trimEnd() + "…" : thread.title;
  const amount =
    money && budget.usd !== null ? `${usdText(standing.usedUsd)} of ${usdText(budget.usd)}` : null;
  const due = time && dueOf(budget);
  const sentences: string[] = [];
  if (money && budget.usd !== null)
    sentences.push(
      `The thread used ${usdText(standing.usedUsd)} of its ${usdText(budget.usd)} budget.`,
    );
  if (due) {
    const lateMinutes = Math.round((now.epochMilliseconds - due.epochMilliseconds) / 60_000);
    if (!stopped)
      sentences.push(
        `${amount ? "It" : "The thread"} is ${lateMinutes > 0 ? durationText(lateMinutes) : "less than a minute"} late.`,
      );
    const user = yield* clock.current;
    const said = yield* clock.say(due);
    const dueTime =
      user && said.endsWith(` ${user.timeZone}`)
        ? said.slice(0, -(user.timeZone.length + 1))
        : said;
    sentences.push(`${sentences.length ? "It" : "The thread"} was due at ${dueTime}.`);
  }
  const offer = stopped ? mailOffer(budget, now) : null;
  if (offer) sentences.push("It’s waiting for you.", offer.explanation);
  else
    sentences.push(
      standing.stopUsd === null
        ? "It’s still working."
        : `It’s still working and stops at ${usdText(standing.stopUsd)}.`,
    );
  return {
    title: `“${title}” ${subject}`,
    kind: money ? "money" : stopped ? "decision" : "reminder",
    ...(amount && { amount }),
    about: [{ environmentId, threadId: thread.id }],
    body: sentences.join(" "),
    questions: [],
    ...(offer && { actions: [offer.action] }),
  };
});

export const makeBudgetMail = Effect.gen(function* () {
  const mail = Option.getOrNull(yield* Effect.serviceOption(MailFromT3));
  const store = Option.getOrNull(yield* Effect.serviceOption(OutboxStore));
  const orchestrator = yield* OrchestratorV2;
  const clock = yield* UserClock;
  const here = yield* (yield* ServerEnvironment).getEnvironmentId;
  const sending = yield* FiberSet.make();
  let latest = new Map<ThreadId, WantedMail>();
  let comparing = false;
  const active = new Set<ThreadId>();
  const closed = new Map<ThreadId, string>();

  const nextKey = Effect.fn("BudgetMail.nextKey")(function* (
    outbox: OutboxStore["Service"],
    wanted: WantedMail,
  ) {
    const threadId = wanted.thread.id;
    let key = wanted.key;
    let afterReply = false;
    while (true) {
      const request = yield* outbox.requestOf({ origin: "t3", threadId }, key);
      if (!request) return { key, afterReply };
      const sent = yield* outbox.mail(request.mailId);
      if (sent?.closing?.outcome === "withdrawn") {
        afterReply = false;
        key = `${wanted.key}:after:${sent.id}`;
        continue;
      }
      if (sent?.closing || !wanted.stopped) return "closed" as const;
      if (wanted.thread.hasTurn) return null;
      const said = yield* outbox.said(request.mailId);
      const answer = said.findLast((entry) => entry.by === "user");
      if (answer?.arrival?.reached !== "thread") return null;
      const { text, comments, files } = answer.message.reply;
      if (!text.trim() && !comments.length && !files.length) return null;
      afterReply = true;
      key = `${wanted.key}:after:${request.mailId}`;
    }
  });

  const matches = (ref: MailFromT3Ref, wanted: WantedMail | undefined) =>
    wanted && (ref.key === wanted.key || ref.key.startsWith(`${wanted.key}:after:`));

  const reconcile = Effect.fn("BudgetMail.reconcile")(function* (
    threadId: ThreadId,
    open: ReadonlyArray<MailFromT3Ref>,
    wanted: WantedMail | undefined,
  ) {
    if (!mail) return;
    const stale = open.filter((ref) => !matches(ref, wanted));
    for (const ref of stale) yield* mail.withdraw(ref);
    if (!wanted || open.some((ref) => matches(ref, wanted))) return;
    if (
      stale.length &&
      (yield* mail.open).some((ref) => ref.threadId === threadId && ref.key.startsWith(PREFIX))
    )
      return;
    const next = store
      ? yield* nextKey(store, wanted).pipe(store.read("budgetMail.nextKey"))
      : { key: wanted.key, afterReply: false };
    if (!next) return;
    if (next === "closed") {
      closed.set(threadId, wanted.key);
      return;
    }
    const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
      runStatuses: next.afterReply ? ["preparing", "starting", "running", "waiting", "queued"] : [],
    });
    if (runs.some((run) => run.status !== "queued" || !run.queueHeld)) return;
    const budget = thread.budget;
    if (
      !budget ||
      thread.deletedAt ||
      thread.archivedAt ||
      thread.settledOverride === "settled" ||
      budget.id !== wanted.budget.id ||
      !DateTime.Equivalence(budget.changedAt, wanted.budget.changedAt)
    )
      return;
    if (
      wanted.stopped &&
      (!isStoppedByOwnBudget(thread, budget) || mailStopKey(budget) !== mailStopKey(wanted.budget))
    )
      return;
    const draft = yield* draftOf({ ...wanted, budget }, here, clock);
    yield* mail.send({ threadId, key: next.key, draft });
  });

  const reconcileLatest = Effect.fn("BudgetMail.reconcileLatest")(function* (
    threadId: ThreadId,
    initial: ReadonlyArray<MailFromT3Ref>,
  ) {
    if (!mail) return;
    let open = initial;
    while (true) {
      const snapshot = latest;
      yield* reconcile(threadId, open, snapshot.get(threadId)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread-budget.mail-waits", { threadId, cause }),
        ),
      );
      if (snapshot === latest) return;
      open = (yield* mail.open).filter(
        (ref) => ref.threadId === threadId && ref.key.startsWith(PREFIX),
      );
    }
  });

  const compare = Effect.fn("BudgetMail.compare")(function* () {
    if (!mail) return;
    while (true) {
      const snapshot = latest;
      const busy = new Set(active);
      const open = Map.groupBy(
        (yield* mail.open).filter((ref) => ref.threadId !== null && ref.key.startsWith(PREFIX)),
        (ref) => ref.threadId!,
      );
      if (snapshot !== latest) continue;
      for (const id of new Set([...open.keys(), ...snapshot.keys()])) {
        if (busy.has(id)) continue;
        const refs = open.get(id) ?? [];
        if (!refs.length && closed.has(id) && closed.get(id) === snapshot.get(id)?.key) continue;
        if (refs.length === 1 && matches(refs[0]!, snapshot.get(id))) continue;
        active.add(id);
        yield* reconcileLatest(id, refs).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread-budget.mail-unavailable", { cause }),
          ),
          Effect.ensuring(Effect.sync(() => active.delete(id))),
          FiberSet.run(sending),
        );
      }
      if (snapshot === latest) return;
    }
  });

  const sync = Effect.fn("BudgetMail.sync")(function* (
    all: ReadonlyArray<Budgeted>,
    settings?: ThreadBudgetSettings,
  ) {
    if (!mail) return;
    const wanted = new Map<ThreadId, WantedMail>();
    if (settings)
      for (const one of all) {
        const mailForThread = wantedMail(one, settings);
        if (mailForThread) wanted.set(one.thread.id, mailForThread);
      }
    latest = wanted;
    for (const [id, key] of closed) if (wanted.get(id)?.key !== key) closed.delete(id);
    if (comparing) return;
    comparing = true;
    yield* compare().pipe(
      Effect.catchCause((cause) => Effect.logWarning("thread-budget.mail-unavailable", { cause })),
      Effect.ensuring(
        Effect.sync(() => {
          comparing = false;
        }),
      ),
      FiberSet.run(sending),
    );
  });
  return { enabled: mail !== null, sync, drain: FiberSet.awaitEmpty(sending) };
});
