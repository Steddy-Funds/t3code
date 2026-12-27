import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestratorMcpEnvironmentLinksResult,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  type PeerAttestedQuote,
  type PeerAttestedQuoteAnswer,
  type PeerSignedQuoteMeta,
  type PeerLinkError,
  QuoteRequest,
  RuntimeMode,
} from "@t3tools/contracts";
import { signedBlock } from "@t3tools/shared/signedText";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import { refuseStartWhileStopped } from "../budget/budgetRemoteStarts.ts";
import { RemoteSenders, writesThere } from "../budget/RemoteSenders.ts";
import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  readCaller,
  unavailable,
  validateThreadWaitTimeoutMs,
} from "../mcp/threadAccess.ts";
import * as GatewayKeys from "../gatewayBudget/GatewayKeys.ts";
import * as QuoteResolver from "../identity/QuoteResolver.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

type Scope = McpInvocationContext.McpInvocationScope;

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    /** `t3_thread_read` there. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
      questionCursor?: string,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while a managed policy turns links off. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

export const boundToThisMachine = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "This thread works in a sandbox, so its pull request is on the machine that runs the thread. Leave out environmentId.",
});

export const boundToItsThread = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "From a sandbox this tool only settles the thread that calls it: `action: settle`, without threadId and environmentId.",
});

export const boundToItsRecord = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "In a sandbox a thread reads no record of another machine. Leave out environmentId for this thread's own.",
});

const NO_SPARE_TOKENS_THERE =
  "The T3 Code there is too old to start this on spare tokens, so it runs on the agents' budget. Update it.";

const isRuntimeMode = Schema.is(RuntimeMode);

const linkStorageFailure = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// OpenCode sends the schedule as JSON text; see OrchestratorMcpSchedule.
const parsedSchedule = (schedule: unknown): unknown => {
  if (typeof schedule !== "string") return schedule;
  try {
    return JSON.parse(schedule);
  } catch {
    return undefined;
  }
};

/** Calls only some peers can take; the rest are refused here with the reason. */
const requiredCapability = (toolName: string, args: Record<string, unknown>) => {
  const schedule = parsedSchedule(args.schedule);
  const isLoad =
    typeof schedule === "object" &&
    schedule !== null &&
    "type" in schedule &&
    schedule.type === "load";
  if (toolName === "schedule_task" && isLoad)
    return {
      requires: {
        capability: "loadSchedules" as const,
        refused:
          "runs a T3 Code version without load schedules. Update it, or schedule the task here.",
      },
    };
  if (
    toolName === "t3_thread_budget" ||
    (toolName === "t3_thread_launch" && (args.usd !== undefined || args.due !== undefined))
  )
    return {
      requires: {
        capability: "threadBudgets" as const,
        refused:
          "runs a T3 Code version without thread budgets. Update it, or give this work to an agent here. Nothing was done.",
      },
    };
  return {};
};
// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: /;
const refusesBeforePosition = (failure: { readonly code: string; readonly message: string }) =>
  failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const gatewayKeys = yield* GatewayKeys.GatewayKeys;
  const quoteResolver = yield* QuoteResolver.QuoteResolver;
  const decodeQuoteRequests = Schema.decodeUnknownOption(Schema.Array(QuoteRequest));
  const remoteSenders = yield* RemoteSenders;

  const isForSpareTokens = (toolName: string, args: { readonly action?: unknown }, scope: Scope) =>
    (toolName === "t3_thread_launch" ||
      toolName === "orchestrator_capabilities" ||
      (toolName === "t3_thread_transfer" && args.action === "fork")) &&
    scope.thread !== undefined
      ? Effect.map(
          gatewayKeys.nameForStart({ threadId: scope.thread.threadId }),
          (name) => name === "spare",
        )
      : Effect.succeed(false);

  const withSpareTokensWord = Effect.fnUntraced(function* <A>(
    environmentId: EnvironmentId,
    launched: A,
  ) {
    const { capabilities } = yield* links
      .resolve(environmentId)
      .pipe(Effect.orElseSucceed(() => ({ capabilities: { spareTokens: true } })));
    if (capabilities.spareTokens === true) return launched;
    const { next } = launched as { readonly next?: string };
    return { ...launched, next: [next, NO_SPARE_TOKENS_THERE].filter(Boolean).join(" ") };
  });

  /**
   * The peer sees only the link's credential, so a caller that may not control threads here is
   * refused here, and work a link started never uses this environment's links: its fence could
   * not hold there. `ThreadUsageService` alone goes on for a link: it only sums, in the narrowest modes.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  /**
   * The linked environment refuses a mode above the link's access too, but as
   * "broader than parent mode", which misleads when the parent here is broader.
   * A read-only link refuses the launch there with its own capability error,
   * and an expired one is left to say it expired.
   */
  const assertWithinLinkAccess = Effect.fn("PeerForwarding.assertWithinLinkAccess")(function* (
    environmentId: EnvironmentId,
    requested: unknown,
  ) {
    if (!isRuntimeMode(requested)) return;
    const link = yield* links.get(environmentId).pipe(Effect.mapError(linkStorageFailure));
    if (Option.isNone(link)) return;
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) return;
    const { label, access } = link.value;
    if (access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(access)) return;
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `Linked environment "${label}" was linked with ${access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${access}, or link it again with broader access.`,
    });
  });

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    questionCursor?: string,
  ) {
    const { caller, limits } = yield* forwardingCaller(scope);
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...args } = encoded;
    if (caller !== undefined)
      yield* refuseStartWhileStopped(caller, toolName, args, (threadId) =>
        readThread(scope, environmentId, { threadId, limit: 1 }),
      );
    yield* assertWithinLinkAccess(environmentId, args.runtimeMode);
    // A pending upload lives here, so it cannot go with the call.
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      });
    }
    if (typeof args.clientRequestId === "string") {
      args.clientRequestId = yield* scopedRequestId(scope.requestNamespace, args.clientRequestId);
    }
    let peerAttestedQuotes: ReadonlyArray<PeerAttestedQuote> | undefined;
    let peerQuoteAnswers: ReadonlyArray<PeerAttestedQuoteAnswer> | undefined;
    let peerSignedQuotesMeta: ReadonlyArray<PeerSignedQuoteMeta> | undefined;
    if (
      (toolName === "t3_thread_send" || toolName === "t3_thread_launch") &&
      Array.isArray(args.quotes)
    ) {
      if (args.quotes.length === 0) {
        delete args.quotes;
      } else {
        const decodedQuotes = decodeQuoteRequests(args.quotes);
        if (Option.isNone(decodedQuotes)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Invalid quote request.",
          });
        }

        const topLevelCount = decodedQuotes.value.length;
        const resolvedRecords = yield* quoteResolver.fromRequests(
          QuoteResolver.quoteCallerFromScope(scope),
          decodedQuotes.value,
        );
        const peerInfo = yield* links
          .resolve(environmentId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (peerInfo?.capabilities.signedMessages === true) {
          const signedOut: Array<Record<string, unknown>> = [];
          const signedMetaOut: Array<PeerSignedQuoteMeta> = [];
          const attestedOut: Array<PeerAttestedQuote> = [];
          const nestedFallbackBlocks: Array<string> = [];
          for (let index = 0; index < resolvedRecords.length; index += 1) {
            const record = resolvedRecords[index]!;
            const quote = record.quote;
            if (quote === undefined || quote.found === "not_found") {
              if (index < topLevelCount) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Nothing sent: a quote could not be found.",
                });
              }
              nestedFallbackBlocks.push(
                QuoteResolver.formatQuoteAsPlainFallback(quote ?? { found: "not_found", text: "" }),
              );
              continue;
            }
            const sendAsSigned =
              quote.signature !== undefined &&
              (quote.found === "carried" ||
                quote.signature.verdict.is === "valid" ||
                (quote.signature.verdict.is === "bad" &&
                  quote.signature.verdict.why === "key_removed") ||
                (quote.signature.verdict.is === "unknown_key" &&
                  quote.author.createdBy === "user"));
            if (sendAsSigned && quote.signature !== undefined) {
              const carried = yield* Effect.try({
                try: () =>
                  signedBlock.render(
                    {
                      statement: quote.signature!.statement,
                      text: quote.text,
                      armored: quote.signature!.armored,
                    },
                    "sig",
                  ),
                catch: () =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Unable to encode signed quote for peer.",
                  }),
              });
              signedOut.push({
                messageId: quote.source.messageId,
                threadId: quote.source.threadId,
                environmentId: quote.source.environmentId,
                ...(quote.focus === undefined ? {} : { focus: quote.focus }),
                carried,
              });
              signedMetaOut.push({
                messageId: quote.source.messageId,
                isOriginal: quote.found === "original",
                author: quote.author,
                ...(quote.clientSurface === undefined
                  ? {}
                  : { clientSurface: quote.clientSurface }),
                laterFromSigner: quote.laterFromSigner,
                ...(quote.chips !== undefined && quote.chips.length > 0
                  ? { chips: quote.chips }
                  : {}),
              });
            } else {
              attestedOut.push({
                source: quote.source,
                text: quote.text,
                author: quote.author,
                ...(quote.clientSurface === undefined
                  ? {}
                  : { clientSurface: quote.clientSurface }),
                sentAt: quote.sentAt,
                ...(quote.answers !== undefined && quote.answers.length > 0
                  ? {
                      answers: quote.answers.map((answer) => ({
                        messageId: answer.messageId,
                        text: answer.text,
                      })),
                    }
                  : {}),
                ...(quote.focus === undefined ? {} : { focus: quote.focus }),
                laterFromSigner: quote.laterFromSigner,
                ...(quote.chips !== undefined && quote.chips.length > 0
                  ? { chips: quote.chips }
                  : {}),
              });
            }
          }
          if (signedOut.length > 0) {
            args.quotes = signedOut;
          } else {
            delete args.quotes;
          }
          if (signedMetaOut.length > 0) {
            peerSignedQuotesMeta = signedMetaOut;
          }
          if (attestedOut.length > 0) {
            peerAttestedQuotes = attestedOut;
          }
          if (nestedFallbackBlocks.length > 0) {
            const existingText = typeof args.message === "string" ? args.message : "";
            args.message =
              existingText.trim().length > 0
                ? `${existingText}\n\n${nestedFallbackBlocks.join("\n\n")}`
                : nestedFallbackBlocks.join("\n\n");
          }
          const rawAnswers = yield* quoteResolver.rawAnswersFor(resolvedRecords);
          if (rawAnswers.length > 0) {
            peerQuoteAnswers = rawAnswers;
          }
        } else {
          delete args.quotes;
          const fallbackBlocks = resolvedRecords.flatMap((record) =>
            record.quote === undefined
              ? []
              : [QuoteResolver.formatQuoteAsPlainFallback(record.quote)],
          );
          if (fallbackBlocks.length > 0) {
            const existingText = typeof args.message === "string" ? args.message : "";
            args.message =
              existingText.trim().length > 0
                ? `${existingText}\n\n${fallbackBlocks.join("\n\n")}`
                : fallbackBlocks.join("\n\n");
          }
        }
      }
    }
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
          };
    if (caller !== undefined && writesThere(toolName, args))
      yield* remoteSenders.record(environmentId, caller.id);
    const spendsSpareTokens = yield* isForSpareTokens(toolName, args, scope);
    const answer = yield* peers.call({
      environmentId,
      tool: toolName,
      questionCursor,
      arguments: args,
      limits,
      ...(sender === undefined ? {} : { sender }),
      ...(peerAttestedQuotes === undefined ? {} : { peerAttestedQuotes }),
      ...(peerQuoteAnswers === undefined ? {} : { peerQuoteAnswers }),
      ...(peerSignedQuotesMeta === undefined ? {} : { peerSignedQuotesMeta }),
      spendsSpareTokens,
      success: success as Schema.Decoder<A>,
      ...requiredCapability(toolName, args),
    });
    return spendsSpareTokens && toolName === "t3_thread_launch"
      ? yield* withSpareTokensWord(environmentId, answer)
      : answer;
  });

  const readThread: PeerForwarding["Service"]["readThread"] = (scope, environmentId, input) =>
    forward<OrchestratorMcpThreadReadResult>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      OrchestratorMcpThreadReadResult,
      environmentId,
      input,
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = (
    scope,
    environmentId,
    input,
    questionCursor,
  ) =>
    forward<OrchestratorMcpThreadWaitResult>(
      scope,
      "t3_thread_wait",
      OrchestratorMcpThreadWaitInput,
      OrchestratorMcpThreadWaitResult,
      environmentId,
      {
        ...input,
        timeoutMs: Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        ),
      },
      questionCursor,
    );

  // While a policy turns links off, agents start nothing over them. Tasks already running there
  // keep following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled =
    links.disabled === undefined ? Effect.void : Effect.fail(linkedEnvironmentsOff);

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    return input.afterPosition === undefined && input.beforePosition === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  const call: PeerForwarding["Service"]["call"] = (scope, tool, environmentId, params) => {
    const forwardTool = (
      args: unknown,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward(scope, tool.name, tool.parametersSchema, tool.successSchema, environmentId, args);
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<
      Tool.Success<typeof tool>,
      OrchestratorMcpFailure
    > = tool.name === "t3_thread_wait"
      ? (validateThreadWaitTimeoutMs((params as OrchestratorMcpThreadWaitInput).timeoutMs).pipe(
          Effect.flatMap((timeoutMs) =>
            waitForThread(scope, environmentId, {
              ...(params as OrchestratorMcpThreadWaitInput),
              timeoutMs,
            }),
          ),
        ) as Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure>)
      : newest === undefined
        ? forwardTool(params)
        : readNewestOrRetry(forwardTool, newest, params);
    return Effect.andThen(requireEnabled, forwarded);
  };

  /**
   * The next step for an agent whose machine is not linked: without it, an
   * empty list reads as a dead end and agents go looking elsewhere.
   */
  const NOT_LISTED =
    "Not listed: not linked yet. Call t3_environment_link with a hint from the user's words.";

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkStorageFailure));
      return {
        environmentId: scope.environmentId,
        links: listed.map((link) => ({
          environmentId: link.environmentId,
          label: link.label,
          status: link.status,
          access: link.access,
          expiresAt: DateTime.formatIso(link.expiresAt),
          lastError: link.lastError,
        })),
        notListed: NOT_LISTED,
      };
    },
  );

  return PeerForwarding.of({
    call,
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
