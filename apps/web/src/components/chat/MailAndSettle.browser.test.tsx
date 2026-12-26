import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  type MailDetail,
  MailId,
  MailMessageId,
  type OrchestrationV2MailAndSettle,
  ThreadId,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { useMessages } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { render } from "../../../test/render";
import { planComposerTurn } from "../ChatView.logic";
import { MailDetailsButton } from "../mailbox/MailDetailsCard";
import { ChatHeader } from "./ChatHeader";
import { ComposerBannerStack } from "./ComposerBannerStack";
import {
  mailAndSettleFailureBannerItem,
  mailAndSettleWaitingForInputBannerItem,
} from "./MailAndSettleBanner";
import { MailAndSettleToggle } from "./MailAndSettleToggle";
import {
  disarmMailAndSettle,
  readMailAndSettleArm,
  toggleMailAndSettle,
  useMailAndSettleArmed,
} from "./mailAndSettleArms";
import { SettledThreadStatusLine } from "./ThreadStatusLine";

const environmentId = EnvironmentId.make("environment:acme");
const threadId = ThreadId.make("thread:release-blockers");
const mailId = MailId.make("00000000-0000-4000-8000-000000000077");

function createRegistry(options?: {
  readonly inApp?: boolean;
  readonly shell?: {
    readonly title: string;
    readonly settledOverride: "settled" | "active" | null;
    readonly mailAndSettle?: OrchestrationV2MailAndSettle | null;
  } | null;
}) {
  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    atoms.push(atom);
    return Atom.initialValue(atom, value);
  };
  const presentations = new Map<EnvironmentId, EnvironmentPresentation>();
  if (options?.inApp !== false) {
    const target = new PrimaryConnectionTarget({
      environmentId,
      label: "Acme Workstation",
      httpBaseUrl: window.location.origin,
      wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
    });
    presentations.set(environmentId, {
      entry: { target, enabled: true } as unknown as EnvironmentPresentation["entry"],
      connection: {
        phase: "connected",
        error: null,
        traceId: null,
      } as unknown as EnvironmentPresentation["connection"],
      serverConfig: null,
      refusedRouteIds: [],
    });
  }
  const ref = scopeThreadRef(environmentId, threadId);
  const registry = AtomRegistry.make({
    initialValues: [
      seed(environmentPresentations.presentationsAtom, presentations),
      seed(
        environmentThreadShells.threadShellAtom(ref),
        (options?.shell ?? null) as EnvironmentThreadShell | null,
      ),
    ],
  });
  for (const atom of atoms) registry.mount(atom);
  return registry;
}

function ToggleHarness({ threadKey, compact = false }: { threadKey: string; compact?: boolean }) {
  const armed = useMailAndSettleArmed(threadKey);
  return (
    <MailAndSettleToggle
      armed={armed}
      compact={compact}
      disabled={false}
      onToggle={() => {
        toggleMailAndSettle(threadKey);
      }}
    />
  );
}

function makeMailDetail(overrides?: Partial<MailDetail>): MailDetail {
  return {
    id: mailId,
    revision: 1,
    kind: "update",
    title: "Release blockers for v2.4",
    originalTitle: "Release blockers for v2.4",
    origin: {
      arrivedOver: { via: "this_machine", machine: "Acme Workstation" },
      claimed: {
        environmentId,
        machine: "Acme Workstation",
        origin: "internal",
        thread: { threadId, title: "Check release blockers" },
      },
    },
    sentAt: "2026-12-25T10:00:00.000Z",
    queuedAt: "2026-12-25T10:00:00.000Z",
    status: { state: "open" },
    opened: true,
    questionCount: 0,
    fileCount: 0,
    icon: undefined,
    written: null,
    questions: [],
    combined: [],
    actions: [],
    panel: null,
    predictions: {},
    draft: null,
    messages: [
      {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000078"),
        seq: 1 as never,
        at: "2026-12-25T10:00:00.000Z",
        by: "agent",
        body: "All release checks passed except one flaky migration lock.",
        files: [],
      },
    ],
    about: [],
    closing: null,
    senderSelfSettled: true,
    ...overrides,
  };
}

describe("Mail & settle UI", () => {
  it("queues armed sends behind an active turn instead of steering or restarting", () => {
    const base = {
      messageText: "Figure out what is blocking v2.4 and send it to my mailbox.",
      sendQueuesBehindSetup: false,
      isServerThread: true,
      activeMessageCount: 2,
      sendEnvMode: "local" as const,
      worktreePath: null,
      activeThreadBranch: null,
      projectIsGitRepo: false,
      isScratchProject: false,
      resumeCompactionTokens: null,
      keepFullHistory: false,
      phase: "running" as const,
      freshContext: false,
    };

    expect(
      planComposerTurn({ ...base, dispatchMode: "steer", mailAndSettle: true }).turnDispatchMode,
    ).toBe("queue");
    expect(
      planComposerTurn({ ...base, dispatchMode: "restart", mailAndSettle: true }).turnDispatchMode,
    ).toBe("queue");
    expect(
      planComposerTurn({ ...base, dispatchMode: "auto", mailAndSettle: true }).turnDispatchMode,
    ).toBe("auto");
    expect(
      planComposerTurn({ ...base, dispatchMode: "steer", mailAndSettle: false }).turnDispatchMode,
    ).toBe("steer");
  });

  it("toggles Mail & settle from the composer button and stays in sync with the arm store", async () => {
    const threadKey = "environment:acme::thread:toggle-1";
    disarmMailAndSettle(threadKey);

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ToggleHarness threadKey={threadKey} />
      </RegistryContext.Provider>,
    );

    const button = screen.getByRole("button", { name: "Mail & settle" });
    await expect.element(button).toHaveAttribute("aria-pressed", "false");
    await expect.element(button).toHaveAttribute("data-armed", "false");
    await expect.element(screen.getByText("Mail & settle")).toBeVisible();

    await userEvent.click(button);
    await expect.element(button).toHaveAttribute("aria-pressed", "true");
    await expect.element(button).toHaveAttribute("data-armed", "true");
    expect(readMailAndSettleArm(threadKey)).toBeDefined();

    toggleMailAndSettle(threadKey);
    await expect.element(button).toHaveAttribute("aria-pressed", "false");

    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ToggleHarness threadKey={threadKey} compact />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByRole("button", { name: "Mail & settle" })).toBeVisible();
    await expect.element(screen.getByText("Mail & settle")).not.toBeInTheDocument();
  });

  it("shows ChatHeader badge only for armed and pending_settle states", async () => {
    const registry = createRegistry();
    const renderHeader = (mailAndSettle: OrchestrationV2MailAndSettle | null) => (
      <RegistryContext.Provider value={registry}>
        <ChatHeader
          activeThreadEnvironmentId={environmentId}
          activeThreadId={threadId}
          activeThreadTitle="Check release blockers"
          isServerThread
          activeProject={null}
          parentThreadLink={null}
          onOpenThread={() => {}}
          rightPanelOpen={false}
          onNewThreadInProject={() => {}}
          mailAndSettle={mailAndSettle}
        />
      </RegistryContext.Provider>
    );

    await using screen = await render(
      renderHeader({ state: "armed", armedAt: "2026-12-25T10:00:00.000Z" }),
    );
    await expect.element(screen.getByText("Mail & settle")).toBeVisible();

    await screen.rerender(
      renderHeader({
        state: "pending_settle",
        mailId,
        mailboxEnvironmentId: environmentId,
        mailTitle: "Release blockers for v2.4",
        requestedAt: "2026-12-25T10:01:00.000Z",
      }),
    );
    const pendingLink = screen.getByRole("link", { name: "Mailed · settling" });
    await expect.element(pendingLink).toBeVisible();
    await expect.element(pendingLink).toHaveAttribute("href", `/mailbox/${mailId}`);

    await screen.rerender(
      renderHeader({
        state: "settled",
        mailId,
        mailboxEnvironmentId: environmentId,
        mailTitle: "Release blockers for v2.4",
        settledAt: "2026-12-25T10:02:00.000Z",
      }),
    );
    await expect.element(screen.getByText("Mail & settle")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Mailed · settling")).not.toBeInTheDocument();

    await screen.rerender(
      renderHeader({
        state: "failed",
        reason: "turn_failed",
        message: "Turn failed before this thread could mail and settle.",
        failedAt: "2026-12-25T10:02:00.000Z",
      }),
    );
    await expect.element(screen.getByText("Mail & settle")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Mailed · settling")).not.toBeInTheDocument();
  });

  it("shows Mailed & settled provenance with Open mail and Un-settle on settled threads", async () => {
    const onUnsettle = vi.fn();
    await using screen = await render(
      <SettledThreadStatusLine
        settledAt="2026-12-25T10:02:00.000Z"
        mailAndSettle={{
          state: "settled",
          mailId,
          mailboxEnvironmentId: environmentId,
          mailTitle: "Release blockers for v2.4",
          settledAt: "2026-12-25T10:02:00.000Z",
        }}
        isUnsettling={false}
        actionDisabled={false}
        onAction={onUnsettle}
      />,
    );

    await expect.element(screen.getByText(/Mailed & settled/)).toBeVisible();
    const openMail = screen.getByRole("link", { name: "Open mail" });
    await expect.element(openMail).toBeVisible();
    await expect.element(openMail).toHaveAttribute("href", `/mailbox/${mailId}`);

    await userEvent.click(screen.getByRole("button", { name: "Un-settle" }));
    expect(onUnsettle).toHaveBeenCalledTimes(1);

    await screen.rerender(
      <SettledThreadStatusLine
        settledAt="2026-12-25T10:02:00.000Z"
        mailAndSettle={null}
        isUnsettling={false}
        actionDisabled={false}
        onAction={onUnsettle}
      />,
    );
    await expect.element(screen.getByText(/Mailed & settled/)).not.toBeInTheDocument();
    await expect.element(screen.getByText(/^Settled/)).toBeVisible();
  });

  it("renders MailAndSettle recovery banner with cause, action, and dismiss", async () => {
    const onReArm = vi.fn();
    const onDismiss = vi.fn();

    function BannerHarness({
      state,
    }: {
      readonly state: Extract<OrchestrationV2MailAndSettle, { readonly state: "failed" }>;
    }) {
      const m = useMessages();
      const item = mailAndSettleFailureBannerItem(
        {
          state,
          canOperateThread: true,
          onReArm,
          onDismiss,
        },
        m,
      );
      return (
        <div data-testid="banner-variant" data-variant={item.variant}>
          <ComposerBannerStack items={[item]} detached />
        </div>
      );
    }

    await using screen = await render(
      <BannerHarness
        state={{
          state: "failed",
          reason: "delivery_failed",
          message: "Mailbox delivery failed while offline.",
          failedAt: "2026-12-25T10:05:00.000Z",
        }}
      />,
    );
    await expect
      .element(screen.getByTestId("banner-variant"))
      .toHaveAttribute("data-variant", "error");
    await expect.element(screen.getByText("Could not deliver mail")).toBeVisible();
    await expect.element(screen.getByText("Mailbox delivery failed while offline.")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Arm next send" }));
    expect(onReArm).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "Dismiss mail and settle notice" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    await screen.rerender(
      <BannerHarness
        state={{
          state: "failed",
          reason: "needs_input",
          mailId,
          mailboxEnvironmentId: environmentId,
          mailTitle: "Release blockers for v2.4",
          message: "Mail was sent, but this thread is waiting for your input before it can settle.",
          failedAt: "2026-12-25T10:06:00.000Z",
        }}
      />,
    );
    await expect
      .element(screen.getByTestId("banner-variant"))
      .toHaveAttribute("data-variant", "warning");
    await expect.element(screen.getByText("Mailed, waiting for your input")).toBeVisible();
    const openMailLink = screen.getByRole("link", { name: "Open mail" });
    await expect.element(openMailLink).toHaveAttribute("href", `/mailbox/${mailId}`);
  });

  it("derives non-terminal waiting-for-input banner while armed or pending_settle has a pending request", async () => {
    function WaitingHarness({
      state,
      hasPendingRequest,
    }: {
      readonly state: Extract<
        OrchestrationV2MailAndSettle,
        { readonly state: "armed" | "pending_settle" }
      >;
      readonly hasPendingRequest: boolean;
    }) {
      const m = useMessages();
      const items = hasPendingRequest ? [mailAndSettleWaitingForInputBannerItem({ state }, m)] : [];
      return <ComposerBannerStack items={items} detached />;
    }

    await using screen = await render(
      <WaitingHarness
        state={{
          state: "armed",
          armedAt: "2026-12-25T10:00:00.000Z",
        }}
        hasPendingRequest
      />,
    );
    await expect.element(screen.getByText("Waiting for your input")).toBeVisible();
    await expect
      .element(screen.getByText("Answer the prompt below to mail and settle."))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Dismiss mail and settle notice" }))
      .not.toBeInTheDocument();

    await screen.rerender(
      <WaitingHarness
        state={{
          state: "pending_settle",
          mailId,
          mailboxEnvironmentId: environmentId,
          mailTitle: "Release blockers for v2.4",
          requestedAt: "2026-12-25T10:01:00.000Z",
        }}
        hasPendingRequest
      />,
    );
    await expect.element(screen.getByText("Mailed, waiting for your input")).toBeVisible();
    const openMail = screen.getByRole("link", { name: "Open mail" });
    await expect.element(openMail).toHaveAttribute("href", `/mailbox/${mailId}`);

    await screen.rerender(
      <WaitingHarness
        state={{
          state: "pending_settle",
          mailId,
          mailboxEnvironmentId: environmentId,
          mailTitle: "Release blockers for v2.4",
          requestedAt: "2026-12-25T10:01:00.000Z",
        }}
        hasPendingRequest={false}
      />,
    );
    await expect
      .element(screen.getByText("Mailed, waiting for your input"))
      .not.toBeInTheDocument();
  });

  it("shows Self-settled badge on the sender thread in MailDetailsCard and clears it once reopened", async () => {
    const settledRegistry = createRegistry({
      inApp: true,
      shell: {
        title: "Check release blockers",
        settledOverride: "settled",
        mailAndSettle: {
          state: "settled",
          mailId,
          mailboxEnvironmentId: environmentId,
          mailTitle: "Release blockers for v2.4",
          settledAt: "2026-12-25T10:02:00.000Z",
        },
      },
    });

    await using screen = await render(
      <RegistryContext.Provider value={settledRegistry}>
        <MailDetailsButton mail={makeMailDetail()} />
      </RegistryContext.Provider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Request details" }));
    await expect.element(page.getByText("Self-settled")).toBeVisible();

    const reopenedRegistry = createRegistry({
      inApp: true,
      shell: {
        title: "Check release blockers",
        settledOverride: null,
        mailAndSettle: null,
      },
    });
    await screen.rerender(
      <RegistryContext.Provider value={reopenedRegistry}>
        <MailDetailsButton mail={makeMailDetail()} />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByText("Self-settled")).not.toBeInTheDocument();

    const remoteRegistry = createRegistry({ inApp: true, shell: null });
    await screen.rerender(
      <RegistryContext.Provider value={remoteRegistry}>
        <MailDetailsButton mail={makeMailDetail()} />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByText("Self-settled")).toBeVisible();

    await screen.rerender(
      <RegistryContext.Provider value={remoteRegistry}>
        <MailDetailsButton
          mail={makeMailDetail({
            messages: [
              ...makeMailDetail().messages,
              {
                id: MailMessageId.make("00000000-0000-4000-8000-000000000079"),
                seq: 2,
                at: "2026-12-25T10:10:00.000Z",
                by: "user",
                lastSeen: 1,
                surface: "web",
                reply: {
                  text: "Please check the lock timeout.",
                  answers: {},
                  comments: [],
                  files: [],
                },
                delivery: { reached: "thread", at: "2026-12-25T10:10:01.000Z" },
              },
            ],
          })}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByText("Self-settled")).not.toBeInTheDocument();
  });
});
