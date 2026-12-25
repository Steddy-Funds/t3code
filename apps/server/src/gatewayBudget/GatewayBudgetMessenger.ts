import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { isLive } from "../talkto/TalkToDeliveries.ts";
import type { GatewayBudgetsOn } from "./GatewayBudgetApi.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";
import * as GatewayBudgetConnection from "./GatewayBudgetConnection.ts";
import * as GatewayBudgetFirstRead from "./GatewayBudgetFirstRead.ts";
import * as GatewayBudgetOpenings from "./GatewayBudgetOpenings.ts";
import { budgetNews, whatIsOpen, type BudgetNews } from "./gatewayBudgetNews.ts";

const READ_EVERY_MS = 60_000;
const ASK_A_READER_KEY_AGAIN_AFTER_MS = 60 * 60 * 1000;

const commandIdOf = (newsId: string) => CommandId.make(`server:gateway-budget:${newsId}`);

export const make = Effect.gen(function* () {
  const connection = yield* GatewayBudgetConnection.GatewayBudgetConnection;
  const client = yield* GatewayBudgetClient.GatewayBudgetClient;
  const firstRead = yield* GatewayBudgetFirstRead.GatewayBudgetFirstRead;
  const openings = yield* GatewayBudgetOpenings.GatewayBudgetOpenings;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const scope = yield* Effect.scope;

  let lookedAtMs: number | null = null;
  let trouble: string | null = null;
  let readerKey: { readonly url: string; readonly key: string; readonly atMs: number } | null =
    null;
  let settled: ReadonlySet<string> = new Set();
  const openBefore = new Map<string, ReadonlySet<string>>();

  const inTrouble = Effect.fnUntraced(function* (reason: string, details: object = {}) {
    if (trouble === reason) return;
    trouble = reason;
    yield* Effect.logWarning("gateway-budget.no-messages", { reason, ...details });
  });

  const outOfTrouble = Effect.suspend(() => {
    if (trouble === null) return Effect.void;
    trouble = null;
    return Effect.logInfo("gateway-budget.messages-again");
  });

  const announceOpenings = Effect.fnUntraced(function* (
    gatewayUrl: string,
    budgets: GatewayBudgetsOn,
  ) {
    for (const provider of budgets.providers) {
      const place = `${gatewayUrl} ${provider.provider}`;
      const before = openBefore.get(place) ?? new Set();
      const now = whatIsOpen(budgets, provider, before);
      openBefore.set(place, now);
      if ([...now].every((reason) => before.has(reason))) continue;
      yield* openings
        .opened({ gatewayUrl, provider: provider.provider })
        .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope, { startImmediately: true }));
    }
  });

  const send = (threadId: ThreadId, news: BudgetNews) =>
    threads.dispatch({
      type: "message.dispatch",
      commandId: commandIdOf(news.id),
      messageId: MessageId.make(`message:gateway-budget:${news.id}`),
      threadId,
      createdBy: "agent",
      creationSource: "server",
      text: news.text,
      attachments: [],
      notification: { source: { kind: "system" }, outcome: "updated", summary: news.summary },
      dispatchMode: { type: "queue_after_active" },
    });

  const isNews = Effect.fnUntraced(function* (news: BudgetNews) {
    if (Option.isSome(yield* receipts.getByCommandId(commandIdOf(news.id)))) return false;
    if (news.onlyAfter === undefined) return true;
    const earlier = yield* receipts.getByCommandId(commandIdOf(news.onlyAfter));
    return Option.isSome(earlier) && earlier.value.status === "accepted";
  });

  const tell = Effect.fn("GatewayBudgetMessenger.tell")(function* (
    threadId: ThreadId,
    all: ReadonlyArray<BudgetNews>,
  ) {
    const done = new Set(all.flatMap(({ id }) => (settled.has(id) ? [id] : [])));
    settled = done;
    for (const news of all) {
      if (done.has(news.id)) continue;
      if (yield* isNews(news)) yield* send(threadId, news);
      done.add(news.id);
    }
  });

  const look = Effect.fn("GatewayBudgetMessenger.look")(function* (nowMs: number) {
    const current = yield* connection.current;
    if (current._tag === "NotConfigured") return;
    if (current._tag !== "Ready") return yield* inTrouble(current._tag);
    if (Option.isNone(current.managingThreadId)) return;
    const threadId = current.managingThreadId.value;
    const thread = yield* threads.getThreadShell(threadId);
    if (!isLive(thread)) return yield* inTrouble("managing_thread_not_here", { threadId });

    const { url } = current.gateway;
    const key = Redacted.value(current.gateway.key);
    if (
      readerKey?.url === url &&
      readerKey.key === key &&
      nowMs - readerKey.atMs < ASK_A_READER_KEY_AGAIN_AFTER_MS
    ) {
      return;
    }
    const budgets = yield* client.status(current.gateway);
    readerKey = null;
    if (!budgets.enabled) return yield* inTrouble("budgets_off");
    if (budgets.you.role !== "manager") {
      readerKey = { url, key, atMs: nowMs };
      return yield* inTrouble("not_a_manager_key");
    }
    yield* announceOpenings(url, budgets);
    const firstReadAt = yield* firstRead.of(url, budgets.now);
    const waitsForTheUser =
      thread.pendingRuntimeRequest !== null || thread.handoff?.state === "departing";
    if (!waitsForTheUser) yield* tell(threadId, budgetNews(budgets, firstReadAt));
    yield* outOfTrouble;
  });

  const poll = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const sinceLastLook = lookedAtMs === null ? READ_EVERY_MS : nowMs - lookedAtMs;
    if (sinceLastLook >= 0 && sinceLastLook < READ_EVERY_MS) return;
    lookedAtMs = nowMs;
    yield* look(nowMs).pipe(
      Effect.catchTags({
        GatewayBudgetUnavailableError: ({ reason }) => inTrouble(reason),
      }),
      Effect.catch((error) => inTrouble("not_sent", { error })),
      Effect.catchDefect((defect) => inTrouble("defect", { defect })),
    );
  });

  return { poll };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { poll } = yield* make;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("gateway-budget", poll);
  }),
);
