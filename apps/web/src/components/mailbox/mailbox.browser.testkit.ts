import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionCatalogEntry,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import {
  layerRemoteHttpClient,
  type RpcSession,
  type WsRpcProtocolClient,
} from "@t3tools/client-runtime/rpc";
import { AssetUrlMinter } from "@t3tools/client-runtime/state/assets";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import {
  type AssetCreateUrlInput,
  AuthStandardClientScopes,
  EnvironmentId,
  type MailboxError,
  type MailDelayInput,
  type MailDetail,
  type MailDoneInput,
  type MailHeldResult,
  type MailInput,
  type MailboxLogoInput,
  MailMessageId,
  type MailMessageView,
  type MailNotFoundError,
  type MailNotYourTurnError,
  type MailReplyDraft,
  type MailSaveDraftInput,
  type MailSaveDraftResult,
  type MailboxSnapshot,
  type MailClosedInput,
  type MailClosedPage,
  MailId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ServerConfig,
  type MailSummary,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { RpcClientError } from "effect/rpc";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import * as Runtime from "~/lib/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { showMailQueue } from "./MailAnswered";
import { clearHeldMails } from "./mailSend";

const machineLabel = "Office";
export const environmentId = EnvironmentId.make("environment:mail");

const emptySnapshot: MailboxSnapshot = {
  now: "2026-12-25T12:00:00.000Z",
  mails: [],
  newIcons: {},
  counts: { open: 0, incoming: 0 },
  closedRevision: 0,
  stuck: [],
};

const decodeServerConfig = Schema.decodeSync(ServerConfig);

function makeTestServerConfig(
  mailboxDelay: boolean,
  fire: boolean,
  fireDesktop: boolean,
): ServerConfig {
  return {
    ...decodeServerConfig({
      environment: {
        environmentId,
        label: machineLabel,
        platform: { os: "linux", arch: "x64" },
        serverVersion: APP_VERSION,
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: {
          repositoryIdentity: true,
          mailbox: true,
          ...(mailboxDelay ? { mailboxDelay: true } : {}),
          ...(fire ? { fire: true } : {}),
          ...(fireDesktop ? { fireDesktop: true } : {}),
        },
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
      cwd: "/workspace/acme",
      keybindingsConfigPath: "/workspace/.t3/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/workspace/.t3/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
      },
      settings: { snoozePresets: [{ kind: "after", minutes: 37 }] },
      threadSnapshotPagination: true,
      threadResumeCompletionMarker: true,
      shellResumeCompletionMarker: true,
    }),
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  };
}

export type MailboxDelayTestError =
  | MailNotFoundError
  | MailNotYourTurnError
  | MailboxError
  | RpcClientError.RpcClientError;

export type MailboxGetTestError = MailNotFoundError | MailboxError | RpcClientError.RpcClientError;

export interface MailboxHarnessOptions {
  readonly mailboxDelay?: boolean;
  readonly fire?: boolean;
  readonly fireDesktop?: boolean;
  readonly scopes?: ReadonlyArray<string>;
  readonly onDelay?: (input: MailDelayInput) => Effect.Effect<void, MailboxDelayTestError>;
  readonly onGet?: (input: MailInput) => Effect.Effect<MailDetail, MailboxGetTestError>;
  readonly messages?: Readonly<
    Record<string, readonly [MailMessageView, ...Array<MailMessageView>]>
  >;
  readonly assetUrls?: Readonly<Record<string, string>>;
  readonly guidelines?: string | null;
  readonly logos?: Readonly<Record<string, string | null>>;
}

export function createMailboxHarness(
  initialSnapshot: Partial<MailboxSnapshot> = {},
  initialClosedPages: ReadonlyArray<readonly [string, MailClosedPage]> = [],
  options: MailboxHarnessOptions = {},
) {
  showMailQueue();
  clearHeldMails();
  const testServerConfig = makeTestServerConfig(
    options.mailboxDelay ?? true,
    options.fire ?? false,
    options.fireDesktop ?? false,
  );
  let currentSnapshot: MailboxSnapshot = { ...emptySnapshot, ...initialSnapshot };
  const subscribers = new Set<Queue.Queue<MailboxSnapshot>>();
  const closedRequests: Array<MailClosedInput> = [];
  let closedPages = new Map<string, MailClosedPage>(initialClosedPages);

  const serverConfigStream = () =>
    Stream.make({
      version: 1 as const,
      type: "snapshot" as const,
      config: testServerConfig,
    }).pipe(Stream.concat(Stream.never));

  const subscribeMailbox = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<MailboxSnapshot>();
        Queue.offerUnsafe(queue, currentSnapshot);
        subscribers.add(queue);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            subscribers.delete(queue);
          }),
        );
        return Stream.fromQueue(queue);
      }),
    );

  const delays: Array<MailDelayInput> = [];
  const savedDrafts = new Map<string, MailReplyDraft>();
  let delayAnswer = Promise.resolve();
  let nextDelayEffect:
    | ((input: MailDelayInput) => Effect.Effect<void, MailboxDelayTestError>)
    | null = options.onDelay ?? null;
  let nextGetEffect: ((input: MailInput) => Effect.Effect<MailDetail, MailboxGetTestError>) | null =
    options.onGet ?? null;
  const client = {
    [WS_METHODS.assetsCreateUrl]: ({ resource }: AssetCreateUrlInput) =>
      Effect.sync(() => ({
        relativeUrl:
          resource._tag === "mail-file"
            ? (options.assetUrls?.[resource.sha256] ?? "/api/assets/test/missing")
            : "/api/assets/test/other",
        expiresAt: 4_000_000_000_000,
      })),
    [WS_METHODS.mailboxOpened]: () => Effect.void,
    [WS_METHODS.mailboxLeft]: () => Effect.void,
    [WS_METHODS.mailboxGuidelines]: () => Effect.succeed({ text: options.guidelines ?? null }),
    [WS_METHODS.mailboxLogo]: ({ domain }: MailboxLogoInput) =>
      Effect.succeed({ icon: options.logos?.[domain] ?? null }),
    [WS_METHODS.mailboxSaveDraft]: ({ mailId, reply }: MailSaveDraftInput) =>
      Effect.sync(() => {
        const draft = { reply, savedAt: currentSnapshot.now };
        savedDrafts.set(mailId, draft);
        return { outcome: "saved", draft } satisfies MailSaveDraftResult;
      }),
    [WS_METHODS.mailboxDone]: (_input: MailDoneInput) =>
      Effect.sync(
        () =>
          ({
            now: currentSnapshot.now,
            undoUntil: DateTime.formatIso(
              DateTime.add(DateTime.makeUnsafe(currentSnapshot.now), { seconds: 10 }),
            ),
          }) satisfies MailHeldResult,
      ),
    [WS_METHODS.mailboxUndo]: () => Effect.void,
    [WS_METHODS.mailboxGet]: (input: MailInput) => {
      if (nextGetEffect !== null) return nextGetEffect(input);
      const { mailId } = input;
      return Effect.sync(() => {
        const item =
          currentSnapshot.mails.find(({ id }) => id === mailId) ??
          currentSnapshot.closedWithWaitingReply?.find(({ id }) => id === mailId);
        if (!item) throw new Error(`Missing mail ${mailId}`);
        const messages: readonly [MailMessageView, ...Array<MailMessageView>] = options.messages?.[
          mailId
        ] ?? [
          {
            by: "agent",
            id: MailMessageId.make("00000000-0000-4000-8000-000000000091"),
            seq: 1,
            at: item.sentAt,
            body: "Check the release notes.",
            files: [],
          },
        ];
        const questions = messages[0].by === "agent" ? (messages[0].questions ?? []) : [];
        return {
          ...item,
          originalTitle: item.title,
          written: null,
          questions,
          combined: [],
          actions: [],
          panel: null,
          predictions: {},
          draft: savedDrafts.get(mailId) ?? null,
          about: [],
          closing: null,
          messages,
        } satisfies MailDetail;
      });
    },
    [WS_METHODS.mailboxDelay]: (input: MailDelayInput) => {
      delays.push(input);
      if (nextDelayEffect !== null) return nextDelayEffect(input);
      return Effect.promise(() => delayAnswer);
    },
    [WS_METHODS.subscribeServerConfig]: serverConfigStream,
    [WS_METHODS.mailboxSubscribe]: subscribeMailbox,
    [WS_METHODS.mailboxClosed]: (input: MailClosedInput) =>
      Effect.sync(() => {
        closedRequests.push(input);
        return (
          closedPages.get(input.cursor ?? "") ?? {
            mails: [],
            icons: {},
            nextCursor: null,
          }
        );
      }),
  };

  const session: RpcSession = {
    client: client as unknown as WsRpcProtocolClient,
    initialConfig: Effect.succeed(testServerConfig),
    subscribeServerConfig: serverConfigStream,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };

  const target = new PrimaryConnectionTarget({
    environmentId,
    label: machineLabel,
    httpBaseUrl: window.location.origin,
    wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
  });

  const layerRegistry = Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      const entry = {
        target,
        enabled: true,
        unsupportedReason: undefined,
      } as unknown as ConnectionCatalogEntry;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(
          Option.some<PreparedConnection>({
            environmentId,
            label: machineLabel,
            httpBaseUrl: window.location.origin,
            socketUrl: window.location.origin.replace(/^http/, "ws"),
            httpAuthorization: null,
            target,
          }),
        ),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const provideStream = <A, E, R>(_id: unknown, stream: Stream.Stream<A, E, R>) =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      return EnvironmentRegistry.EnvironmentRegistry.of({
        entries: yield* SubscriptionRef.make(new Map([[environmentId, entry]])),
        networkStatus: yield* SubscriptionRef.make("online" as const),
        run: <A, E, R>(_id: unknown, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        runStream: provideStream,
        followStream: provideStream,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    }),
  );

  const layerCache = Layer.succeed(Persistence.EnvironmentCacheStore, {
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
  } as unknown as Persistence.EnvironmentCacheStore["Service"]);

  const http = layerRemoteHttpClient(async () =>
    Response.json({
      authenticated: true,
      auth: testServerConfig.auth,
      scopes: options.scopes ?? AuthStandardClientScopes,
    }),
  );
  const testLayer = EnvironmentServers.layer({}).pipe(
    Layer.provideMerge(Layer.mergeAll(layerRegistry, layerCache, AssetUrlMinter.layer)),
    Layer.provideMerge(Layer.merge(Runtime.layer, http)),
  );

  const registry = appAtomRegistry;
  registry.reset();
  registry.ensureNode(connectionAtomRuntime.layer).setInitialValue(testLayer as never);
  const release = registry.mount(connectionAtomRuntime.layer);

  return {
    registry,
    delays,
    setDelayHandler(
      handler: ((input: MailDelayInput) => Effect.Effect<void, MailboxDelayTestError>) | null,
    ) {
      nextDelayEffect = handler;
    },
    setGetHandler(
      handler: ((input: MailInput) => Effect.Effect<MailDetail, MailboxGetTestError>) | null,
    ) {
      nextGetEffect = handler;
    },
    holdDelayAnswer() {
      const { promise, resolve } = Promise.withResolvers<void>();
      delayAnswer = promise;
      return resolve;
    },
    closedRequests,
    setClosedPages(pages: ReadonlyArray<readonly [string, MailClosedPage]>) {
      closedPages = new Map(pages);
    },
    pushSnapshot(next: Partial<MailboxSnapshot>) {
      currentSnapshot = { ...emptySnapshot, ...next };
      for (const subscriber of subscribers) Queue.offerUnsafe(subscriber, currentSnapshot);
    },
    [Symbol.dispose]() {
      clearHeldMails();
      release();
      registry.reset();
    },
  };
}

export function mail(
  id: string,
  title: string,
  status: MailSummary["status"],
  extra?: Partial<MailSummary>,
): MailSummary {
  return {
    id: MailId.make(id),
    revision: 1,
    kind: "decision",
    title,
    origin: {
      arrivedOver: { via: "this_machine", machine: machineLabel },
      claimed: {
        environmentId,
        machine: machineLabel,
        origin: "internal",
        thread: { threadId: "thread:1" as never, title: "release-bot" },
      },
    },
    sentAt: "2026-12-25T10:00:00.000Z",
    queuedAt: "2026-12-25T11:00:00.000Z",
    status,
    opened: true,
    questionCount: 0,
    fileCount: 0,
    ...extra,
  };
}
