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
  type MailboxSnapshot,
  type MailClosedInput,
  type MailClosedPage,
  type MailDetail,
  MailId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ServerConfig,
  type MailSummary,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import "~/index.css";
import * as Runtime from "~/lib/runtime";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { closeAnsweredMail } from "./MailAnswered";
import { MailboxPage } from "./MailboxPage";
import { MailQueue } from "./MailQueue";
import { OpenMail } from "./OpenMail";

const environmentId = EnvironmentId.make("environment:mail");

const emptySnapshot: MailboxSnapshot = {
  now: "2026-12-25T12:00:00.000Z",
  mails: [],
  newIcons: {},
  counts: { open: 0, incoming: 0 },
  closedRevision: 0,
  stuck: [],
};

const testServerConfig: ServerConfig = {
  ...Schema.decodeSync(ServerConfig)({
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
    providers: [],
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

function createMailboxHarness(
  initialSnapshot: Partial<MailboxSnapshot> = {},
  initialClosedPages: ReadonlyArray<readonly [string, MailClosedPage]> = [],
  openedMail?: MailDetail,
) {
  closeAnsweredMail();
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

  const client = {
    [WS_METHODS.subscribeServerConfig]: serverConfigStream,
    [WS_METHODS.mailboxSubscribe]: subscribeMailbox,
    [WS_METHODS.mailboxGet]: () =>
      openedMail === undefined ? Effect.never : Effect.succeed(openedMail),
    [WS_METHODS.mailboxOpened]: () => Effect.void,
    [WS_METHODS.mailboxLeft]: () => Effect.void,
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
    closedRequests,
    setClosedPages(pages: ReadonlyArray<readonly [string, MailClosedPage]>) {
      closedPages = new Map(pages);
    },
    pushSnapshot(next: Partial<MailboxSnapshot>) {
      currentSnapshot = { ...emptySnapshot, ...next };
      for (const subscriber of subscribers) Queue.offerUnsafe(subscriber, currentSnapshot);
    },
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
}

function mail(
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
      arrivedOver: { via: "this_machine", machine: "Office" },
      claimed: {
        environmentId,
        machine: "Office",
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

function stubManualIntersectionObserver() {
  let active: {
    readonly target: Element;
    readonly callback: IntersectionObserverCallback;
    readonly observer: IntersectionObserver;
  } | null = null;

  class ManualIntersectionObserver {
    constructor(readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      active = {
        target,
        callback: this.callback,
        observer: this as unknown as IntersectionObserver,
      };
    }
    unobserve() {}
    disconnect() {
      active = null;
    }
  }

  vi.stubGlobal("IntersectionObserver", ManualIntersectionObserver);
  return {
    trigger() {
      if (active === null) throw new Error("No observed sentinel");
      active.callback(
        [{ target: active.target, isIntersecting: true } as IntersectionObserverEntry],
        active.observer,
      );
    },
    [Symbol.dispose]: () => vi.unstubAllGlobals(),
  };
}

describe("MailAnswered", () => {
  it("opens the closed list under the queue, loads pages on scroll, and steps by keyboard", async () => {
    using observer = stubManualIntersectionObserver();
    const openMail = mail("00000000-0000-4000-8000-000000000001", "Approve staging", {
      state: "open",
    });
    const closedNewest = mail("00000000-0000-4000-8000-000000000002", "Release 1.4", {
      state: "closed",
      outcome: "answered",
      closedAt: "2026-12-25T11:50:00.000Z",
    });
    const closedSecond = mail("00000000-0000-4000-8000-000000000003", "Staging checks", {
      state: "closed",
      outcome: "done",
      closedAt: "2026-12-25T11:30:00.000Z",
    });
    const closedOlder = mail("00000000-0000-4000-8000-000000000004", "Older audit", {
      state: "closed",
      outcome: "answered",
      closedAt: "2026-12-25T10:30:00.000Z",
    });
    using harness = createMailboxHarness(
      { mails: [openMail], counts: { open: 1, incoming: 0 }, closedRevision: 1 },
      [
        ["", { mails: [closedNewest, closedSecond], icons: {}, nextCursor: "cursor-2" }],
        ["cursor-2", { mails: [closedOlder], icons: {}, nextCursor: null }],
      ],
    );

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <MailQueue />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await expect.element(screen.getByRole("link", { name: /Approve staging/ })).toBeInTheDocument();
    const answeredButton = screen.getByRole("button", { name: "Answered", exact: true });
    await expect.element(answeredButton).toBeInTheDocument();
    expect(harness.closedRequests).toEqual([]);

    await userEvent.click(answeredButton);

    await expect.element(screen.getByRole("list", { name: "Answered mail" })).toBeInTheDocument();
    const firstRow = screen.getByRole("link", { name: /Release 1.4/ });
    const secondRow = screen.getByRole("link", { name: /Staging checks/ });
    await expect.element(firstRow).toBeInTheDocument();
    await expect.element(secondRow).toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: /Older audit/ })).not.toBeInTheDocument();
    expect(harness.closedRequests).toEqual([{}]);

    observer.trigger();
    await expect.element(screen.getByRole("link", { name: /Older audit/ })).toBeInTheDocument();
    expect(harness.closedRequests).toEqual([{}, { cursor: "cursor-2" }]);

    const rowLinks = [...screen.container.querySelectorAll("ul a")].map((el) => el.textContent);
    expect(rowLinks[0]).toContain("Release 1.4");
    expect(rowLinks[1]).toContain("Staging checks");
    expect(rowLinks[2]).toContain("Older audit");

    (firstRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(secondRow.element());
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(firstRow.element());
  });

  it("returns to the queue from the header button and on Escape", async () => {
    const openMail = mail("00000000-0000-4000-8000-000000000001", "Approve staging", {
      state: "open",
    });
    const closedMail = mail("00000000-0000-4000-8000-000000000002", "Release 1.4", {
      state: "closed",
      outcome: "answered",
      closedAt: "2026-12-25T11:50:00.000Z",
    });
    using harness = createMailboxHarness(
      { mails: [openMail], counts: { open: 1, incoming: 0 }, closedRevision: 1 },
      [["", { mails: [closedMail], icons: {}, nextCursor: null }]],
    );

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <MailQueue />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await userEvent.click(screen.getByRole("button", { name: "Answered", exact: true }));
    await expect.element(screen.getByRole("link", { name: /Release 1.4/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Mail", exact: true }));
    await expect.element(screen.getByRole("link", { name: /Approve staging/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Answered", exact: true }));
    await expect.element(screen.getByRole("link", { name: /Release 1.4/ })).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("link", { name: /Approve staging/ })).toBeInTheDocument();
  });

  it("keeps the empty mailbox state with Answered under it, and says when no closed mail exists", async () => {
    using harness = createMailboxHarness(
      { mails: [], counts: { open: 0, incoming: 0 }, closedRevision: 0 },
      [["", { mails: [], icons: {}, nextCursor: null }]],
    );

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider defaultOpen={false}>
          <MailboxPage />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await expect.element(screen.getByText("Mailbox empty")).toBeInTheDocument();
    const answeredButton = screen.getByRole("button", { name: "Answered", exact: true });
    await expect.element(answeredButton).toBeInTheDocument();

    await userEvent.click(answeredButton);
    await expect.element(screen.getByText("No answered mail yet.")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Mail", exact: true }));
    await expect.element(screen.getByText("Mailbox empty")).toBeInTheDocument();
  });

  it("follows when a closed mail gets a message from the agent and returns to the queue", async () => {
    const reopenedId = "00000000-0000-4000-8000-000000000010";
    const staysClosedId = "00000000-0000-4000-8000-000000000011";
    const reopenedClosed = mail(reopenedId, "Database cutover", {
      state: "closed",
      outcome: "answered",
      closedAt: "2026-12-25T11:50:00.000Z",
    });
    const staysClosed = mail(staysClosedId, "Staging checks", {
      state: "closed",
      outcome: "done",
      closedAt: "2026-12-25T11:00:00.000Z",
    });
    using harness = createMailboxHarness(
      { mails: [], counts: { open: 0, incoming: 0 }, closedRevision: 1 },
      [["", { mails: [reopenedClosed, staysClosed], icons: {}, nextCursor: null }]],
    );

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <MailQueue />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await userEvent.click(screen.getByRole("button", { name: "Answered", exact: true }));
    await expect
      .element(screen.getByRole("link", { name: /Database cutover/ }))
      .toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: /Staging checks/ })).toBeInTheDocument();

    const reopenedOpen = mail(
      reopenedId,
      "Database cutover",
      { state: "open" },
      { queuedAt: "2026-12-25T12:05:00.000Z" },
    );
    harness.setClosedPages([["", { mails: [staysClosed], icons: {}, nextCursor: null }]]);
    harness.pushSnapshot({
      mails: [reopenedOpen],
      counts: { open: 1, incoming: 0 },
      closedRevision: 2,
    });

    await expect
      .element(screen.getByRole("link", { name: /Database cutover/ }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: /Staging checks/ })).toBeInTheDocument();
    expect(harness.closedRequests).toEqual([{}, {}]);

    await userEvent.click(screen.getByRole("button", { name: "Mail", exact: true }));
    await expect
      .element(screen.getByRole("link", { name: /Database cutover/ }))
      .toBeInTheDocument();
  });
});

it("shows an open mail's amount when its text leaves the amount out", async () => {
  const summary = mail(
    "00000000-0000-4000-8000-000000000020",
    "Run the full evaluation?",
    { state: "open" },
    { kind: "money", amount: "$420" },
  );
  const detail: MailDetail = {
    ...summary,
    icon: undefined,
    originalTitle: summary.title,
    written: null,
    questions: [],
    combined: [],
    actions: [],
    panel: null,
    predictions: {},
    draft: null,
    messages: [
      {
        id: "message-1" as never,
        seq: 1 as never,
        at: summary.sentAt,
        by: "agent",
        body: "The small run passed.",
        files: [],
      },
    ],
    about: [],
    closing: null,
  };
  using harness = createMailboxHarness(
    { mails: [summary], counts: { open: 1, incoming: 0 } },
    [],
    detail,
  );

  await using screen = await render(
    <RegistryContext.Provider value={harness.registry}>
      <SidebarProvider>
        <OpenMail environmentId={environmentId} mailId={summary.id} queue={[summary]} />
      </SidebarProvider>
    </RegistryContext.Provider>,
    { router: "/mailbox" },
  );

  await expect.element(screen.getByText("The small run passed.")).toBeVisible();
  await expect.element(screen.getByText(/ · \$420$/)).toBeVisible();
});
