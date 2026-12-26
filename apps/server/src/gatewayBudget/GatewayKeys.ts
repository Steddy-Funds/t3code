import {
  type GatewayKeyName,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  isListedAppThread,
  ProviderInstanceId,
  type GatewayBudgetSettings,
  type ThreadId,
} from "@t3tools/contracts";
import type { GatewayAccess, ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Cache from "effect/Cache";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { GATEWAY_KEY, type GatewayBudgetAccess, gatewayBudgetsUrl } from "./GatewayBudgetClient.ts";

export type GatewayKeyChoice =
  | { readonly name: "own" }
  | {
      readonly name: "user" | "spare";
      readonly url: string;
      readonly key: Redacted.Redacted<string>;
    };

export type ThreadStarter =
  | "user"
  | "server"
  | { readonly threadId: ThreadId }
  | { readonly spendsSpareTokens: boolean };

const CHOICE_IS_FRESH_FOR = "5 seconds";
const MOST_CHOICES = 256;

export const withClaudeKey = (
  environment: Readonly<Record<string, string | undefined>>,
  choice: GatewayKeyChoice | { readonly key: Redacted.Redacted<string> | undefined },
): Readonly<Record<string, string | undefined>> =>
  !("key" in choice) || choice.key === undefined
    ? environment
    : {
        ...environment,
        ANTHROPIC_API_KEY: undefined,
        ANTHROPIC_AUTH_TOKEN: Redacted.value(choice.key),
      };

export const withoutOwnClaudeKey = <Settings extends { readonly env?: Record<string, string> }>(
  settings: Settings | undefined,
) => {
  const env: Record<string, string> = { ...settings?.env, ANTHROPIC_API_KEY: "" };
  return { ...settings, apiKeyHelper: "", env };
};

const OWN = { name: "own" } as const satisfies GatewayKeyChoice;

export const accessOnKey = (
  { gatewayAccess }: Pick<ProviderInstance, "gatewayAccess">,
  choice: GatewayKeyChoice,
): Effect.Effect<GatewayAccess | undefined> =>
  choice.name === "own" ? (gatewayAccess ?? Effect.undefined) : Effect.succeed(choice);

export interface NextTurn {
  readonly thread: OrchestrationV2AppThread;
  readonly message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "creationSource"> & {
    readonly id: string;
    readonly scheduledTaskId?: unknown;
    readonly notification?: unknown;
  };
}

const isStartedByUser = (thread: OrchestrationV2AppThread) =>
  thread.createdBy === "user" &&
  thread.delegatedFrom === undefined &&
  thread.workflowRun === undefined &&
  thread.lineage.relationshipToParent !== "subagent";

const isTypedByUser = ({ id, ...message }: NextTurn["message"]) =>
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined &&
  message.notification === undefined &&
  !id.startsWith("async-answer:");

export class GatewayKeys extends Context.Reference<{
  readonly areSet: Effect.Effect<boolean>;
  readonly nameFor: (threadId: ThreadId, next?: NextTurn) => Effect.Effect<GatewayKeyName>;
  readonly nameForStart: (startedBy: ThreadStarter) => Effect.Effect<GatewayKeyName>;
  readonly choiceOf: (
    instanceId: ProviderInstanceId,
    name: GatewayKeyName,
    cwd?: string,
  ) => Effect.Effect<GatewayKeyChoice>;
  readonly spareAccess: Effect.Effect<GatewayBudgetAccess | undefined>;
  readonly changes: Stream.Stream<void>;
}>("t3/gatewayBudget/GatewayKeys", {
  defaultValue: () => ({
    areSet: Effect.succeed(false),
    nameFor: () => Effect.succeed("own"),
    nameForStart: () => Effect.succeed("own"),
    choiceOf: () => Effect.succeed(OWN),
    spareAccess: Effect.undefined,
    changes: Stream.empty,
  }),
}) {}

const OWN_WHEN_UNREADABLE = Effect.catchCause((cause: Cause.Cause<unknown>) =>
  Effect.logWarning("gateway-keys.unreadable", { cause }).pipe(Effect.as(OWN)),
);

type OtherKey = Exclude<GatewayKeyName, "own">;
type Asked = readonly [
  name: OtherKey,
  instanceId: ProviderInstanceId | "any",
  cwd: string | undefined,
];

const partsOf = ({
  url,
  managingThreadId,
  userKey,
  spareKey,
  standingThreadIds,
}: GatewayBudgetSettings) =>
  JSON.stringify([url, managingThreadId, userKey, spareKey, standingThreadIds]);

const isSameGateway = (address: string | undefined, gatewayUrl: string) => {
  const own = gatewayBudgetsUrl(address ?? "");
  return Option.isSome(own) && Option.getOrUndefined(gatewayBudgetsUrl(gatewayUrl)) === own.value;
};

export const layer = Layer.effect(
  GatewayKeys,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const saved = Effect.map(settings.getSettings, ({ gatewayBudget }) => gatewayBudget);

    const areSet = saved.pipe(
      Effect.map(({ url, userKey, spareKey }) => url !== "" && (userKey !== "" || spareKey !== "")),
      Effect.orElseSucceed(() => false),
    );

    const nameFor = Effect.fn("GatewayKeys.nameFor")(
      function* (threadId: ThreadId, next?: NextTurn) {
        const thread = next?.thread ?? (yield* projections.getThread(threadId));
        if (thread.gatewayKey === "spare") return { name: "spare" } as const;
        const { managingThreadId, standingThreadIds } = yield* saved;
        if (
          thread.gatewayKey === "user" ||
          threadId === managingThreadId ||
          standingThreadIds.includes(threadId)
        )
          return { name: "user" } as const;
        if (!isStartedByUser(thread) && !isListedAppThread(thread)) return OWN;
        const words = yield* projections.getUserWords(threadId);
        const isOpenedBySchedule =
          words.isOpenedBySchedule ?? next?.message.scheduledTaskId !== undefined;
        return words.isTypedIn ||
          (next !== undefined && isTypedByUser(next.message)) ||
          (isStartedByUser(thread) && !isOpenedBySchedule)
          ? ({ name: "user" } as const)
          : OWN;
      },
      OWN_WHEN_UNREADABLE,
      Effect.map(({ name }): GatewayKeyName => name),
    );

    const nameForStart = Effect.fn("GatewayKeys.nameForStart")(
      function* (startedBy: ThreadStarter) {
        if (startedBy === "user") return { name: "user" } as const;
        if (startedBy === "server") return OWN;
        const { managingThreadId } = yield* saved;
        const isSpare =
          "spendsSpareTokens" in startedBy
            ? startedBy.spendsSpareTokens
            : startedBy.threadId === managingThreadId ||
              (yield* projections.getThread(startedBy.threadId)).gatewayKey === "spare";
        return isSpare ? ({ name: "spare" } as const) : OWN;
      },
      OWN_WHEN_UNREADABLE,
      Effect.map(({ name }): GatewayKeyName => name),
    );

    const readChoice = Effect.fn("GatewayKeys.readChoice")(function* ([
      name,
      instanceId,
      cwd,
    ]: Asked) {
      const { url, userKey, spareKey } = yield* saved;
      const slot = name === "user" ? userKey : spareKey;
      if (url === "" || slot === "") return OWN;
      if (instanceId !== "any") {
        const instance = yield* instances.getInstance(instanceId);
        const address = yield* instance?.apiAddress?.(cwd) ?? Effect.undefined;
        if (!isSameGateway(address, url)) return OWN;
      }
      const key = (yield* requireSettingsSecret(resolver, slot)).trim();
      if (GATEWAY_KEY.test(key)) return { name, url, key: Redacted.make(key) } as const;
      yield* Effect.logWarning("gateway-keys.not-a-key", { name });
      return OWN;
    }, OWN_WHEN_UNREADABLE);
    const choices = yield* Cache.make({
      capacity: MOST_CHOICES,
      timeToLive: CHOICE_IS_FRESH_FOR,
      lookup: readChoice,
    });
    const choiceOf = (instanceId: ProviderInstanceId, name: GatewayKeyName, cwd?: string) => {
      if (name === "own") return Effect.succeed(OWN);
      return Cache.get(choices, [name, instanceId, cwd]);
    };
    const spareAccess = Effect.map(Cache.get(choices, ["spare", "any", undefined]), (choice) =>
      choice.name === "own" ? undefined : { url: choice.url, key: choice.key },
    );

    const before = yield* Effect.orElseSucceed(Effect.map(saved, partsOf), () => "");
    const settingChanges = (yield* settings.subscribeChanges).pipe(
      Stream.map(({ gatewayBudget }) => partsOf(gatewayBudget)),
      (later) => Stream.concat(Stream.succeed(before), later),
      Stream.changes,
      Stream.drop(1),
    );
    const instanceChanges = Stream.fromSubscription(yield* instances.subscribeChanges);
    const changed = yield* PubSub.unbounded<void>();
    yield* Stream.merge(settingChanges, instanceChanges).pipe(
      Stream.runForEach(() =>
        Effect.andThen(Cache.invalidateAll(choices), PubSub.publish(changed, undefined)),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

    return {
      areSet,
      nameFor,
      nameForStart,
      choiceOf,
      spareAccess,
      changes: Stream.fromPubSub(changed),
    };
  }),
);
