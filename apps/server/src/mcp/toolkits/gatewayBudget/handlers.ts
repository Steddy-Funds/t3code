import { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";

import * as AppKeys from "../../../appKeys/AppKeys.ts";
import type { GatewayBudgetChangeRequest } from "../../../gatewayBudget/GatewayBudgetApi.ts";
import * as GatewayBudgetClient from "../../../gatewayBudget/GatewayBudgetClient.ts";
import * as GatewayBudgetConnection from "../../../gatewayBudget/GatewayBudgetConnection.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, unavailable } from "../../threadAccess.ts";
import * as Answers from "./answers.ts";
import { type GatewayBudgetInput, GatewayBudgetToolkit } from "./tools.ts";

type Connected = Extract<
  GatewayBudgetConnection.GatewayBudgetConnectionState,
  { readonly _tag: "Ready" }
>;

const DEFAULT_FORECAST_HOURS = 9;
const MAX_FORECAST_HOURS = 168;
const MAX_REASON = 500;

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const withoutKey = <A>({ key: secret }: GatewayBudgetClient.GatewayBudgetAccess, value: A): A => {
  const key = Redacted.value(secret).trim();
  const clean = (part: unknown): unknown => {
    if (typeof part === "string") return part.replaceAll(key, "[key]");
    if (Array.isArray(part)) return part.map(clean);
    if (Predicate.isObject(part) && Object.getPrototypeOf(part) === Object.prototype) {
      return Object.fromEntries(
        Object.entries(part).map(([name, held]) => [name.replaceAll(key, "[key]"), clean(held)]),
      );
    }
    return part;
  };
  return key === "" ? value : (clean(value) as A);
};

const refusalCodes: ReadonlyMap<string, OrchestratorMcpFailure["code"]> = new Map([
  ["not_manager", "capability_denied"],
  ["not_changeable", "capability_denied"],
  ["over_daily_usd", "capability_denied"],
  ["over_daily_redemptions", "capability_denied"],
  ["not_ready", "orchestration_error"],
]);

type WantedChange = GatewayBudgetChangeRequest extends infer Request
  ? Request extends GatewayBudgetChangeRequest
    ? Omit<Request, "id" | "thread">
    : never
  : never;

const missing = (message: string) =>
  Effect.fail(failure("invalid_request", `${message} Nothing was changed.`));

const wantedChange = (
  input: GatewayBudgetInput,
): Effect.Effect<WantedChange, OrchestratorMcpFailure> => {
  const reason = input.reason?.replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim() ?? "";
  if (reason === "" || [...reason].length > MAX_REASON) {
    return missing(`Every change needs a reason of 1 to ${MAX_REASON} characters.`);
  }
  const clears =
    input.action === "set_mode"
      ? input.mode === "default"
      : input.action === "limits" && input.state === "on";
  const { minutes } = input;
  if (!clears && (minutes === undefined || !Number.isSafeInteger(minutes) || minutes < 1)) {
    return missing("This change needs minutes, a whole number from 1.");
  }
  const shared = { reason, ...(clears || minutes === undefined ? {} : { minutes }) };
  switch (input.action) {
    case "set_mode": {
      const key = input.key?.trim() ?? "";
      if (key === "" || input.mode === undefined) return missing("set_mode needs key and mode.");
      return Effect.succeed({ ...shared, op: "mode", key, mode: input.mode });
    }
    case "limits":
      return input.state === undefined
        ? missing("limits needs state, on or off.")
        : Effect.succeed({ ...shared, op: "limits", state: input.state });
    case "extra":
      return input.dollars === undefined || !(input.dollars > 0)
        ? missing("extra needs dollars above 0.")
        : Effect.succeed({ ...shared, op: "extra", usd: input.dollars });
    default:
      return missing(`${input.action} changes nothing.`);
  }
};

const onlyReads = ({ action }: GatewayBudgetInput) => action === "status" || action === "forecast";

export const layer = McpToolAccess.toLayer(
  GatewayBudgetToolkit,
  Effect.gen(function* () {
    const connection = yield* GatewayBudgetConnection.GatewayBudgetConnection;
    const client = yield* GatewayBudgetClient.GatewayBudgetClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    const appKeys = yield* AppKeys.AppKeys;
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;

    const lookedUp = Effect.fnUntraced(function* (id: ThreadId) {
      const threads = yield* ThreadManagement.ThreadManagementService;
      return yield* threads.getThreadShell(id).pipe(
        Effect.map((shell): Answers.ManagingThread =>
          shell === null || shell.deletedAt !== null
            ? { _tag: "Gone" }
            : { _tag: "Here", title: shell.title },
        ),
        Effect.orElseSucceed((): Answers.ManagingThread => ({ _tag: "Unread" })),
      );
    });

    const readStatus = Effect.fnUntraced(function* (connected: Connected) {
      const { gateway } = connected;
      const status = yield* client.status(gateway).pipe(
        Effect.map((read) => withoutKey(gateway, read)),
        Effect.mapError((error) => failure("orchestration_error", Answers.unavailableText(error))),
      );
      const onNoThread = Answers.onNoThreadText(withoutKey(gateway, yield* appKeys.unclaimedToday));
      if (!status.enabled) return [Answers.budgetsOffText(status), ...onNoThread].join("\n\n");
      const { thread } = yield* McpInvocationContext.McpInvocationContext;
      const managing = Option.isNone(connected.managingThreadId)
        ? null
        : {
            id: connected.managingThreadId.value,
            thread: yield* lookedUp(connected.managingThreadId.value),
          };
      const nameThread = (id: string) =>
        managing?.id === id && managing.thread._tag === "Here"
          ? `thread "${Answers.oneLine(managing.thread.title, 120)}"`
          : `thread ${Answers.oneLine(id, 120)}`;
      const caller =
        status.you.role === "reader"
          ? Answers.readerKeyText
          : managing === null
            ? Answers.nobodyMayChangeText
            : managing.id === thread?.threadId
              ? "This thread may change the budget."
              : Answers.onlyThreadMayChangeText(managing.thread);
      return [Answers.statusText(status, nameThread), ...onNoThread, caller].join("\n\n");
    });

    const readForecast = Effect.fnUntraced(function* ({ gateway }: Connected, hours: number) {
      if (!Number.isInteger(hours) || hours < 1 || hours > MAX_FORECAST_HOURS) {
        return yield* failure(
          "invalid_request",
          `hours must be a whole number from 1 to ${MAX_FORECAST_HOURS}.`,
        );
      }
      const forecast = yield* client.forecast(gateway, hours).pipe(
        Effect.map((read) => withoutKey(gateway, read)),
        Effect.mapError((error) => failure("orchestration_error", Answers.unavailableText(error))),
      );
      return forecast.enabled ? Answers.forecastText(forecast) : Answers.budgetsOffText(forecast);
    });

    const read = Effect.fnUntraced(function* (input: GatewayBudgetInput) {
      const connected = yield* connection.current;
      switch (connected._tag) {
        case "NotConfigured":
          return { answer: Answers.notConfiguredText };
        case "InvalidAddress":
          return yield* failure("orchestration_error", Answers.invalidAddressText);
        case "KeyUnreadable":
          return yield* failure("orchestration_error", Answers.keyUnreadableText);
        case "Ready": {
          return {
            answer: yield* input.action === "forecast"
              ? readForecast(connected, input.hours ?? DEFAULT_FORECAST_HOURS)
              : readStatus(connected),
          };
        }
      }
    });

    const managingThreadOnly = Effect.fnUntraced(function* (_input: GatewayBudgetInput) {
      const { thread } = yield* McpInvocationContext.McpInvocationContext;
      const saved = yield* settings.getSettings.pipe(
        Effect.map(({ gatewayBudget }) => gatewayBudget),
        Effect.orElseSucceed(() => null),
      );
      if (saved === null || saved.url === "" || saved.key === "" || saved.managingThreadId === "") {
        return yield* failure("capability_denied", Answers.nobodyMayChangeText);
      }
      const managingThreadId = ThreadId.make(saved.managingThreadId);
      if (thread?.threadId !== managingThreadId) {
        return yield* failure(
          "capability_denied",
          Answers.onlyThreadMayChangeText(yield* lookedUp(managingThreadId)),
        );
      }
      const connected = yield* connection.current;
      switch (connected._tag) {
        case "NotConfigured":
          return yield* failure("capability_denied", Answers.nobodyMayChangeText);
        case "InvalidAddress":
          return yield* failure("orchestration_error", Answers.invalidAddressText);
        case "KeyUnreadable":
          return yield* failure("orchestration_error", Answers.keyUnreadableText);
        case "Ready":
          return Option.contains(connected.managingThreadId, managingThreadId)
            ? connected
            : yield* failure("capability_denied", Answers.nobodyMayChangeText);
      }
    });

    const changeId = Effect.fnUntraced(function* (wanted: WantedChange, caller: Caller) {
      if (wanted.minutes === undefined) {
        return `t3-${yield* random.uuidV4()}`;
      }
      const turn = caller.caller?.activeRunId ?? caller.caller?.latestRunId ?? null;
      const { reason, minutes, ...what } = wanted;
      // oxlint-disable-next-line effecttsgo/global-json-in-effect -- only hashed, never read back.
      const same = JSON.stringify([
        caller.scope.thread?.threadId,
        turn,
        Object.entries(what).toSorted(([left], [right]) => (left < right ? -1 : 1)),
        minutes,
        reason,
      ]);
      const hash = yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(same))
        .pipe(Effect.mapError(unavailable));
      return `t3-${Hex.encode(hash)}`;
    });

    const change = Effect.fnUntraced(function* (
      input: GatewayBudgetInput,
      { gateway }: Connected,
      caller: Caller,
    ) {
      const wanted = yield* wantedChange(input);
      const request: GatewayBudgetChangeRequest = {
        ...wanted,
        id: yield* changeId(wanted, caller),
        thread: caller.scope.thread?.threadId ?? "",
      };
      const made = yield* client.change(gateway, request).pipe(
        Effect.catchTags({
          GatewayBudgetUnavailableError: (error) =>
            Effect.fail(failure("orchestration_error", Answers.changeUnavailableText(error))),
          GatewayBudgetChangeRefusedError: (error) =>
            Effect.fail(
              failure(
                refusalCodes.get(error.code) ?? "invalid_request",
                Answers.refusedChangeText(
                  withoutKey(gateway, {
                    code: error.code,
                    explanation: error.explanation,
                    bound: error.bound,
                    asked: error.asked,
                  }),
                ),
              ),
            ),
        }),
      );
      const status = yield* client.status(gateway).pipe(
        Effect.map((read) => (read.enabled ? read : null)),
        Effect.orElseSucceed(() => null),
      );
      return {
        answer: Answers.changedText(
          withoutKey(gateway, request),
          withoutKey(gateway, made),
          status,
        ),
      };
    });

    return {
      t3_gateway_budget: McpToolAccess.either(
        onlyReads,
        McpToolAccess.reads(read),
        McpToolAccess.writesWhenPermitted(managingThreadOnly, change),
      ),
    };
  }),
);
