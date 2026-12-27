import { RegistryContext } from "@effect/atom-react";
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
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import {
  EnvironmentId,
  type MailDetail,
  MailId,
  MailMessageId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerConfig,
  ServerProvider,
  TrimmedNonEmptyString,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import * as Runtime from "~/lib/runtime";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { OpenMail } from "./OpenMail";

const environmentId = EnvironmentId.make("environment:mail-original");

const decodeServerProvider = Schema.decodeSync(ServerProvider);
const decodeServerConfig = Schema.decodeSync(ServerConfig);

const neonProvider: ServerProvider = decodeServerProvider({
  driver: ProviderDriverKind.make("antigravity"),
  instanceId: ProviderInstanceId.make("antigravity"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-25T12:00:00.000Z",
  models: [
    {
      slug: "gemini-4-neon",
      name: "Neon",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
});

function createHarness(
  mails: ReadonlyArray<MailDetail>,
  providers: ReadonlyArray<ServerProvider> = [neonProvider],
) {
  const byId = new Map(mails.map((mail) => [mail.id, mail]));
  const serverConfig: ServerConfig = {
    ...decodeServerConfig({
      environment: {
        environmentId,
        label: "Office",
        platform: { os: "linux", arch: "x64" },
        serverVersion: APP_VERSION,
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: { repositoryIdentity: true, mailbox: true },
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
      providers,
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/workspace/.t3/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
      },
      settings: {},
      threadSnapshotPagination: true,
      threadResumeCompletionMarker: true,
      shellResumeCompletionMarker: true,
    }),
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  };

  const serverConfigStream = () =>
    Stream.make({
      version: 1 as const,
      type: "snapshot" as const,
      config: serverConfig,
    }).pipe(Stream.concat(Stream.never));

  const client = {
    [WS_METHODS.subscribeServerConfig]: serverConfigStream,
    [WS_METHODS.mailboxSubscribe]: () => Stream.never,
    [WS_METHODS.mailboxGet]: ({ mailId }: { mailId: MailId }) => {
      const detail = byId.get(mailId);
      return detail === undefined ? Effect.never : Effect.succeed(detail);
    },
    [WS_METHODS.mailboxOpened]: () => Effect.void,
    [WS_METHODS.mailboxLeft]: () => Effect.void,
    [WS_METHODS.mailboxSaveDraft]: () => Effect.succeed({ outcome: "saved", draft: null }),
  };

  const session: RpcSession = {
    client: client as unknown as WsRpcProtocolClient,
    initialConfig: Effect.succeed(serverConfig),
    subscribeServerConfig: serverConfigStream,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };

  const target = new PrimaryConnectionTarget({
    environmentId,
    label: "Office",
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
            label: "Office",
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

  const testLayer = EnvironmentServers.layer({}).pipe(
    Layer.provideMerge(Layer.mergeAll(layerRegistry, layerCache)),
    Layer.provideMerge(Runtime.layer),
  );

  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(connectionAtomRuntime.layer, testLayer as never)],
  });

  return {
    registry,
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
}

function makeMail(overrides: Partial<MailDetail> = {}): MailDetail {
  const id = overrides.id ?? MailId.make("00000000-0000-4000-8000-000000000101");
  return {
    id,
    revision: 1,
    kind: "decision",
    title: "External staging token & policy?",
    originalTitle: "Requesting 24h read-only staging webhook token for Q4 audit",
    written: {
      title: "External staging token & policy?",
      message: "Meridian wants a 24-hour read-only staging token for Q4 SOC2 evidence.",
      writtenBy: "antigravity/gemini-4-neon",
    },
    origin: {
      arrivedOver: { via: "this_machine", machine: "Office" },
      claimed: {
        environmentId,
        machine: "Office",
        origin: "external",
        client: "meridian-audit",
        project: { title: "northstar-api" },
      },
    },
    risk: "High",
    sentAt: "2026-12-25T11:58:00.000Z",
    ...(overrides.status?.state === "incoming" ? {} : { queuedAt: "2026-12-25T11:58:00.000Z" }),
    status: { state: "open" },
    opened: true,
    questionCount: 0,
    fileCount: 0,
    icon: undefined,
    questions: [],
    combined: [],
    actions: [],
    panel: null,
    predictions: {},
    draft: null,
    messages: [
      {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000201"),
        seq: 1,
        at: "2026-12-25T11:58:00.000Z",
        by: "agent",
        body: "Raw agent request: please grant webhooks:health:read scoped to 198.51.100.42/32 for 24 hours.",
        files: [],
      },
    ],
    about: [],
    closing: null,
    ...overrides,
  };
}

describe("OpenMail original message view", () => {
  it("shows summary by default, switches to original title and text via Request details, and switches back", async () => {
    const detail = makeMail({
      draft: {
        savedAt: "2026-12-25T11:59:00.000Z",
        reply: {
          text: "",
          answers: {},
          comments: [
            {
              id: TrimmedNonEmptyString.make("comment-1"),
              seq: 1,
              text: "Keep it IP-pinned.",
              on: {
                what: "text",
                file: null,
                quote: "24-hour read-only staging token",
                start: 17,
                end: 48,
                prefix: "Meridian wants a ",
                suffix: " for Q4 SOC2 evidence.",
              },
            },
            {
              id: TrimmedNonEmptyString.make("comment-2"),
              seq: 1,
              text: "Confirm read-only scope.",
              on: {
                what: "text",
                file: null,
                quote: "webhooks:health:read",
                start: 33,
                end: 53,
                prefix: "Raw agent request: please grant ",
                suffix: " scoped to 198.51.100.42/32 for 24 hours.",
              },
            },
          ],
          files: [],
        },
      },
    });
    using harness = createHarness([detail]);

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <OpenMail environmentId={environmentId} mailId={detail.id} queue={[detail]} />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await expect
      .element(screen.getByRole("heading", { level: 1, name: "External staging token & policy?" }))
      .toBeVisible();
    await expect
      .element(
        screen.getByText("Meridian wants a 24-hour read-only staging token for Q4 SOC2 evidence."),
      )
      .toBeVisible();
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector(
          '[data-mail-comment-slot] [data-mail-inline-comment="comment-1"]',
        ),
      ).not.toBeNull();
      expect(
        screen.container.querySelector(
          '[data-mail-unresolved-comments] [data-mail-inline-comment="comment-2"]',
        ),
      ).not.toBeNull();
    });
    await expect.element(screen.getByText("Showing original message")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Request details" }));
    await expect.element(page.getByRole("heading", { name: "Message" })).toBeVisible();
    await expect.element(page.getByText("By Neon")).toBeVisible();
    const originalButton = page.getByRole("button", { name: "Original message" });
    await expect.element(originalButton).toBeVisible();

    await userEvent.click(originalButton);

    await expect.element(page.getByRole("heading", { name: "Message" })).not.toBeInTheDocument();
    await expect.element(screen.getByText("Showing original message")).toBeVisible();
    await expect
      .element(
        screen.getByRole("heading", {
          level: 1,
          name: "Requesting 24h read-only staging webhook token for Q4 audit",
        }),
      )
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Raw agent request: please grant webhooks:health:read scoped to 198.51.100.42/32 for 24 hours.",
        ),
      )
      .toBeVisible();
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector(
          '[data-mail-unresolved-comments] [data-mail-inline-comment="comment-1"]',
        )?.textContent,
      ).toContain("Keep it IP-pinned.");
      expect(
        screen.container.querySelector(
          '[data-mail-comment-slot] [data-mail-inline-comment="comment-2"]',
        )?.textContent,
      ).toContain("Confirm read-only scope.");
    });

    await userEvent.click(screen.getByRole("button", { name: "View summarized message" }));

    await expect.element(screen.getByText("Showing original message")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("heading", { level: 1, name: "External staging token & policy?" }))
      .toBeVisible();
    await expect
      .element(
        screen.getByText("Meridian wants a 24-hour read-only staging token for Q4 SOC2 evidence."),
      )
      .toBeVisible();
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector(
          '[data-mail-comment-slot] [data-mail-inline-comment="comment-1"]',
        ),
      ).not.toBeNull();
      expect(
        screen.container.querySelector(
          '[data-mail-unresolved-comments] [data-mail-inline-comment="comment-2"]',
        ),
      ).not.toBeNull();
    });

    await userEvent.click(screen.getByRole("button", { name: "Request details" }));
    await userEvent.click(page.getByRole("button", { name: "Original message" }));
    await expect.element(screen.getByText("Showing original message")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Request details" }));
    await userEvent.click(
      page.getByRole("region", { name: "Message" }).getByRole("button", {
        name: "View summarized message",
      }),
    );
    await expect.element(screen.getByText("Showing original message")).not.toBeInTheDocument();
    await expect.element(page.getByRole("heading", { name: "Message" })).not.toBeInTheDocument();
  });

  it("hides the Message section when there is no summary and shows the writer notice while summarizing", async () => {
    const unsummarized = makeMail({
      id: MailId.make("00000000-0000-4000-8000-000000000102"),
      title: "Agent original title",
      originalTitle: "Agent original title",
      written: null,
      status: { state: "incoming", waitsFor: "writer" },
    });
    using harness = createHarness([unsummarized]);

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <OpenMail environmentId={environmentId} mailId={unsummarized.id} queue={[unsummarized]} />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await expect
      .element(screen.getByRole("heading", { level: 1, name: "Agent original title" }))
      .toBeVisible();
    await expect
      .element(screen.getByText("Being summarized. Until then, this is the agent's own message."))
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Raw agent request: please grant webhooks:health:read scoped to 198.51.100.42/32 for 24 hours.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByText("Showing original message")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Request details" }));
    await expect.element(page.getByRole("heading", { name: "Request details" })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Message" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Original message" }))
      .not.toBeInTheDocument();
  });

  it("formats unknown writer model slugs and resets back to summary when switching mails", async () => {
    const firstMail = makeMail({
      id: MailId.make("00000000-0000-4000-8000-000000000103"),
      written: {
        title: "First summary",
        message: "First summary body.",
        writtenBy: "claudeAgent/claude-haiku-5-5",
      },
      title: "First summary",
      originalTitle: "First raw title",
    });
    const secondMail = makeMail({
      id: MailId.make("00000000-0000-4000-8000-000000000104"),
      written: {
        title: "Second summary",
        message: "Second summary body.",
        writtenBy: "antigravity/gemini-4-neon",
      },
      title: "Second summary",
      originalTitle: "Second raw title",
    });
    using harness = createHarness([firstMail, secondMail], []);

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <OpenMail
            environmentId={environmentId}
            mailId={firstMail.id}
            queue={[firstMail, secondMail]}
          />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await userEvent.click(screen.getByRole("button", { name: "Request details" }));
    await expect.element(page.getByText("By Claude Haiku 5.5")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Original message" }));
    await expect
      .element(screen.getByRole("heading", { level: 1, name: "First raw title" }))
      .toBeVisible();

    await screen.rerender(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <OpenMail
            environmentId={environmentId}
            mailId={secondMail.id}
            queue={[firstMail, secondMail]}
          />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    await expect
      .element(screen.getByRole("heading", { level: 1, name: "Second summary" }))
      .toBeVisible();
    await expect.element(screen.getByText("Showing original message")).not.toBeInTheDocument();
  });
});
