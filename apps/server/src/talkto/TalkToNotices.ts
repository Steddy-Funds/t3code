import { CommandId, type ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { TALKTO_MCP_SERVER } from "@t3tools/shared/agentTools";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { writeSystemNotice } from "../orchestration-v2/systemNotice.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Tells the user, in the thread's timeline, that its TalkTo messages stopped. Never a turn. */
export class TalkToNotices extends Context.Service<
  TalkToNotices,
  {
    /**
     * With `card`, the notice is T3's Sign in card for the `talkto` server, which the user can
     * have turned off. False when it couldn't be written.
     */
    readonly signedOut: (
      threadId: ThreadId,
      input: { readonly card: boolean; readonly detail: string },
    ) => Effect.Effect<boolean>;
    readonly ended: (
      threadId: ThreadId,
      input: { readonly name: string; readonly detail: string },
    ) => Effect.Effect<void>;
  }
>()("t3/talkto/TalkToNotices") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const tell = Effect.fn("TalkToNotices.tell")(
    function* (
      threadId: ThreadId,
      notice: Pick<Parameters<typeof writeSystemNotice>[0], "title" | "message" | "mcpSignIn">,
    ) {
      if (
        notice.mcpSignIn !== undefined &&
        (yield* ServerSettings.mcpSignInNoticeDismissed(settings, notice.mcpSignIn.server))
      ) {
        return;
      }
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
      // A line needs a run to stand on, and the Sign in card its provider thread; an idle thread's
      // last one will do.
      const run = runs.findLast((candidate) => candidate.providerThreadId !== null);
      if (run === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      yield* writeSystemNotice({ ...notice, threadId, run, signal: `talkto:${now}` }).pipe(
        Effect.provideService(EventSink.EventSinkV2, eventSink),
        Effect.provideService(IdAllocator.IdAllocatorV2, ids),
      );
      const shell = yield* threads.getThreadShell(threadId);
      // A thread still at work shows the user its next state anyway.
      if (shell === null || shell.activeRunId !== null || shell.latestRunCompletedAt == null)
        return;
      yield* threads.dispatch({
        type: "thread.mark-unread",
        commandId: CommandId.make(`server:talkto:unread:${threadId}:${now}`),
        threadId,
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("talkto.notice-failed", { threadId, cause }).pipe(Effect.as(false)),
        ),
      ),
  );

  return TalkToNotices.of({
    signedOut: Effect.fn("TalkToNotices.signedOut")((threadId, { card, detail }) =>
      tell(threadId, {
        title: "TalkTo needs a sign-in",
        message: card
          ? "TalkTo messages for this thread are paused. Sign in to TalkTo in T3 Code to get them again."
          : `TalkTo messages for this thread are paused. ${detail}`,
        ...(card ? { mcpSignIn: { server: TALKTO_MCP_SERVER } } : {}),
      }),
    ),
    ended: Effect.fn("TalkToNotices.ended")((threadId, { name, detail }) =>
      tell(threadId, {
        title: "This thread is no longer on TalkTo",
        message: `This thread no longer gets TalkTo messages as ${name}. TalkTo says: ${detail}`,
      }),
    ),
  });
});

export const layer = Layer.effect(TalkToNotices, make);
