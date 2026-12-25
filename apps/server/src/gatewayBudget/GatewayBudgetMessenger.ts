import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { isLive } from "../talkto/TalkToDeliveries.ts";
import type { GatewayBudgetsOn } from "./GatewayBudgetApi.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";
import * as GatewayBudgetConnection from "./GatewayBudgetConnection.ts";
import * as GatewayBudgetFirstRead from "./GatewayBudgetFirstRead.ts";
import * as GatewayBudgetOpenings from "./GatewayBudgetOpenings.ts";
import {
  budgetNews,
  isToldIn,
  leftStoppedNews,
  whatIsOpen,
  type BudgetNews,
  type LeftStoppedThread,
} from "./gatewayBudgetNews.ts";
import * as GatewayLoginsState from "./GatewayLoginsState.ts";

const READ_EVERY_MS = 60_000;
const ASK_A_READER_KEY_AGAIN_AFTER_MS = 60 * 60 * 1000;
const LONGEST_WAIT_TO_RETRY_MS = 60 * 60 * 1000;

const commandIdOf = (newsId: string, rejections: number) =>
  CommandId.make(
    `server:gateway-budget:${newsId}${rejections === 0 ? "" : `:retry-${rejections}`}`,
  );

const waitToRetryMs = (rejections: number) =>
  Math.min(READ_EVERY_MS * 2 ** (rejections - 1), LONGEST_WAIT_TO_RETRY_MS);

const withoutKey = (news: BudgetNews, key: string): BudgetNews => ({
  ...news,
  summary: news.summary.replaceAll(key, "[key]"),
  text: news.text.replaceAll(key, "[key]"),
});

export const make = Effect.gen(function* () {
  const connection = yield* GatewayBudgetConnection.GatewayBudgetConnection;
  const client = yield* GatewayBudgetClient.GatewayBudgetClient;
  const firstRead = yield* GatewayBudgetFirstRead.GatewayBudgetFirstRead;
  const openings = yield* GatewayBudgetOpenings.GatewayBudgetOpenings;
  const logins = yield* GatewayLoginsState.GatewayLoginsState;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const scope = yield* Effect.scope;

  let lookedAtMs: number | null = null;
  let trouble: string | null = null;
  let readerKey: { readonly url: string; readonly key: string; readonly atMs: number } | null =
    null;
  let settled: ReadonlySet<string> = new Set();
  const toldStops = new Set<RunId>();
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

  const send = (threadId: ThreadId, commandId: CommandId, news: BudgetNews) =>
    threads.dispatch({
      type: "message.dispatch",
      commandId,
      messageId: MessageId.make(`message:gateway-budget:${news.id}`),
      threadId,
      createdBy: "agent",
      creationSource: "server",
      text: news.text,
      attachments: [],
      notification: { source: { kind: "system" }, outcome: "updated", summary: news.summary },
      dispatchMode: { type: "queue_after_active" },
    });

  const deliveryOf = Effect.fnUntraced(function* (newsId: string) {
    let retryAtMs = 0;
    for (let rejections = 0; ; rejections++) {
      const commandId = commandIdOf(newsId, rejections);
      const receipt = yield* receipts.getByCommandId(commandId);
      if (Option.isNone(receipt)) return { isTold: false, commandId, retryAtMs };
      if (receipt.value.status === "accepted") return { isTold: true, commandId, retryAtMs };
      retryAtMs = receipt.value.acceptedAt.epochMilliseconds + waitToRetryMs(rejections + 1);
    }
  });

  const tell = Effect.fn("GatewayBudgetMessenger.tell")(function* (
    threadId: ThreadId,
    all: ReadonlyArray<BudgetNews>,
    key: string,
    nowMs: number,
  ) {
    const done = new Set(all.flatMap(({ id }) => (settled.has(id) ? [id] : [])));
    settled = done;
    let isAllTold = true;
    for (const news of all) {
      if (done.has(news.id)) continue;
      const delivery = yield* deliveryOf(news.id);
      if (!delivery.isTold) {
        if (delivery.retryAtMs > nowMs) {
          isAllTold = false;
          continue;
        }
        if (news.onlyAfter === undefined || (yield* deliveryOf(news.onlyAfter)).isTold) {
          yield* send(threadId, delivery.commandId, withoutKey(news, key));
        }
      }
      done.add(news.id);
    }
    return isAllTold;
  });

  const leftStopped = Effect.fn("GatewayBudgetMessenger.leftStopped")(function* (
    managingThreadId: ThreadId,
  ) {
    const stopped: Array<LeftStoppedThread> = [];
    for (const { threadId, runId } of yield* projections.getThreadsRefusedByBudget) {
      if (threadId === managingThreadId || toldStops.has(runId)) continue;
      const shell = yield* threads.getThreadShell(threadId);
      if (
        shell?.budgetStop?.state !== "stopped" ||
        shell.latestRunId !== runId ||
        shell.latestRunCompletedAt == null ||
        shell.lineage.relationshipToParent === "subagent"
      )
        continue;
      stopped.push({ threadId, runId, title: shell.title, stoppedAt: shell.latestRunCompletedAt });
    }
    if (stopped.length === 0) return [];
    const { messages } = yield* projections.getThreadRecords(managingThreadId, ["messages"]);
    const texts = messages.flatMap(({ creationSource, text }) =>
      creationSource === "server" ? [text] : [],
    );
    for (const thread of stopped) if (isToldIn(texts, thread)) toldStops.add(thread.runId);
    return leftStoppedNews(stopped.filter(({ runId }) => !toldStops.has(runId)));
  });

  const look = Effect.fn("GatewayBudgetMessenger.look")(function* (nowMs: number) {
    const current = yield* connection.current;
    if (current._tag === "NotConfigured") {
      yield* logins.forget;
      trouble = null;
      return;
    }
    if (current._tag === "InvalidAddress") yield* logins.forget;
    if (current._tag !== "Ready") return yield* inTrouble(current._tag);

    const { url } = current.gateway;
    yield* logins.forgetOtherThan(url);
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
    if (!budgets.enabled) {
      yield* logins.forget;
      return yield* inTrouble("budgets_off");
    }
    if (budgets.you.role !== "manager") {
      yield* logins.forget;
      readerKey = { url, key, atMs: nowMs };
      return yield* inTrouble("not_a_manager_key");
    }
    yield* logins.learn(url, budgets);
    if (Option.isNone(current.managingThreadId)) {
      trouble = null;
      return;
    }
    const threadId = current.managingThreadId.value;
    const thread = yield* threads.getThreadShell(threadId);
    if (!isLive(thread)) return yield* inTrouble("managing_thread_not_here", { threadId });
    yield* announceOpenings(url, budgets);
    const firstReadAt = yield* firstRead.of(url, budgets.now);
    const waitsForTheUser =
      thread.pendingRuntimeRequest !== null || thread.handoff?.state === "departing";
    if (waitsForTheUser) return yield* outOfTrouble;
    const news = [...budgetNews(budgets, firstReadAt), ...(yield* leftStopped(threadId))];
    if (yield* tell(threadId, news, key, nowMs)) yield* outOfTrouble;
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
