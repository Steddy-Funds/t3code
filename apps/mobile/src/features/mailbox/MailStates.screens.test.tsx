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
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EMPTY_MAIL_REPLY, type AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  type MailCards,
  type MailDetail,
  MailFile,
  type MailFileView,
  type MailHeldResult,
  MailId,
  MailMessageId,
  type MailReply,
  type MailResultRow,
  type OpenMailQuestion,
  type ServerConfig,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  NavigationContext,
  type NavigationProp,
  type ParamListBase,
} from "@react-navigation/native";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { assetEnvironment } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { identityEnvironment, serverEnvironment } from "../../state/server";
import * as signedMessages from "../../state/signedMessages";
import { environmentSession } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { SettingsEnvironmentFilterProvider } from "../settings/settings-environment-filter";
import {
  closeFireVoiceRecorder,
  fireRecorderOpenAtom,
} from "../fire-and-forget/fireAndForgetRuntime";
import { fireTargetsAtom } from "../fire-and-forget/fireEnvironment";
import { FabScrollContext } from "../home/FabScrollContext";
import { AdaptiveWorkspaceContext } from "../layout/adaptive-workspace-context";
import { WorkspaceTabsProvider } from "../layout/workspace/WorkspaceTabsContext";
import { WorkspaceToolbar } from "../layout/workspace/WorkspaceToolbar";
import { deriveLayout } from "../../lib/layout";
import { clearMailDocumentTextCache } from "./documents/MailDocumentBody";
import { MailboxScreen } from "./MailboxScreen";
import { mailboxEnvironment, mailboxStateAtom, type MailboxState } from "./mailboxState";
import { MailClosedNotice, useMailClosedMeanwhile } from "./MailClosedNotice";
import { MailComposer } from "./MailComposer";
import { MailConversation } from "./MailConversation";
import { MailSigningBanner } from "./MailSigningBanner";
import { readMailDraft } from "./mailDraft";
import { MailPinsProvider } from "./MailPinsProvider";
import { MailQuestions } from "./MailQuestions";
import { MailBody, MailRouteScreen } from "./MailRouteScreen";
import { MailTextCommentsProvider } from "./MailTextComments";
import { type MailReplyControl, useMailReply } from "./useMailReply";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type MailboxView = Extract<MailboxState, { readonly state: "ready" }>["view"];

const ENV = EnvironmentId.make("env-mail-states");
const MAIL_ID = MailId.make("00000000-0000-4000-8000-000000000301");
const AT = IsoDateTime.make("2026-12-25T20:00:00.000Z");
const UNDO_UNTIL = IsoDateTime.make("2026-12-25T20:00:10.000Z");
const HELD_RESULT: MailHeldResult = { now: AT, undoUntil: UNDO_UNTIL };

const origin = {
  arrivedOver: { via: "this_machine", machine: "desk" },
  claimed: {
    environmentId: ENV,
    machine: "desk",
    origin: "internal",
    client: "Underwriting",
  },
} as const;

const msgId = (n: number) =>
  MailMessageId.make(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);

const agentQuestion: OpenMailQuestion = {
  id: "deploy",
  header: "Deploy",
  question: "Ship to staging?",
  options: [{ label: "Yes" }, { label: "No" }],
};

const secondAgentQuestion: OpenMailQuestion = {
  id: "notify",
  header: "Notify",
  question: "Post in Slack?",
  options: [{ label: "Yes" }, { label: "No" }],
};

const policyQuestion = (overrides: Partial<OpenMailQuestion> = {}): OpenMailQuestion => ({
  id: "policy-agent:rule-1",
  header: "Standing rule",
  question: "Allow staging deploys without asking next time?",
  options: [{ label: "Always" }, { label: "Ask me" }],
  askedBy: "policy_agent",
  ...overrides,
});

function makeMailDetail(overrides: Partial<MailDetail> = {}): MailDetail {
  const messages: MailDetail["messages"] = overrides.messages ?? [
    {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Ready for approval.",
      files: [],
      questions: [],
    },
  ];
  return {
    id: MAIL_ID,
    revision: 1,
    kind: "decision",
    status: { state: "open" },
    title: "Staging deploy",
    originalTitle: "Staging deploy",
    sentAt: AT,
    opened: true,
    origin,
    messages,
    questionCount: 0,
    fileCount: 0,
    questions: [],
    actions: [],
    combined: [],
    predictions: {},
    about: [],
    panel: null,
    written: null,
    closing: null,
    draft: null,
    ...overrides,
  } as unknown as MailDetail;
}

function makeControl(
  mail: MailDetail,
  overrides: Partial<MailReplyControl> = {},
): MailReplyControl {
  const firstQuestions = mail.messages[0]?.by === "agent" ? (mail.messages[0].questions ?? []) : [];
  return {
    mailRef: { environmentId: ENV, mailId: mail.id },
    mail,
    agent: "Underwriting",
    messages: mail.messages,
    seen: 1,
    questions: firstQuestions,
    usersTurn: true,
    canReply: true,
    awayReason: null,
    sending: false,
    reply: EMPTY_MAIL_REPLY,
    isEmpty: true,
    uploads: [],
    notice: null,
    dismissNotice: vi.fn(),
    setNoticeError: vi.fn(),
    chips: [],
    takesDone: false,
    setText: vi.fn(),
    setAnswer: vi.fn(),
    removeFile: vi.fn(),
    addFiles: vi.fn(),
    stopUpload: vi.fn(),
    send: vi.fn(async () => undefined),
    finish: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as MailReplyControl;
}

function makeRegistry(options?: {
  readonly mail?: MailDetail;
  readonly guidelinesText?: string | null;
  readonly knownEnvironments?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly threadTitles?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
  }>;
}) {
  const registry = AtomRegistry.make();
  const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  const entries = new Map<EnvironmentId, ConnectionCatalogEntry>();
  for (const env of options?.knownEnvironments ?? []) {
    entries.set(env.environmentId, {
      target: {
        environmentId: env.environmentId,
        label: env.label,
      },
    } as unknown as ConnectionCatalogEntry);
    hold(
      environmentCatalog.stateAtom(env.environmentId),
      AsyncResult.success(AVAILABLE_CONNECTION_STATE),
    );
    hold(serverEnvironment.configValueAtom(env.environmentId), null);
  }
  hold(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  hold(mobilePreferencesAtom, AsyncResult.success({}));
  hold(environmentCatalog.catalogValueAtom, { isReady: true, entries });
  hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  hold(serverEnvironment.configValueAtom(ENV), {
    environment: {
      environmentId: ENV,
      label: "desk",
      capabilities: { mailbox: true, mailboxDelay: true },
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
    },
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [],
  } as unknown as ServerConfig);
  hold(
    environmentSession.sessionStateAtom(ENV),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "session",
      },
      scopes: [AuthOrchestrationOperateScope],
    }),
  );
  hold(mailboxStateAtom, {
    state: "ready",
    environmentId: ENV,
    name: "desk",
    away: null,
    view: {
      mails: [],
      counts: { open: 1, incoming: 0 },
      icons: {},
      closedRevision: 1,
      stuck: [],
    } as unknown as MailboxView,
  });
  if (options?.mail !== undefined) {
    hold(
      mailboxEnvironment.mail({ environmentId: ENV, input: { mailId: options.mail.id } }),
      AsyncResult.success(options.mail),
    );
  }
  if (options?.guidelinesText !== undefined) {
    hold(
      mailboxEnvironment.guidelines({ environmentId: ENV, input: {} }),
      AsyncResult.success({ text: options.guidelinesText }),
    );
  }
  for (const thread of options?.threadTitles ?? []) {
    hold(
      environmentThreadShells.threadShellAtom(
        scopeThreadRef(thread.environmentId, thread.threadId),
      ),
      { title: thread.title } as unknown as EnvironmentThreadShell,
    );
  }
  return registry;
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

async function renderNode(node: ReactNode, registry = makeRegistry()) {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(
      <RegistryContext value={registry}>
        <AppearancePreferencesProvider>{node}</AppearancePreferencesProvider>
      </RegistryContext>,
    );
  });
  return container;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearMailDocumentTextCache();
  if (root !== null) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("MailQuestions policy agent section", () => {
  it("separates the policy agent's question, shows where answers go, and omits a duplicate Policy agent header", async () => {
    const duplicateHeaderPolicy = policyQuestion({ header: "Policy agent" });
    const message: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Review staging deploy",
      files: [],
      questions: [agentQuestion, secondAgentQuestion, duplicateHeaderPolicy],
    };
    const setAnswer = vi.fn();
    const mail = makeMailDetail({
      messages: [message],
      questions: [agentQuestion, secondAgentQuestion, duplicateHeaderPolicy],
    });
    const control = makeControl(mail, { setAnswer });

    const dom = await renderNode(<MailQuestions control={control} message={message} />);

    const policySection = dom.querySelector('[aria-label="Policy agent"]');
    expect(policySection).not.toBeNull();
    expect(policySection!.textContent).toContain("Policy agent");
    expect(policySection!.textContent).toContain("Goes to your policy thread, not Underwriting");
    expect(policySection!.textContent).toContain("Allow staging deploys without asking next time?");
    // Heading "Policy agent" is shown once in the banner and omitted as a duplicate section eyebrow.
    expect(policySection!.textContent?.match(/Policy agent/g)).toHaveLength(1);

    // Selecting an option on the policy question routes through setAnswer with the policy question id.
    const alwaysRadio = policySection!.querySelector('[role="radio"][aria-label="Always"]');
    expect(alwaysRadio).not.toBeNull();
    await act(async () => {
      (alwaysRadio as HTMLElement).click();
    });
    expect(setAnswer).toHaveBeenCalledWith("policy-agent:rule-1", { picked: ["Always"] });
  });

  it("keeps a distinct policy question header visible beneath the policy agent banner", async () => {
    const customHeaderPolicy = policyQuestion({ header: "Standing rule" });
    const message: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Review staging deploy",
      files: [],
      questions: [customHeaderPolicy],
    };
    const mail = makeMailDetail({
      messages: [message],
      questions: [customHeaderPolicy],
    });

    const dom = await renderNode(<MailQuestions control={makeControl(mail)} message={message} />);

    const policySection = dom.querySelector('[aria-label="Policy agent"]');
    expect(policySection?.textContent).toContain("Standing rule");
  });

  it("keeps the policy question answerable off the user's turn while locking agent questions and closed-other mails", async () => {
    const policyQ = policyQuestion({ id: "policy-agent:off-turn", header: "Standing rule" });
    const agentMsg: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Approve staging deploy?",
      files: [],
      questions: [agentQuestion, policyQ],
    };
    const answeredMail = makeMailDetail({
      id: MailId.make("00000000-0000-4000-8000-000000000311"),
      status: { state: "closed", outcome: "answered", closedAt: AT },
      draft: {
        reply: {
          ...EMPTY_MAIL_REPLY,
          answers: { [agentQuestion.id]: { picked: ["Yes"] } },
        },
        savedAt: AT,
      },
      messages: [
        agentMsg,
        {
          id: msgId(2),
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "desktop",
          reply: { ...EMPTY_MAIL_REPLY, text: "Approved on desktop" },
          delivery: { reached: "thread", at: AT },
        },
      ],
      questions: [agentQuestion, policyQ],
    });

    function LiveQuestionHarness(props: { readonly mail: MailDetail }) {
      const control = useMailReply({ environmentId: ENV, mailId: props.mail.id }, props.mail, {
        refresh: () => undefined,
        onSent: () => undefined,
      });
      return (
        <MailPinsProvider
          mailRef={control.mailRef}
          machine="desk"
          messages={props.mail.messages}
          comments={control.reply.comments}
          canComment={false}
          onChange={() => false}
        >
          <MailTextCommentsProvider
            mailId={props.mail.id}
            messages={props.mail.messages}
            comments={control.reply.comments}
            canComment={false}
            onChange={() => false}
          >
            <output data-answers={JSON.stringify(control.reply.answers)} />
            <MailQuestions control={control} message={agentMsg} />
            <MailComposer control={control} bottomInset={0} />
          </MailTextCommentsProvider>
        </MailPinsProvider>
      );
    }

    const readAnswers = (rootEl: HTMLElement) =>
      JSON.parse(rootEl.querySelector("output")!.getAttribute("data-answers") ?? "{}") as Record<
        string,
        unknown
      >;

    const dom = await renderNode(
      <LiveQuestionHarness mail={answeredMail} />,
      makeRegistry({ mail: answeredMail }),
    );

    // Agent question locks off the user's turn and its stale draft answer is stripped.
    const yesRadio = dom.querySelector<HTMLElement>('[role="radio"][aria-label="Yes"]')!;
    expect(yesRadio.getAttribute("aria-disabled")).toBe("true");
    expect(readAnswers(dom)[agentQuestion.id]).toBeUndefined();

    // Policy question stays answerable in closed:answered and enables Send.
    const policySection = dom.querySelector('[aria-label="Policy agent"]')!;
    const alwaysRadio = policySection.querySelector<HTMLElement>(
      '[role="radio"][aria-label="Always"]',
    )!;
    expect(alwaysRadio.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => {
      alwaysRadio.click();
    });
    expect(readAnswers(dom)).toEqual({
      [policyQ.id]: { picked: ["Always"] },
    });
    const sendButton = dom.querySelector<HTMLElement>('[aria-label="Send"]')!;
    expect(sendButton.getAttribute("aria-disabled")).not.toBe("true");

    // Policy question also stays answerable in held:answered while agent questions stay locked.
    const heldAnsweredMail = makeMailDetail({
      id: MailId.make("00000000-0000-4000-8000-000000000313"),
      status: { state: "held", outcome: "answered", undoUntil: UNDO_UNTIL },
      messages: answeredMail.messages,
      questions: [agentQuestion, policyQ],
    });
    const heldDom = await renderNode(
      <LiveQuestionHarness key="held-answered" mail={heldAnsweredMail} />,
      makeRegistry({ mail: heldAnsweredMail }),
    );
    expect(
      heldDom
        .querySelector<HTMLElement>('[role="radio"][aria-label="Yes"]')!
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      heldDom
        .querySelector('[aria-label="Policy agent"]')!
        .querySelector<HTMLElement>('[role="radio"][aria-label="Always"]')!
        .getAttribute("aria-disabled"),
    ).not.toBe("true");

    // Withdrawn and done mails keep both agent and policy questions locked and strip draft policy answers.
    for (const [label, closedMail] of [
      [
        "withdrawn",
        makeMailDetail({
          id: MailId.make("00000000-0000-4000-8000-000000000312"),
          status: { state: "closed", outcome: "withdrawn", closedAt: AT },
          closing: { outcome: "withdrawn", closedAt: AT },
          draft: {
            reply: {
              ...EMPTY_MAIL_REPLY,
              answers: { [policyQ.id]: { picked: ["Always"] } },
            },
            savedAt: AT,
          },
          messages: [agentMsg],
          questions: [agentQuestion, policyQ],
        }),
      ],
      [
        "done",
        makeMailDetail({
          id: MailId.make("00000000-0000-4000-8000-000000000314"),
          status: { state: "closed", outcome: "done", closedAt: AT },
          closing: { outcome: "done", closedAt: AT, surface: "desktop" },
          draft: {
            reply: {
              ...EMPTY_MAIL_REPLY,
              answers: { [policyQ.id]: { picked: ["Always"] } },
            },
            savedAt: AT,
          },
          messages: [agentMsg],
          questions: [agentQuestion, policyQ],
        }),
      ],
    ] as const) {
      const closedDom = await renderNode(
        <LiveQuestionHarness key={label} mail={closedMail} />,
        makeRegistry({ mail: closedMail }),
      );
      const lockedAlways = closedDom
        .querySelector('[aria-label="Policy agent"]')!
        .querySelector<HTMLElement>('[role="radio"][aria-label="Always"]')!;
      expect(lockedAlways.getAttribute("aria-disabled")).toBe("true");
      expect(readAnswers(closedDom)).toEqual({});
      expect(
        closedDom.querySelector<HTMLElement>('[aria-label="Send"]')!.getAttribute("aria-disabled"),
      ).toBe("true");
    }
  });
});

describe("MailConversation policy answer labels and delivery outcomes", () => {
  it("labels answered policy questions and shows policyAnswer delivery outcomes without duplicating agent lines", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-25T20:02:00.000Z"));

    const customPolicy = policyQuestion({ id: "policy-agent:rule-1", header: "Standing rule" });
    const plainPolicy = policyQuestion({ id: "policy-agent:rule-2", header: "Policy agent" });
    const movedThread = {
      environmentId: EnvironmentId.make("env-policy"),
      threadId: ThreadId.make("thread-policy-moved"),
    };
    const messages: MailDetail["messages"] = [
      {
        id: msgId(1),
        seq: 1,
        at: AT,
        by: "agent",
        body: "Approve?",
        files: [],
        questions: [agentQuestion, customPolicy, plainPolicy],
      },
      {
        id: msgId(2),
        seq: 2,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: {
          ...EMPTY_MAIL_REPLY,
          answers: { [customPolicy.id]: { picked: ["Always"] } },
        },
        delivery: { reached: "not_yet" },
        policyAnswer: { reached: "not_yet" },
      },
      {
        id: msgId(3),
        seq: 3,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: {
          ...EMPTY_MAIL_REPLY,
          answers: { [plainPolicy.id]: { picked: ["Ask me"] } },
        },
        delivery: { reached: "moved_thread", at: AT, thread: movedThread },
        policyAnswer: { reached: "moved_thread", at: AT, thread: movedThread },
      },
      {
        id: msgId(4),
        seq: 4,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: {
          ...EMPTY_MAIL_REPLY,
          answers: {
            [agentQuestion.id]: { picked: ["Yes"] },
            [customPolicy.id]: { picked: ["Always"] },
          },
        },
        delivery: { reached: "thread", at: AT },
        policyAnswer: { reached: "nobody", at: AT, reason: "thread_deleted" },
      },
      {
        id: msgId(5),
        seq: 5,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: {
          ...EMPTY_MAIL_REPLY,
          text: "Wait a moment",
          answers: { [customPolicy.id]: { picked: ["Ask me"] } },
        },
        delivery: { reached: "not_yet" },
        policyAnswer: { reached: "not_yet" },
      },
    ];
    const mail = makeMailDetail({ messages });
    const dom = await renderNode(<MailConversation control={makeControl(mail)} machine="desk" />);

    // Answered policy questions are attributed to Policy agent without duplicating "Policy agent · Policy agent".
    expect(dom.textContent).toContain("Policy agent · Standing rule");
    expect(dom.textContent).not.toContain("Policy agent · Policy agent");

    // Policy-only waiting reply shows policy waiting copy and not the agent waiting copy.
    expect(dom.textContent).toContain("Waiting for the policy thread");
    expect(dom.textContent?.match(/Waiting for the policy thread/g)).toHaveLength(1);

    // Mixed waiting reply shows agent waiting copy and keeps policyAnswer quiet while waiting.
    expect(dom.textContent).toContain("Goes to desk when it's back");
    expect(dom.textContent?.match(/Goes to desk when it's back/g)).toHaveLength(1);

    // Policy-only moved reply shows policy moved copy without duplicating the agent moved copy.
    expect(
      dom.querySelector(
        '[aria-label="Your answer to the policy agent went to its thread\'s new place"]',
      ),
    ).not.toBeNull();
    expect(dom.querySelector('[aria-label="Went to the thread\'s new place"]')).toBeNull();

    // Mixed reply whose policy thread was deleted surfaces the policyAnswer nobody notice.
    expect(dom.textContent).toContain(
      "Your answer to the policy agent reached nobody: its thread was deleted",
    );
  });

  it("renders the shield icon in sent bubbles only for questions asked by the policy agent", async () => {
    const lookalikeAgentQuestion: OpenMailQuestion = {
      id: "agent-lookalike",
      header: "Policy agent",
      question: "Confirm manual policy check?",
      options: [{ label: "Confirmed" }, { label: "Wait" }],
    };
    const realPolicy = policyQuestion({ id: "policy-agent:shield", header: "Standing rule" });
    const messages: MailDetail["messages"] = [
      {
        id: msgId(1),
        seq: 1,
        at: AT,
        by: "agent",
        body: "Two questions.",
        files: [],
        questions: [lookalikeAgentQuestion, realPolicy],
      },
      {
        id: msgId(2),
        seq: 2,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: {
          ...EMPTY_MAIL_REPLY,
          answers: {
            [lookalikeAgentQuestion.id]: { picked: ["Confirmed"] },
            [realPolicy.id]: { picked: ["Always"] },
          },
        },
        delivery: { reached: "thread", at: AT },
        policyAnswer: { reached: "thread", at: AT },
      },
    ];
    const mail = makeMailDetail({ messages });
    const dom = await renderNode(<MailConversation control={makeControl(mail)} machine="desk" />);

    const shields = dom.querySelectorAll('[data-symbol="shield"]');
    expect(shields).toHaveLength(1);
    const shieldRow = shields[0]!.parentElement?.parentElement;
    expect(shieldRow?.textContent).toContain("Policy agent · Standing rule");
    expect(dom.textContent).toContain("Confirmed");
    expect(dom.textContent).toContain("Always");
  });
});

describe("MailBody spend guidelines for mailIsMoney", () => {
  const renderMailBody = async (mail: MailDetail, guidelinesText: string) => {
    const registry = makeRegistry({ mail, guidelinesText });
    const control = makeControl(mail);
    return renderNode(
      <MailPinsProvider
        mailRef={control.mailRef}
        machine="desk"
        messages={mail.messages}
        comments={control.reply.comments}
        canComment={false}
        onChange={() => false}
      >
        <MailTextCommentsProvider
          mailId={mail.id}
          messages={mail.messages}
          comments={control.reply.comments}
          canComment={false}
          onChange={() => false}
        >
          <MailBody
            mail={mail}
            control={control}
            machine="desk"
            showOriginal={false}
            onShowSummary={vi.fn()}
          />
        </MailTextCommentsProvider>
      </MailPinsProvider>,
      registry,
    );
  };

  it("shows spend guidelines when a non-money mail carries an amount and hides them without one", async () => {
    const decisionWithAmount = makeMailDetail({
      kind: "decision",
      amount: "$42.00",
    });

    const domWithAmount = await renderMailBody(
      decisionWithAmount,
      "Approve recurring vendor renewals under $100.",
    );
    expect(domWithAmount.textContent).toContain("Spend guidelines");
    expect(domWithAmount.textContent).toContain("Approve recurring vendor renewals under $100.");

    const plainDecision = makeMailDetail({
      id: MailId.make("00000000-0000-4000-8000-000000000302"),
      kind: "decision",
    });

    const domPlain = await renderMailBody(
      plainDecision,
      "Approve recurring vendor renewals under $100.",
    );
    expect(domPlain.textContent).not.toContain("Spend guidelines");
  });
});

function ClosedNoticeHarness(props: { readonly mail: MailDetail; readonly onDismiss: () => void }) {
  const closed = useMailClosedMeanwhile(props.mail);
  if (closed === null) return null;
  return <MailClosedNotice mail={props.mail} closed={closed} onDismiss={props.onDismiss} />;
}

describe("MailClosedNotice withdrawal reason", () => {
  it("shows the agent's withdrawal reason attributed as the agent's note and omits it when absent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-25T20:05:00.000Z"));

    const withdrawnWithReason = makeMailDetail({
      status: { state: "closed", outcome: "withdrawn", closedAt: AT },
      closing: {
        outcome: "withdrawn",
        closedAt: AT,
        reason: "CI check failed after merge",
      },
    });
    const domWithReason = await renderNode(
      <ClosedNoticeHarness mail={withdrawnWithReason} onDismiss={vi.fn()} />,
    );
    expect(domWithReason.textContent).toContain("Withdrawn by Underwriting");
    expect(domWithReason.textContent).toContain('Agent\'s note: "CI check failed after merge"');

    const withdrawnWithoutReason = makeMailDetail({
      id: MailId.make("00000000-0000-4000-8000-000000000303"),
      status: { state: "closed", outcome: "withdrawn", closedAt: AT },
      closing: {
        outcome: "withdrawn",
        closedAt: AT,
      },
    });
    const domWithoutReason = await renderNode(
      <ClosedNoticeHarness mail={withdrawnWithoutReason} onDismiss={vi.fn()} />,
    );
    expect(domWithoutReason.textContent).toContain("Withdrawn by Underwriting");
    expect(domWithoutReason.textContent).not.toContain("Agent's note:");
  });

  it("omits policy answers from the closed banner and keeps the closing surface after a later policy-only reply", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-25T20:05:00.000Z"));

    const policyQ = policyQuestion({ id: "policy-agent:closed-check" });
    const agentMsg: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Approve staging deploy?",
      files: [],
      questions: [agentQuestion, policyQ],
    };

    // Case 1: Desktop reply had words + a policy answer — banner omits the policy pick.
    const openWordsMail = makeMailDetail({
      id: MailId.make("00000000-0000-4000-8000-000000000315"),
      messages: [agentMsg],
      questions: [agentQuestion, policyQ],
    });
    const registry1 = makeRegistry({ mail: openWordsMail });
    await renderNode(
      <ClosedNoticeHarness key="words-policy" mail={openWordsMail} onDismiss={vi.fn()} />,
      registry1,
    );
    const closedWordsPolicy = makeMailDetail({
      ...openWordsMail,
      status: { state: "closed", outcome: "answered", closedAt: AT },
      messages: [
        agentMsg,
        {
          id: msgId(10),
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "desktop",
          reply: {
            ...EMPTY_MAIL_REPLY,
            text: "Go ahead",
            answers: { [policyQ.id]: { picked: ["Always"] } },
          },
          delivery: { reached: "thread", at: AT },
        },
      ],
    });
    const dom1 = await renderNode(
      <ClosedNoticeHarness key="words-policy" mail={closedWordsPolicy} onDismiss={vi.fn()} />,
      registry1,
    );
    expect(dom1.textContent).toContain("Answered in the desktop app");
    expect(dom1.textContent).not.toContain("Always");

    // Case 2: Desktop reply had agent pick + policy pick, then mobile sent a policy-only reply.
    // Banner quotes the agent pick ("Yes"), omits the policy pick, and keeps the desktop surface.
    const openMixedMail = makeMailDetail({
      id: MailId.make("00000000-0000-4000-8000-000000000316"),
      messages: [agentMsg],
      questions: [agentQuestion, policyQ],
    });
    const registry2 = makeRegistry({ mail: openMixedMail });
    await renderNode(
      <ClosedNoticeHarness key="mixed-policy" mail={openMixedMail} onDismiss={vi.fn()} />,
      registry2,
    );
    const closedWithTrailingPolicy = makeMailDetail({
      ...openMixedMail,
      status: { state: "closed", outcome: "answered", closedAt: AT },
      messages: [
        agentMsg,
        {
          id: msgId(11),
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "desktop",
          reply: {
            ...EMPTY_MAIL_REPLY,
            answers: {
              [agentQuestion.id]: { picked: ["Yes"] },
              [policyQ.id]: { picked: ["Always"] },
            },
          },
          delivery: { reached: "thread", at: AT },
        },
        {
          id: msgId(12),
          seq: 3,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "mobile",
          reply: {
            ...EMPTY_MAIL_REPLY,
            answers: { [policyQ.id]: { picked: ["Ask me"] } },
          },
          delivery: { reached: "thread", at: AT },
          policyAnswer: { reached: "thread", at: AT },
        },
      ],
    });
    const dom2 = await renderNode(
      <ClosedNoticeHarness
        key="mixed-policy"
        mail={closedWithTrailingPolicy}
        onDismiss={vi.fn()}
      />,
      registry2,
    );
    expect(dom2.textContent).toContain('Answered in the desktop app · "Yes"');
    expect(dom2.textContent).not.toContain("Answered on your phone");
    expect(dom2.textContent).not.toContain("Always");
    expect(dom2.textContent).not.toContain("Ask me");
  });
});

describe("MailConversation link-access waits", () => {
  it("shows refused-link wait copy immediately with thread name when known, fallback when unknown, and policy-only waits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(AT));

    const remoteEnv = EnvironmentId.make("env-office");
    const unknownEnv = EnvironmentId.make("env-unlinked");
    const agentThreadId = ThreadId.make("thread-staging-rollout");
    const policyThreadId = ThreadId.make("thread-policy-home");
    const policyQ = policyQuestion();

    const messages: MailDetail["messages"] = [
      {
        id: msgId(1),
        seq: 1,
        at: AT,
        by: "agent",
        body: "Approve rollout?",
        files: [],
        questions: [agentQuestion, policyQ],
      },
      {
        id: msgId(2),
        seq: 2,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: { ...EMPTY_MAIL_REPLY, text: "Ship it" },
        delivery: {
          reached: "not_yet",
          waits: {
            reason: "link_access",
            thread: { environmentId: remoteEnv, threadId: agentThreadId },
          },
        },
      },
      {
        id: msgId(3),
        seq: 3,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: { ...EMPTY_MAIL_REPLY, text: "Follow-up" },
        delivery: {
          reached: "not_yet",
          waits: {
            reason: "link_access",
            thread: { environmentId: unknownEnv, threadId: ThreadId.make("thread-far") },
          },
        },
      },
      {
        id: msgId(4),
        seq: 4,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: {
          ...EMPTY_MAIL_REPLY,
          answers: { [policyQ.id]: { picked: ["Always"] } },
        },
        delivery: {
          reached: "not_yet",
          waits: {
            reason: "link_access",
            thread: { environmentId: remoteEnv, threadId: policyThreadId },
          },
        },
        policyAnswer: { reached: "not_yet" },
      },
      {
        id: msgId(5),
        seq: 5,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: { ...EMPTY_MAIL_REPLY, text: "Plain pending reply" },
        delivery: { reached: "not_yet" },
      },
    ];

    const mail = makeMailDetail({ messages });
    const registry = makeRegistry({
      knownEnvironments: [{ environmentId: remoteEnv, label: "Office" }],
      threadTitles: [
        { environmentId: remoteEnv, threadId: agentThreadId, title: "Staging rollout" },
        { environmentId: remoteEnv, threadId: policyThreadId, title: "Policy home" },
      ],
    });
    const navigate = vi.fn();
    const dispatch = vi.fn();
    const mockNav = makeTestNavigation({ navigate, dispatch });
    const dom = await renderNode(
      <NavigationContext value={mockNav}>
        <MailConversation control={makeControl(mail)} machine="desk" />
      </NavigationContext>,
      registry,
    );

    // Known linked machine: immediate wait notice with machine name, thread title, and Environments link.
    expect(dom.textContent).toContain("Waiting: the link to Office refused this answer");
    expect(dom.querySelector('[role="button"][aria-label="Staging rollout"]')).not.toBeNull();

    // Unknown machine: immediate fallback notice without thread link, still with Environments link.
    expect(dom.textContent).toContain("Waiting: another machine's link refused this answer");

    // Policy-only reply whose wait was recorded on delivery: immediate policy wait notice with policy thread title.
    expect(dom.textContent).toContain(
      "Your answer to the policy agent waits: the link to Office refused it",
    );
    expect(dom.querySelector('[role="button"][aria-label="Policy home"]')).not.toBeNull();

    // Environments settings buttons appear for all 3 link-access wait lines and push onto the stack.
    const envButtons = dom.querySelectorAll<HTMLElement>(
      '[role="button"][aria-label="Open environments"]',
    );
    expect(envButtons).toHaveLength(3);
    await act(async () => {
      envButtons[0]!.click();
    });
    expect(navigate).toHaveBeenCalledWith("SettingsEnvironments");
    expect(dispatch).not.toHaveBeenCalled();

    // Plain pending reply stays quiet within the initial 60s window.
    expect(dom.textContent).toContain("Plain pending reply");
    expect(dom.textContent).not.toContain("Goes to desk when it's back");
  });

  it("shows signed-only wait copy with thread link when known and omits the Environments link", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(AT));

    const remoteEnv = EnvironmentId.make("env-office");
    const unknownEnv = EnvironmentId.make("env-unlinked");
    const agentThreadId = ThreadId.make("thread-signed-agent");
    const policyThreadId = ThreadId.make("thread-signed-policy");
    const policyQ = policyQuestion();

    const messages: MailDetail["messages"] = [
      {
        id: msgId(101),
        seq: 1,
        at: AT,
        by: "agent",
        body: "Approve rollout?",
        files: [],
        questions: [agentQuestion, policyQ],
      },
      {
        id: msgId(102),
        seq: 2,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: { ...EMPTY_MAIL_REPLY, text: "Ship it" },
        delivery: {
          reached: "not_yet",
          waits: {
            reason: "signed_only",
            thread: { environmentId: remoteEnv, threadId: agentThreadId },
          },
        },
      },
      {
        id: msgId(103),
        seq: 3,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: { ...EMPTY_MAIL_REPLY, text: "Follow-up" },
        delivery: {
          reached: "not_yet",
          waits: {
            reason: "signed_only",
            thread: { environmentId: unknownEnv, threadId: ThreadId.make("thread-far") },
          },
        },
      },
      {
        id: msgId(104),
        seq: 4,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: {
          ...EMPTY_MAIL_REPLY,
          answers: { [policyQ.id]: { picked: ["Always"] } },
        },
        delivery: {
          reached: "not_yet",
          waits: {
            reason: "signed_only",
            thread: { environmentId: remoteEnv, threadId: policyThreadId },
          },
        },
        policyAnswer: { reached: "not_yet" },
      },
      {
        id: msgId(105),
        seq: 5,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: {
          ...EMPTY_MAIL_REPLY,
          answers: { [policyQ.id]: { picked: ["Ask me"] } },
        },
        delivery: {
          reached: "not_yet",
          waits: {
            reason: "signed_only",
            thread: { environmentId: unknownEnv, threadId: ThreadId.make("thread-far-policy") },
          },
        },
        policyAnswer: { reached: "not_yet" },
      },
    ];

    const mail = makeMailDetail({ messages });
    const registry = makeRegistry({
      knownEnvironments: [{ environmentId: remoteEnv, label: "Office" }],
      threadTitles: [
        { environmentId: remoteEnv, threadId: agentThreadId, title: "Staging rollout" },
        { environmentId: remoteEnv, threadId: policyThreadId, title: "Policy home" },
      ],
    });
    const dom = await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailConversation control={makeControl(mail)} machine="desk" />
      </NavigationContext>,
      registry,
    );

    expect(dom.textContent).toContain("Waiting: Office takes only signed messages");
    expect(dom.querySelector('[role="button"][aria-label="Staging rollout"]')).not.toBeNull();
    expect(dom.textContent).toContain("Waiting: another machine takes only signed messages");
    expect(dom.textContent).toContain(
      "Your answer to the policy agent waits: Office takes only signed messages",
    );
    expect(dom.querySelector('[role="button"][aria-label="Policy home"]')).not.toBeNull();
    expect(dom.textContent).toContain(
      "Your answer to the policy agent waits: another machine takes only signed messages",
    );
    expect(dom.querySelector('[role="button"][aria-label="Open environments"]')).toBeNull();
  });
});

interface AppRpcHandlers {
  getMail: (mailId: MailId) => MailDetail | Promise<MailDetail>;
  reply: (input: {
    readonly mails: ReadonlyArray<{
      readonly mailId: MailId;
      readonly messageId: MailMessageId;
      readonly lastSeen: number;
      readonly reply: MailReply;
    }>;
  }) => MailHeldResult;
  undo: (input: {
    readonly mails: ReadonlyArray<{
      readonly mailId: MailId;
      readonly messageId: MailMessageId | null;
    }>;
  }) => void;
}

function makeTestNavigation(overrides?: {
  readonly navigate?: ReturnType<typeof vi.fn>;
  readonly dispatch?: ReturnType<typeof vi.fn>;
  readonly goBack?: ReturnType<typeof vi.fn>;
  readonly setOptions?: (options: Record<string, unknown>) => void;
  readonly state?: {
    readonly index: number;
    readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>;
  };
}): NavigationProp<ParamListBase> {
  return {
    addListener: () => () => undefined,
    canGoBack: () => true,
    isFocused: () => true,
    getParent: () => undefined,
    getState: () => overrides?.state ?? { index: 0, routes: [] },
    dispatch: overrides?.dispatch ?? vi.fn(),
    goBack: overrides?.goBack ?? vi.fn(),
    navigate: overrides?.navigate ?? vi.fn(),
    setOptions: overrides?.setOptions ?? vi.fn(),
  } as unknown as NavigationProp<ParamListBase>;
}

const activeAppRpc: { current: AppRpcHandlers | null } = { current: null };
let appRpcInstalled = false;

async function installAppRpc(options: {
  readonly mail: MailDetail;
  readonly assets?: Readonly<Record<string, string>>;
  readonly handlers: AppRpcHandlers;
}) {
  activeAppRpc.current = options.handlers;
  if (!appRpcInstalled) {
    appRpcInstalled = true;
    const envRegistryLayer = Layer.effect(
      EnvironmentRegistry.EnvironmentRegistry,
      Effect.gen(function* () {
        const target = new PrimaryConnectionTarget({
          environmentId: ENV,
          label: "desk",
          httpBaseUrl: "https://desk.local",
          wsBaseUrl: "wss://desk.local",
        });
        const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
          desired: true,
          network: "online" as const,
          attempt: 1,
          generation: 1,
        });
        const session = yield* SubscriptionRef.make(
          Option.some({
            client: {
              [WS_METHODS.mailboxSubscribe]: () => Stream.never,
              [WS_METHODS.mailboxGet]: (input: { readonly mailId: MailId }) =>
                Effect.promise(() => Promise.resolve(activeAppRpc.current!.getMail(input.mailId))),
              [WS_METHODS.mailboxReply]: (input: Parameters<AppRpcHandlers["reply"]>[0]) =>
                Effect.sync(() => activeAppRpc.current!.reply(input)),
              [WS_METHODS.mailboxUndo]: (input: Parameters<AppRpcHandlers["undo"]>[0]) =>
                Effect.sync(() => {
                  activeAppRpc.current!.undo(input);
                  return { undone: true };
                }),
              [WS_METHODS.mailboxSaveDraft]: (input: { readonly reply: MailReply }) =>
                Effect.succeed({
                  outcome: "saved" as const,
                  draft: { reply: input.reply, savedAt: AT },
                }),
              [WS_METHODS.mailboxOpened]: () => Effect.void,
              [WS_METHODS.mailboxLeft]: () => Effect.void,
            },
            ready: Effect.void,
          } as unknown as RpcSession),
        );
        const prepared = yield* SubscriptionRef.make(
          Option.some({ httpBaseUrl: "https://desk.local" } as unknown as PreparedConnection),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state,
          session,
          prepared,
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map());
        const envRegistry = {
          entries,
          run: (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          stateChanges: () => SubscriptionRef.changes(supervisor.state),
        } satisfies Pick<
          EnvironmentRegistry.EnvironmentRegistry["Service"],
          "entries" | "run" | "followStream" | "stateChanges"
        >;
        return envRegistry as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      }),
    );

    const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
      appAtomRegistry.ensureNode(atom).setInitialValue(value);
      appAtomRegistry.mount(atom);
    };
    hold(
      connectionAtomRuntime.layer,
      Layer.mergeAll(
        envRegistryLayer,
        Layer.succeed(
          EnvironmentSessions.EnvironmentSessions,
          EnvironmentSessions.EnvironmentSessions.of({
            initialConfig: () => Stream.make(Option.none()),
            preparedConnection: () =>
              Stream.make(
                Option.some({
                  httpBaseUrl: "https://desk.local",
                } as unknown as PreparedConnection),
              ),
            transportSession: () => Stream.make(Option.none()),
            sessionGeneration: () => Stream.make(1),
            authorize: () => Effect.void,
          }),
        ),
      ) as never,
    );
    hold(mobilePreferencesAtom, AsyncResult.success({}));
    hold(environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() });
    hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
    hold(serverEnvironment.configValueAtom(ENV), {
      environment: {
        environmentId: ENV,
        label: "desk",
        capabilities: { mailbox: true, mailboxDelay: true },
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
      },
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [],
    } as unknown as ServerConfig);
    hold(
      environmentSession.preparedConnectionValueAtom(ENV),
      Option.some({ httpBaseUrl: "https://desk.local" } as unknown as PreparedConnection),
    );
    hold(
      environmentSession.transportSessionAtom(ENV),
      AsyncResult.success(Option.none<RpcSession>()),
    );
    hold(
      environmentSession.sessionStateAtom(ENV),
      AsyncResult.success({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "session",
        },
        scopes: [AuthOrchestrationOperateScope],
      }),
    );
    hold(mailboxStateAtom, {
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: null,
      view: {
        mails: [],
        counts: { open: 1, incoming: 0 },
        icons: {},
        closedRevision: 1,
        stuck: [],
      } as unknown as MailboxView,
    });
  }

  for (const [sha256, relativeUrl] of Object.entries(options.assets ?? {})) {
    const atom = assetEnvironment.createUrl({
      environmentId: ENV,
      input: {
        resource: {
          _tag: "mail-file",
          mailId: options.mail.id,
          sha256: MailFile.fields.sha256.make(sha256),
        },
      },
    });
    appAtomRegistry
      .ensureNode(atom)
      .setInitialValue(
        AsyncResult.success({ relativeUrl, expiresAt: Date.UTC(2030, 0, 1) }) as never,
      );
    appAtomRegistry.mount(atom);
  }
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("MailRouteScreen policy-only stay-open and combined card/doc/text/policy reply", () => {
  it("stays on the mail after a policy-only reply and leaves on a normal reply", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000321");
    const policyQ = policyQuestion({ id: "policy-agent:stay-open" });
    const agentMsg: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Approve staging deploy?",
      files: [],
      questions: [agentQuestion, policyQ],
    };
    let currentMail = makeMailDetail({
      id: mailId,
      messages: [agentMsg],
      questions: [agentQuestion, policyQ],
    });
    const postedReplies: Array<MailReply> = [];

    await installAppRpc({
      mail: currentMail,
      handlers: {
        getMail: () => currentMail,
        reply: (input) => {
          const sent = input.mails[0]!;
          postedReplies.push(sent.reply);
          currentMail = {
            ...currentMail,
            messages: [
              ...currentMail.messages,
              {
                id: sent.messageId,
                seq: currentMail.messages.length + 1,
                at: AT,
                by: "user",
                lastSeen: sent.lastSeen,
                surface: "mobile",
                reply: sent.reply,
                delivery: { reached: "not_yet" },
                undoUntil: UNDO_UNTIL,
              },
            ],
          };
          return HELD_RESULT;
        },
        undo: () => undefined,
      },
    });

    const goBack = vi.fn();
    const nav = makeTestNavigation({
      goBack,
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(mailId) } },
        ],
      },
    });

    const dom = await renderNode(
      <NavigationContext value={nav}>
        <MailRouteScreen
          route={
            {
              key: "mail-stay",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(mailId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();

    // Pick ONLY the policy question and send: stays on the mail (goBack NOT called, no floating Sent toast).
    const alwaysRadio = dom
      .querySelector('[aria-label="Policy agent"]')!
      .querySelector<HTMLElement>('[role="radio"][aria-label="Always"]')!;
    await act(async () => {
      alwaysRadio.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks();

    expect(postedReplies).toHaveLength(1);
    expect(postedReplies[0]!.answers).toEqual({ [policyQ.id]: { picked: ["Always"] } });
    expect(goBack).not.toHaveBeenCalled();
    expect(dom.textContent).not.toContain("Sent");

    // Pick the agent question and send: leaves the mail via goBack.
    const yesRadio = dom.querySelector<HTMLElement>('[role="radio"][aria-label="Yes"]')!;
    await act(async () => {
      yesRadio.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks();

    expect(postedReplies).toHaveLength(2);
    expect(postedReplies[1]!.answers).toEqual({ [agentQuestion.id]: { picked: ["Yes"] } });
    expect(goBack).toHaveBeenCalledTimes(1);
  });

  it("sends a card row comment, a document text comment, a body text comment, and a policy answer in one reply and restores all four on undo", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000322");
    const docSha = "a".repeat(64);
    const docMarkdown = "## Drain step\n\nDrain the worker queue before switching traffic.";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(docMarkdown, { status: 200 }));

    const resultRows: [MailResultRow, ...MailResultRow[]] = [
      {
        id: "r1",
        title: "Migration dry-run",
        state: "failed",
        group: "DB",
        detail: "Timeout on step 2",
      },
    ];
    const cards: MailCards = {
      checks: {
        title: "Release checks",
        preview: { show: "bullets", bullets: ["1 failed"], badge: "1 failed" },
        full: { preset: "results", rows: resultRows },
      },
    };
    const docFile: MailFileView = {
      sha256: docSha,
      name: "runbook.md",
      mimeType: "text/markdown",
      bytes: docMarkdown.length,
      state: "here",
    } as MailFileView;
    const policyQ = policyQuestion({ id: "policy-agent:combo-rule", header: "Standing rule" });
    const agentMsg: AgentMailMessage = {
      id: msgId(20),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Inspect [Release checks](card:checks) and verify the canary window before shipping.",
      files: [docFile],
      documents: [{ file: "runbook.md", title: "Rollout runbook" }],
      cards,
      questions: [policyQ],
    } as unknown as AgentMailMessage;

    const initialMail = makeMailDetail({
      id: mailId,
      messages: [agentMsg],
      questions: [policyQ],
    });
    let currentMail = initialMail;
    const postedReplies: Array<{
      readonly messageId: MailMessageId;
      readonly reply: MailReply;
    }> = [];
    const undoCalls: Array<MailMessageId | null> = [];

    await installAppRpc({
      mail: currentMail,
      assets: { [docSha]: `/assets/${docSha}` },
      handlers: {
        getMail: () => currentMail,
        reply: (input) => {
          const sent = input.mails[0]!;
          postedReplies.push({ messageId: sent.messageId, reply: sent.reply });
          currentMail = {
            ...currentMail,
            status: { state: "held", outcome: "answered", undoUntil: UNDO_UNTIL },
            messages: [
              ...currentMail.messages,
              {
                id: sent.messageId,
                seq: 2,
                at: AT,
                by: "user",
                lastSeen: sent.lastSeen,
                surface: "mobile",
                reply: sent.reply,
                delivery: { reached: "not_yet" },
                undoUntil: UNDO_UNTIL,
              },
            ],
          };
          return HELD_RESULT;
        },
        undo: (input) => {
          undoCalls.push(input.mails[0]!.messageId);
          currentMail = initialMail;
        },
      },
    });

    const nav = makeTestNavigation({
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(mailId) } },
        ],
      },
    });

    const dom = await renderNode(
      <NavigationContext value={nav}>
        <MailRouteScreen
          route={
            {
              key: "mail-combo",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(mailId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks(10);

    // 1. Add a comment on a results card row.
    const cardLink = Array.from(dom.querySelectorAll<HTMLAnchorElement>("a")).find(
      (anchor) => anchor.textContent === "Release checks",
    )!;
    await act(async () => {
      cardLink.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    const rowButton = Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find((el) =>
      el.textContent?.includes("Migration dry-run"),
    )!;
    await act(async () => {
      rowButton.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    await setInputValue(
      dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
      "Check step 2 timeout",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save comment"]')!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });

    // 2. Add a text comment on the document ("Rollout runbook").
    const markdownNodes = Array.from(dom.querySelectorAll<HTMLElement>("[data-enriched-markdown]"));
    const bodyNode = markdownNodes.find((node) => node.textContent?.includes("canary window"))!;
    const docNode = markdownNodes.find((node) =>
      node.textContent?.includes("Drain the worker queue"),
    )!;
    expect(bodyNode).toBeDefined();
    expect(docNode).toBeDefined();

    docNode.dataset.selectedText = "Drain the worker queue";
    docNode.dataset.selectedStart = "0";
    docNode.dataset.selectedEnd = "22";
    await act(async () => {
      docNode.querySelector<HTMLButtonElement>('[data-selection-menu-item="Comment"]')!.click();
    });
    await setInputValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Wait 60s for drain",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });

    // 3. Answer the policy question.
    const policyRadio = dom
      .querySelector('[aria-label="Policy agent"]')!
      .querySelector<HTMLElement>('[role="radio"][aria-label="Always"]')!;
    await act(async () => {
      policyRadio.click();
    });

    // 4. Open a text comment on the mail body and leave it open when Send is pressed.
    bodyNode.dataset.selectedText = "canary window";
    bodyNode.dataset.selectedStart = "35";
    bodyNode.dataset.selectedEnd = "48";
    await act(async () => {
      bodyNode.querySelector<HTMLButtonElement>('[data-selection-menu-item="Comment"]')!.click();
    });
    await setInputValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Extend canary window to 15m",
    );

    expect(dom.querySelector('input[aria-label^="Comment on"]')).not.toBeNull();
    expect(readMailDraft({ environmentId: ENV, mailId }, initialMail).comments).toHaveLength(2);
    expect(policyRadio.getAttribute("aria-selected")).toBe("true");

    // 5. Send ONCE with the last text comment still open and verify all four go out together.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks(10);

    expect(dom.querySelector('input[aria-label^="Comment on"]')).toBeNull();
    expect(postedReplies).toHaveLength(1);
    const sent = postedReplies[0]!;
    expect(sent.reply.answers).toEqual({ [policyQ.id]: { picked: ["Always"] } });
    expect(sent.reply.comments).toHaveLength(3);
    expect(sent.reply.comments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          on: expect.objectContaining({ what: "result", card: "checks", row: "r1" }),
          text: "Check step 2 timeout",
        }),
        expect.objectContaining({
          on: expect.objectContaining({ what: "text", file: "runbook.md" }),
          text: "Wait 60s for drain",
        }),
        expect.objectContaining({
          on: expect.objectContaining({ what: "text", quote: "canary window" }),
          text: "Extend canary window to 15m",
        }),
      ]),
    );
    const bodySentComment = sent.reply.comments.find(
      (comment) => comment.on.what === "text" && comment.on.file === null,
    );
    expect(bodySentComment?.text).toBe("Extend canary window to 15m");

    // 6. Undo the sent reply and verify all four return to the draft.
    const undoButton = dom.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]')!;
    expect(undoButton).not.toBeNull();
    await act(async () => {
      undoButton.click();
    });
    await flushMicrotasks(10);

    expect(undoCalls).toEqual([sent.messageId]);
    const restoredDraft = readMailDraft({ environmentId: ENV, mailId }, initialMail);
    expect(restoredDraft.answers).toEqual({ [policyQ.id]: { picked: ["Always"] } });
    expect(restoredDraft.comments.map((comment) => comment.text)).toEqual([
      "Check step 2 timeout",
      "Wait 60s for drain",
      "Extend canary window to 15m",
    ]);
    expect(dom.textContent).toContain("3 comments ready");
    expect(
      dom
        .querySelector('[aria-label="Policy agent"]')!
        .querySelector<HTMLElement>('[role="radio"][aria-label="Always"]')!
        .getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("renders signing failure retry actions, hides Send unsigned on strict hosts, warns on untrusted keys, and shows signedOnly wait detail", async () => {
    const recipientEnv = EnvironmentId.make("env-mail-strict");
    const mail = makeMailDetail({
      origin: {
        arrivedOver: { via: "this_machine", machine: "desk" },
        claimed: {
          environmentId: recipientEnv,
          machine: "office",
          origin: "internal",
          thread: { threadId: ThreadId.make("thread-strict"), title: "Strict thread" },
        },
      },
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Confirm?",
          files: [],
        },
        {
          id: msgId(2),
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "mobile",
          reply: { ...EMPTY_MAIL_REPLY, text: "Yes" },
          delivery: {
            reached: "not_yet",
            waits: {
              reason: "signed_only",
              thread: { environmentId: recipientEnv, threadId: ThreadId.make("thread-strict") },
              signedOnly: { reason: "unknown_key" },
            },
          },
        },
      ],
    });

    vi.spyOn(signedMessages, "useMobileSigningKeysLoadState").mockReturnValue({
      status: "ready",
      state: {
        supported: true,
        biometricAvailable: false,
        keys: [
          {
            fingerprint: "1111222233334444555566667777888899990000",
            keyId: "6666777788889999",
            person: "Akiva",
            github: "sircoolness",
            createdAt: AT,
            publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----",
            requireAuthentication: false,
          },
        ],
        defaultFingerprint: "1111222233334444555566667777888899990000",
        projectKeyOverrides: {},
        pendingProofs: [],
      },
    });
    const makeSigningRegistry = (signedMessagesOnly: boolean, mailboxSignedReplies = true) => {
      const reg = makeRegistry({
        knownEnvironments: [{ environmentId: recipientEnv, label: "Office" }],
      });
      const mailboxConfigAtom = serverEnvironment.configValueAtom(ENV);
      reg.ensureNode(mailboxConfigAtom).setInitialValue({
        environment: {
          environmentId: ENV,
          label: "desk",
          capabilities: {
            repositoryIdentity: true,
            mailbox: true,
            mailboxDelay: true,
            mailboxSignedReplies,
          },
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
        },
        settings: DEFAULT_SERVER_SETTINGS,
        providers: [],
      } as unknown as ServerConfig);
      reg.mount(mailboxConfigAtom);
      const config = {
        cwd: "/tmp",
        keybindingsConfigPath: "/tmp/kb.json",
        keybindings: [],
        issues: [],
        providers: [],
        availableEditors: [],
        settings: { ...DEFAULT_SERVER_SETTINGS, signedMessagesOnly },
        environment: {
          environmentId: recipientEnv,
          label: "Office",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "1.0.0",
          capabilities: {
            repositoryIdentity: true,
            signedMessages: true,
            mailboxSignedReplies: true,
          },
        },
      } as unknown as ServerConfig;
      const configAtom = serverEnvironment.configValueAtom(recipientEnv);
      reg.ensureNode(configAtom).setInitialValue(config);
      reg.mount(configAtom);
      const rosterAtom = identityEnvironment.rosterValue(recipientEnv);
      reg.ensureNode(rosterAtom).setInitialValue({ people: [], keys: [], loadedAt: AT } as never);
      reg.mount(rosterAtom);
      return reg;
    };
    let registry = makeSigningRegistry(false);

    // 1. Permissive host with signing failure: shows Retry, Send unsigned, and Dismiss.
    const retry = vi.fn();
    const dismiss = vi.fn();
    const dispatch = vi.fn();
    const mockNav = makeTestNavigation({ navigate: vi.fn(), dispatch });
    const dom = await renderNode(
      <NavigationContext value={mockNav}>
        <MailSigningBanner
          environmentId={ENV}
          mails={[mail]}
          signing={{ error: "Touch ID canceled", retry, dismiss }}
        />
      </NavigationContext>,
      registry,
    );
    expect(dom.textContent).toContain("Couldn't sign: Touch ID canceled");
    const tryAgain = dom.querySelector<HTMLElement>('[role="button"][aria-label="Try again"]');
    const sendUnsigned = dom.querySelector<HTMLElement>(
      '[role="button"][aria-label="Send unsigned"]',
    );
    const dismissBtn = dom.querySelector<HTMLElement>('[role="button"][aria-label="Dismiss"]');
    expect(tryAgain).not.toBeNull();
    expect(sendUnsigned).not.toBeNull();
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      tryAgain!.click();
      sendUnsigned!.click();
      dismissBtn!.click();
    });
    expect(retry).toHaveBeenNthCalledWith(1, false);
    expect(retry).toHaveBeenNthCalledWith(2, true);
    expect(dismiss).toHaveBeenCalledTimes(1);

    // 2. Permissive host with untrusted key and no error: shows untrusted warning.
    const untrustedDom = await renderNode(
      <NavigationContext value={mockNav}>
        <MailSigningBanner
          environmentId={ENV}
          mails={[mail]}
          signing={{ error: undefined, retry, dismiss }}
        />
      </NavigationContext>,
      registry,
    );
    await flushMicrotasks(5);
    expect(untrustedDom.textContent).toContain("Signing with an untrusted key");

    // 3. Strict host with signing failure: hides Send unsigned.
    registry = makeSigningRegistry(true);
    const strictFailDom = await renderNode(
      <NavigationContext value={mockNav}>
        <MailSigningBanner
          environmentId={ENV}
          mails={[mail]}
          signing={{ error: "Touch ID canceled", retry, dismiss }}
        />
      </NavigationContext>,
      registry,
    );
    expect(strictFailDom.querySelector('[role="button"][aria-label="Send unsigned"]')).toBeNull();
    expect(strictFailDom.querySelector('[role="button"][aria-label="Try again"]')).not.toBeNull();

    // 4. Strict host with untrusted key and no error: shows blocked alert + Identity button.
    const strictBlockedDom = await renderNode(
      <NavigationContext value={mockNav}>
        <MailSigningBanner
          environmentId={ENV}
          mails={[mail]}
          signing={{ error: undefined, retry, dismiss }}
        />
      </NavigationContext>,
      registry,
    );
    await flushMicrotasks(5);
    const identityBtn = strictBlockedDom.querySelector<HTMLElement>(
      '[role="button"][aria-label="Identity"]',
    );
    expect(identityBtn).not.toBeNull();
    await act(async () => {
      identityBtn!.click();
    });
    expect(dispatch).toHaveBeenCalledTimes(1);

    // 5. Older mailbox host without mailboxSignedReplies warns against a strict recipient even when the key is trusted.
    const olderMailboxRegistry = makeSigningRegistry(true, false);
    const trustedRosterAtom = identityEnvironment.rosterValue(recipientEnv);
    olderMailboxRegistry.ensureNode(trustedRosterAtom).setInitialValue({
      keys: [
        {
          role: "person",
          github: ["sircoolness"],
          person: "Akiva",
          fingerprint: "1111222233334444555566667777888899990000",
          publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----",
          pinnedAt: AT,
          manuallyPinned: true,
        },
      ],
    } as never);
    olderMailboxRegistry.mount(trustedRosterAtom);
    const olderMailboxDom = await renderNode(
      <NavigationContext value={mockNav}>
        <MailSigningBanner
          environmentId={ENV}
          mails={[mail]}
          signing={{ error: undefined, retry, dismiss }}
        />
      </NavigationContext>,
      olderMailboxRegistry,
    );
    expect(olderMailboxDom.textContent).toContain("This server requires a trusted signing key.");

    // 6. Multi-recipient blocked warning names the blocked machine, and disabled prop locks recovery buttons.
    const policyMail: MailDetail = {
      ...mail,
      policyTarget: { questionId: "policy-agent:rule-1", threadId: ThreadId.make("thread-pol") },
    };
    const multiRecipientDom = await renderNode(
      <NavigationContext value={mockNav}>
        <MailSigningBanner
          environmentId={ENV}
          mails={[policyMail]}
          signing={{ error: undefined, retry, dismiss }}
        />
      </NavigationContext>,
      registry,
    );
    expect(multiRecipientDom.textContent).toContain("Office:");

    const disabledDom = await renderNode(
      <NavigationContext value={mockNav}>
        <MailSigningBanner
          environmentId={ENV}
          mails={[mail]}
          disabled
          signing={{ error: "Touch ID canceled", retry, dismiss }}
        />
      </NavigationContext>,
      makeSigningRegistry(false),
    );
    expect(
      disabledDom
        .querySelector('[role="button"][aria-label="Try again"]')
        ?.getAttribute("aria-disabled"),
    ).toBe("true");

    // 7. DeliveryWaitLine appends mobile signedOnly rejection detail when reason !== "unsigned".
    const waitDom = await renderNode(
      <NavigationContext value={mockNav}>
        <MailConversation control={makeControl(mail)} machine="desk" />
      </NavigationContext>,
      registry,
    );
    expect(waitDom.textContent).toContain("·");
    expect(waitDom.textContent).toContain("Your signing key is not pinned on this server.");
  });

  it("renders a mail waiting on its agent without breaking and sends follow-ups without kind", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000399");
    const waitingMail = makeMailDetail({
      id: mailId,
      status: { state: "open", waitingOnAgent: AT },
      supportsReplyKind: true,
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Ready for approval.",
          files: [],
          questions: [],
        },
        {
          id: msgId(2),
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "web",
          kind: { is: "chat", by: "user" },
          reply: { text: "Check logs first", answers: {}, comments: [], files: [] },
          delivery: { reached: "thread", at: AT },
        },
      ],
    });
    const postedInputs: Array<Parameters<AppRpcHandlers["reply"]>[0]["mails"][number]> = [];

    await installAppRpc({
      mail: waitingMail,
      handlers: {
        getMail: () => waitingMail,
        reply: (input) => {
          postedInputs.push(input.mails[0]!);
          return HELD_RESULT;
        },
        undo: () => undefined,
      },
    });

    const nav = makeTestNavigation({
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(mailId) } },
        ],
      },
    });

    const dom = await renderNode(
      <NavigationContext value={nav}>
        <MailRouteScreen
          route={
            {
              key: "mail-waiting-agent",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(mailId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();

    expect(dom.textContent).toContain("Check logs first");
    const composer = dom.querySelector<HTMLInputElement>(
      'input[aria-label="Reply to Underwriting"]',
    )!;
    expect(composer).not.toBeNull();
    await setInputValue(composer, "Also check metrics");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks(10);

    expect(postedInputs).toHaveLength(1);
    expect(postedInputs[0]!.reply.text).toBe("Also check metrics");
    expect("kind" in postedInputs[0]!).toBe(false);
  });

  it("waits for catalog readiness on cold start and reports an unconnected mailbox machine", async () => {
    const missingEnv = EnvironmentId.make("env-not-connected");
    const mailId = MailId.make("00000000-0000-4000-8000-000000000399");
    const nav = makeTestNavigation({
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(missingEnv), mailId: String(mailId) } },
        ],
      },
    });
    const loadingRegistry = makeRegistry();
    loadingRegistry
      .ensureNode(environmentCatalog.catalogValueAtom)
      .setInitialValue({ isReady: false, entries: new Map() });
    loadingRegistry.mount(environmentCatalog.catalogValueAtom);

    const screen = (
      <NavigationContext value={nav}>
        <MailRouteScreen
          route={
            {
              key: "mail-missing-env",
              name: "Mail",
              params: { environmentId: String(missingEnv), mailId: String(mailId) },
            } as never
          }
        />
      </NavigationContext>
    );

    const loadingDom = await renderNode(screen, loadingRegistry);
    expect(loadingDom.textContent).not.toContain(
      "The mailbox machine isn't connected to this app.",
    );

    const readyRegistry = makeRegistry();
    const readyDom = await renderNode(screen, readyRegistry);
    expect(readyDom.textContent).toContain("This mail couldn't be opened");
    expect(readyDom.textContent).toContain("The mailbox machine isn't connected to this app.");
    expect(readyDom.querySelector('[aria-label="Open settings"]')).not.toBeNull();
  });

  it("keeps a mail closed by its agent on the page and in the list with a small line until leaving", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000401");
    let currentMail: MailDetail = makeMailDetail({
      id: mailId,
      title: "Migrate billing tables",
      status: { state: "open", waitingOnAgent: AT },
      supportsReplyKind: true,
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Ready to run the migration.",
          files: [],
          questions: [],
        },
        {
          id: msgId(2),
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "web",
          kind: { is: "chat", by: "user" },
          reply: { text: "Go ahead, run it.", answers: {}, comments: [], files: [] },
          delivery: { reached: "thread", at: AT },
        },
      ],
    });
    const postedInputs: Array<Parameters<AppRpcHandlers["reply"]>[0]["mails"][number]> = [];
    let pendingGet: {
      readonly promise: Promise<MailDetail>;
      readonly resolve: (mail: MailDetail) => void;
    } | null = null;

    await installAppRpc({
      mail: currentMail,
      handlers: {
        getMail: () => (pendingGet !== null ? pendingGet.promise : currentMail),
        reply: (input) => {
          postedInputs.push(input.mails[0]!);
          return HELD_RESULT;
        },
        undo: () => undefined,
      },
    });
    appAtomRegistry.ensureNode(mailboxStateAtom).setInitialValue({
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: null,
      view: {
        mails: [
          {
            id: mailId,
            revision: 1,
            kind: "decision",
            title: currentMail.title,
            origin: currentMail.origin,
            sentAt: AT,
            status: currentMail.status,
            opened: true,
            questionCount: 0,
            fileCount: 0,
          },
        ],
        counts: { open: 0, incoming: 0 },
        icons: {},
        closedRevision: 1,
        stuck: [],
      } as unknown as MailboxView,
    });

    const goBack = vi.fn();
    const nav = makeTestNavigation({
      goBack,
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(mailId) } },
        ],
      },
    });

    const mailAtom = mailboxEnvironment.mail({ environmentId: ENV, input: { mailId } });
    const dom = await renderNode(
      <NavigationContext value={nav}>
        <MailboxScreen sidebar selectedMailKey={`${ENV}:${mailId}`} />
        <MailRouteScreen
          route={
            {
              key: "mail-agent-closed",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(mailId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();

    expect(dom.textContent).toContain("With agent");
    expect(dom.textContent).toContain("The agent is on it");

    currentMail = {
      ...currentMail,
      revision: 2,
      status: {
        state: "closed",
        outcome: "answered",
        closedAt: UNDO_UNTIL,
        closedBy: "agent",
      },
    };
    let resolveGet!: (mail: MailDetail) => void;
    pendingGet = {
      promise: new Promise<MailDetail>((resolve) => {
        resolveGet = resolve;
      }),
      resolve: (mail) => resolveGet(mail),
    };
    await act(async () => {
      appAtomRegistry.ensureNode(mailboxStateAtom).setInitialValue({
        state: "ready",
        environmentId: ENV,
        name: "desk",
        away: null,
        view: {
          mails: [],
          counts: { open: 0, incoming: 0 },
          icons: {},
          closedRevision: 2,
          stuck: [],
        } as unknown as MailboxView,
      });
      appAtomRegistry.refresh(mailAtom);
    });
    await flushMicrotasks();

    expect(dom.textContent).toContain("Migrate billing tables");
    expect(dom.textContent).toContain("With agent");
    expect(dom.textContent).not.toContain("Mailbox empty");
    expect(dom.querySelector('[aria-label="Working mail"]')?.textContent).toContain(
      "Migrate billing tables",
    );
    expect(dom.querySelector('[aria-label="Mail waiting for you"]')).toBeNull();

    const release = pendingGet;
    pendingGet = null;
    await act(async () => {
      release.resolve(currentMail);
    });
    await flushMicrotasks(10);

    expect(goBack).not.toHaveBeenCalled();
    expect(dom.textContent).toContain("Closed by Underwriting");
    expect(dom.textContent).toContain("Closed by agent");
    expect(dom.querySelector('[aria-label="Working mail"]')?.textContent).toContain(
      "Closed by agent",
    );
    expect(dom.querySelector('[aria-label="Mail waiting for you"]')).toBeNull();
    expect(dom.textContent).not.toContain("The agent is on it");
    expect(dom.textContent).not.toContain("Answered in the web app");

    const composer = dom.querySelector<HTMLInputElement>(
      'input[aria-label="Reply to Underwriting"]',
    )!;
    await setInputValue(composer, "Also check the replica lag");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks(10);
    expect(postedInputs).toHaveLength(1);
    expect(postedInputs[0]!.reply.text).toBe("Also check the replica lag");

    const afterLeave = await renderNode(
      <NavigationContext value={nav}>
        <MailboxScreen sidebar selectedMailKey={null} />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();
    expect(afterLeave.textContent).toContain("Mailbox empty");
    expect(afterLeave.textContent).not.toContain("Closed by agent");
  });

  it("splits waiting-on-agent mails into a collapsible Working section and keeps it visible when the top queue is empty", async () => {
    const waitingId = MailId.make("00000000-0000-4000-8000-000000000411");
    const workingNewerId = MailId.make("00000000-0000-4000-8000-000000000412");
    const workingOlderId = MailId.make("00000000-0000-4000-8000-000000000413");
    const waitingSummary = {
      id: waitingId,
      revision: 1,
      kind: "decision" as const,
      title: "Approve staging",
      origin,
      sentAt: AT,
      queuedAt: IsoDateTime.make("2026-12-25T12:00:00.000Z"),
      status: { state: "open" as const },
      opened: false,
      questionCount: 0,
      fileCount: 0,
    };
    const workingNewer = {
      id: workingNewerId,
      revision: 1,
      kind: "decision" as const,
      title: "Deploy API",
      origin,
      sentAt: AT,
      queuedAt: IsoDateTime.make("2026-12-25T11:40:00.000Z"),
      status: {
        state: "open" as const,
        waitingOnAgent: IsoDateTime.make("2026-12-25T12:10:00.000Z"),
      },
      opened: true,
      questionCount: 0,
      fileCount: 0,
    };
    const workingOlder = {
      id: workingOlderId,
      revision: 1,
      kind: "decision" as const,
      title: "Audit billing",
      origin,
      sentAt: AT,
      queuedAt: IsoDateTime.make("2026-12-25T11:50:00.000Z"),
      status: {
        state: "open" as const,
        waitingOnAgent: IsoDateTime.make("2026-12-25T12:02:00.000Z"),
      },
      opened: true,
      questionCount: 0,
      fileCount: 0,
    };

    const setSnapshot = (mails: ReadonlyArray<typeof waitingSummary | typeof workingNewer>) => {
      appAtomRegistry.ensureNode(mailboxStateAtom).setInitialValue({
        state: "ready",
        environmentId: ENV,
        name: "desk",
        away: null,
        view: {
          mails,
          counts: {
            open: mails.filter(
              ({ status }) => status.state === "open" && !("waitingOnAgent" in status),
            ).length,
            incoming: 0,
          },
          icons: {},
          closedRevision: 1,
          stuck: [],
        } as unknown as MailboxView,
      });
    };

    setSnapshot([workingOlder, waitingSummary, workingNewer]);
    const nav = makeTestNavigation();
    const dom = await renderNode(
      <NavigationContext value={nav}>
        <MailboxScreen />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();

    const topList = dom.querySelector('[aria-label="Mail waiting for you"]');
    const workingList = dom.querySelector('[aria-label="Working mail"]');
    const workingToggle = [...dom.querySelectorAll<HTMLElement>('[role="button"]')].find(
      (el) => el.getAttribute("aria-expanded") !== null && el.textContent?.includes("Working"),
    );

    expect(topList?.textContent).toContain("Approve staging");
    expect(topList?.textContent).not.toContain("Deploy API");
    expect(topList?.textContent).not.toContain("Audit billing");
    expect(workingToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(workingToggle?.textContent).toContain("2");
    expect(workingList?.textContent).toContain("Deploy API");
    expect(workingList?.textContent).toContain("Audit billing");
    expect(workingList!.textContent!.indexOf("Deploy API")).toBeLessThan(
      workingList!.textContent!.indexOf("Audit billing"),
    );

    await act(async () => {
      workingToggle!.click();
    });
    await flushMicrotasks();
    expect(workingToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(dom.querySelector('[aria-label="Working mail"]')).toBeNull();

    await act(async () => {
      workingToggle!.click();
    });
    await flushMicrotasks();
    expect(workingToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(dom.querySelector('[aria-label="Working mail"]')).not.toBeNull();

    await act(async () => {
      setSnapshot([workingNewer]);
    });
    await flushMicrotasks();

    expect(dom.textContent).not.toContain("Mailbox empty");
    expect(dom.textContent).toContain("Nothing waiting for you");
    expect(dom.querySelector('[aria-label="Mail waiting for you"]')).toBeNull();
    expect(dom.querySelector('[aria-label="Working mail"]')?.textContent).toContain("Deploy API");

    await act(async () => {
      setSnapshot([]);
    });
    await flushMicrotasks();

    expect(dom.textContent).toContain("Mailbox empty");
    expect(dom.querySelector('[aria-label="Working mail"]')).toBeNull();
  });

  it("keeps an older Working row below newer Working rows when its agent closes it while open", async () => {
    const newerId = MailId.make("00000000-0000-4000-8000-000000000421");
    const olderId = MailId.make("00000000-0000-4000-8000-000000000422");
    const newerWaitingAt = IsoDateTime.make("2026-12-25T20:10:00.000Z");
    const olderWaitingAt = IsoDateTime.make("2026-12-25T20:02:00.000Z");
    const closedLaterAt = IsoDateTime.make("2026-12-25T20:20:00.000Z");
    const newerSummary = {
      id: newerId,
      revision: 1,
      kind: "decision" as const,
      title: "Deploy API",
      origin,
      sentAt: AT,
      queuedAt: IsoDateTime.make("2026-12-25T19:40:00.000Z"),
      status: { state: "open" as const, waitingOnAgent: newerWaitingAt },
      opened: true,
      questionCount: 0,
      fileCount: 0,
    };
    let currentOlder: MailDetail = makeMailDetail({
      id: olderId,
      title: "Audit billing",
      queuedAt: IsoDateTime.make("2026-12-25T19:50:00.000Z"),
      status: { state: "open", waitingOnAgent: olderWaitingAt },
      supportsReplyKind: true,
      messages: [
        {
          id: msgId(11),
          seq: 1,
          at: IsoDateTime.make("2026-12-25T19:50:00.000Z"),
          by: "agent",
          body: "Ready to audit billing.",
          files: [],
          questions: [],
        },
        {
          id: msgId(12),
          seq: 2,
          at: olderWaitingAt,
          by: "user",
          lastSeen: 1,
          surface: "mobile",
          kind: { is: "chat", by: "user" },
          reply: { text: "Run the check.", answers: {}, comments: [], files: [] },
          delivery: { reached: "thread", at: olderWaitingAt },
        },
      ],
    });
    const olderSummary = {
      id: olderId,
      revision: 1,
      kind: "decision" as const,
      title: currentOlder.title,
      origin: currentOlder.origin,
      sentAt: AT,
      queuedAt: IsoDateTime.make("2026-12-25T19:50:00.000Z"),
      status: currentOlder.status,
      opened: true,
      questionCount: 0,
      fileCount: 0,
    };

    await installAppRpc({
      mail: currentOlder,
      handlers: {
        getMail: () => currentOlder,
        reply: () => HELD_RESULT,
        undo: () => undefined,
      },
    });
    appAtomRegistry.ensureNode(mailboxStateAtom).setInitialValue({
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: null,
      view: {
        mails: [olderSummary, newerSummary],
        counts: { open: 0, incoming: 0 },
        icons: {},
        closedRevision: 1,
        stuck: [],
      } as unknown as MailboxView,
    });

    const nav = makeTestNavigation({
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(olderId) } },
        ],
      },
    });

    const mailAtom = mailboxEnvironment.mail({ environmentId: ENV, input: { mailId: olderId } });
    const dom = await renderNode(
      <NavigationContext value={nav}>
        <MailboxScreen sidebar selectedMailKey={`${ENV}:${olderId}`} />
        <MailRouteScreen
          route={
            {
              key: "mail-older-working-closed",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(olderId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();

    const beforeWorking = dom.querySelector('[aria-label="Working mail"]')?.textContent ?? "";
    expect(beforeWorking.indexOf("Deploy API")).toBeGreaterThanOrEqual(0);
    expect(beforeWorking.indexOf("Audit billing")).toBeGreaterThan(
      beforeWorking.indexOf("Deploy API"),
    );

    currentOlder = {
      ...currentOlder,
      revision: 2,
      status: {
        state: "closed",
        outcome: "answered",
        closedAt: closedLaterAt,
        closedBy: "agent",
      },
    };
    await act(async () => {
      appAtomRegistry.ensureNode(mailboxStateAtom).setInitialValue({
        state: "ready",
        environmentId: ENV,
        name: "desk",
        away: null,
        view: {
          mails: [newerSummary],
          counts: { open: 0, incoming: 0 },
          icons: {},
          closedRevision: 2,
          stuck: [],
        } as unknown as MailboxView,
      });
      appAtomRegistry.refresh(mailAtom);
    });
    await flushMicrotasks(10);

    const afterWorking = dom.querySelector('[aria-label="Working mail"]')?.textContent ?? "";
    expect(afterWorking).toContain("Closed by agent");
    expect(afterWorking.indexOf("Deploy API")).toBeGreaterThanOrEqual(0);
    expect(afterWorking.indexOf("Audit billing")).toBeGreaterThan(
      afterWorking.indexOf("Deploy API"),
    );

    await renderNode(
      <NavigationContext value={nav}>
        <MailboxScreen sidebar selectedMailKey={null} />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();
  });

  it("wires the Mail compose button to Fire and forget when available, hides it when unavailable, and keeps Threads starting a new thread", async () => {
    closeFireVoiceRecorder();
    const startNewTask = vi.fn();
    let headerRightItems: ReadonlyArray<{
      readonly type?: string;
      readonly label?: string;
      readonly onPress?: () => void;
    }> = [];
    const nav = makeTestNavigation({
      setOptions: (options: {
        readonly unstable_headerRightItems?: () => ReadonlyArray<{
          readonly type?: string;
          readonly label?: string;
          readonly onPress?: () => void;
        }>;
      }) => {
        if (options.unstable_headerRightItems) {
          headerRightItems = options.unstable_headerRightItems();
        }
      },
    });
    const workspaceActions = {
      layout: deriveLayout({ width: 390, height: 844 }),
      startNewTask,
      registerWorkspaceInspector: () => () => undefined,
      setPrimarySidebarSearchQuery: () => undefined,
      showInspector: () => undefined,
      toggleAuxiliaryPane: () => undefined,
      togglePrimarySidebar: () => undefined,
      revealPrimarySidebar: () => undefined,
      setPrimarySidebarVisible: () => undefined,
      openWorkspaceTab: () => undefined,
      setAuxiliaryPaneWidth: () => undefined,
      nativeInspectorWidth: 0,
      setNativeInspectorWidth: () => undefined,
    };

    const renderToolbar = async (
      tab: "threads" | "mail",
      method: typeof WS_METHODS.fireSend | "unavailable",
    ) => {
      headerRightItems = [];
      const registry = makeRegistry();
      registry.ensureNode(fireTargetsAtom).setInitialValue({
        ready: true,
        preferred: null,
        targets: [{ environmentId: ENV, method }],
      });
      registry.mount(fireTargetsAtom);
      await renderNode(
        <NavigationContext value={nav}>
          <SettingsEnvironmentFilterProvider open={false}>
            <AdaptiveWorkspaceContext value={workspaceActions}>
              <WorkspaceTabsProvider key={`${tab}:${method}`} initialTab={tab}>
                <WorkspaceToolbar onNewTask={startNewTask} />
              </WorkspaceTabsProvider>
            </AdaptiveWorkspaceContext>
          </SettingsEnvironmentFilterProvider>
        </NavigationContext>,
        registry,
      );
      await flushMicrotasks();
    };

    await renderToolbar("threads", WS_METHODS.fireSend);
    const threadCompose = headerRightItems.find((item) => item.label === "New chat");
    expect(threadCompose).toBeDefined();
    threadCompose?.onPress?.();
    expect(startNewTask).toHaveBeenCalledTimes(1);
    expect(appAtomRegistry.get(fireRecorderOpenAtom)).toBe(false);

    await renderToolbar("mail", WS_METHODS.fireSend);
    const mailCompose = headerRightItems.find((item) => item.label === "Fire and forget");
    expect(mailCompose).toBeDefined();
    mailCompose?.onPress?.();
    expect(startNewTask).toHaveBeenCalledTimes(1);
    expect(appAtomRegistry.get(fireRecorderOpenAtom)).toBe(true);
    closeFireVoiceRecorder();

    await renderToolbar("mail", "unavailable");
    expect(headerRightItems.find((item) => item.label === "Fire and forget")).toBeUndefined();
    expect(headerRightItems.find((item) => item.label === "New chat")).toBeUndefined();
  });

  it("forwards MailboxScreen scroll events to FabScrollContext so the Android FAB collapses on scroll", async () => {
    const onFabScroll = vi.fn();
    const registry = makeRegistry();
    const nav = makeTestNavigation();
    const dom = await renderNode(
      <FabScrollContext value={onFabScroll}>
        <NavigationContext value={nav}>
          <MailboxScreen />
        </NavigationContext>
      </FabScrollContext>,
      registry,
    );
    await flushMicrotasks();

    const scrollView = dom.querySelector<HTMLElement>("[data-scroll-view]");
    expect(scrollView).not.toBeNull();
    const detail = {
      contentOffset: { x: 0, y: 120 },
      contentSize: { width: 390, height: 1400 },
      layoutMeasurement: { width: 390, height: 600 },
    };
    await act(async () => {
      scrollView!.dispatchEvent(new CustomEvent("t3-scroll", { detail }));
    });

    expect(onFabScroll).toHaveBeenCalledTimes(1);
    expect(onFabScroll).toHaveBeenCalledWith({ nativeEvent: detail });
  });
});

describe("live conversation display and scroll-to-latest", () => {
  it("keeps opening-only mails at the top and scrolls to the latest message when opening a mail with conversation", async () => {
    const openingId = MailId.make("00000000-0000-4000-8000-000000000411");
    const openingMail = makeMailDetail({
      id: openingId,
      title: "Opening only",
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Read from the top.",
          files: [],
        },
      ],
    });
    await installAppRpc({
      mail: openingMail,
      handlers: {
        getMail: () => openingMail,
        reply: () => HELD_RESULT,
        undo: () => undefined,
      },
    });
    const nav = makeTestNavigation({
      state: {
        index: 0,
        routes: [
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(openingId) } },
        ],
      },
    });
    const openingDom = await renderNode(
      <NavigationContext value={nav}>
        <MailRouteScreen
          route={
            {
              key: "mail-opening-only",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(openingId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();
    const openingScroll = openingDom.querySelector<HTMLElement>("[data-scroll-view]")!;
    expect(openingScroll.dataset.scrolledToEnd).toBeUndefined();

    const conversationId = MailId.make("00000000-0000-4000-8000-000000000412");
    const conversationMail = makeMailDetail({
      id: conversationId,
      title: "Ongoing chat",
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Initial request.",
          files: [],
        },
        {
          id: msgId(2),
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "mobile",
          reply: { ...EMPTY_MAIL_REPLY, text: "What changed?" },
          delivery: { reached: "thread", at: AT },
        },
        {
          id: msgId(3),
          seq: 3,
          at: UNDO_UNTIL,
          by: "agent",
          body: "Latest agent update.",
          files: [],
        },
      ],
    });
    await installAppRpc({
      mail: conversationMail,
      handlers: {
        getMail: () => conversationMail,
        reply: () => HELD_RESULT,
        undo: () => undefined,
      },
    });
    const conversationNav = makeTestNavigation({
      state: {
        index: 0,
        routes: [
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(conversationId) } },
        ],
      },
    });
    const conversationDom = await renderNode(
      <NavigationContext value={conversationNav}>
        <MailRouteScreen
          route={
            {
              key: "mail-with-conversation",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(conversationId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();
    const conversationScroll = conversationDom.querySelector<HTMLElement>("[data-scroll-view]")!;
    expect(conversationScroll.dataset.scrolledToEnd).toBe("true");
    expect(Number(conversationScroll.dataset.scrollToEndCount)).toBeGreaterThanOrEqual(1);
  });

  it("shows arriving agent messages immediately without a reveal gate, preserves draft while pruning removed questions, and sticks to bottom only near bottom", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000413");
    const keptFile = MailFile.make({
      sha256: "e".repeat(64) as never,
      name: "checklist.txt",
      mimeType: "text/plain",
      bytes: 24,
    });
    const keptComment = {
      id: "comment-keep",
      seq: 1,
      text: "Check staging flags",
      on: { what: "question" as const, question: agentQuestion.id },
    };
    let currentMail = makeMailDetail({
      id: mailId,
      title: "Live thread",
      questionCount: 2,
      questions: [agentQuestion, secondAgentQuestion],
      draft: {
        savedAt: AT,
        reply: {
          text: "Keep my mobile draft",
          answers: {
            [agentQuestion.id]: { picked: ["Yes"] },
            [secondAgentQuestion.id]: { picked: ["No"] },
          },
          comments: [keptComment],
          files: [keptFile],
        },
      },
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Confirm deploy and Slack notice.",
          files: [],
          questions: [agentQuestion, secondAgentQuestion],
        },
        {
          id: msgId(2),
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "mobile",
          reply: { ...EMPTY_MAIL_REPLY, text: "Checking now." },
          delivery: { reached: "thread", at: AT },
        },
      ],
    });
    const postedInputs: Array<Parameters<AppRpcHandlers["reply"]>[0]["mails"][number]> = [];
    await installAppRpc({
      mail: currentMail,
      handlers: {
        getMail: () => currentMail,
        reply: (input) => {
          postedInputs.push(input.mails[0]!);
          return HELD_RESULT;
        },
        undo: () => undefined,
      },
    });
    const nav = makeTestNavigation({
      state: {
        index: 0,
        routes: [{ name: "Mail", params: { environmentId: String(ENV), mailId: String(mailId) } }],
      },
    });
    const mailAtom = mailboxEnvironment.mail({ environmentId: ENV, input: { mailId } });
    const dom = await renderNode(
      <NavigationContext value={nav}>
        <MailRouteScreen
          route={
            {
              key: "mail-live-scroll",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(mailId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();

    const scrollView = dom.querySelector<HTMLElement>("[data-scroll-view]")!;
    const afterOpenCount = Number(scrollView.dataset.scrollToEndCount ?? "0");
    expect(afterOpenCount).toBeGreaterThanOrEqual(1);

    const pushAgentMessage = async (
      seq: number,
      body: string,
      questions?: ReadonlyArray<OpenMailQuestion>,
    ) => {
      currentMail = {
        ...currentMail,
        revision: currentMail.revision + 1,
        ...(questions === undefined
          ? {}
          : { questionCount: questions.length, questions: [...questions] }),
        messages: [
          ...currentMail.messages,
          {
            id: msgId(seq),
            seq,
            at: UNDO_UNTIL,
            by: "agent",
            body,
            files: [],
            ...(questions === undefined ? {} : { questions: [...questions] }),
          },
        ],
      };
      await act(async () => {
        appAtomRegistry.refresh(mailAtom);
      });
      await flushMicrotasks(10);
    };

    await pushAgentMessage(3, "Slack notice is no longer needed.", [agentQuestion]);

    expect(dom.querySelector('[aria-label="Underwriting wrote"]')).toBeNull();
    expect(dom.textContent).toContain("Slack notice is no longer needed.");
    expect(
      dom.querySelector<HTMLInputElement>('input[aria-label="Reply to Underwriting"]')?.value,
    ).toBe("Keep my mobile draft");
    expect(dom.textContent).toContain("Check staging flags");
    expect(dom.textContent).toContain("checklist.txt");
    const afterArrivalCount = Number(scrollView.dataset.scrollToEndCount ?? "0");
    expect(afterArrivalCount).toBeGreaterThan(afterOpenCount);

    await act(async () => {
      scrollView.dispatchEvent(
        new CustomEvent("t3-scroll", {
          detail: {
            contentOffset: { x: 0, y: 80 },
            contentSize: { width: 390, height: 1800 },
            layoutMeasurement: { width: 390, height: 600 },
          },
        }),
      );
    });
    await pushAgentMessage(4, "Arrived while user scrolled up.");

    expect(dom.textContent).toContain("Arrived while user scrolled up.");
    expect(Number(scrollView.dataset.scrollToEndCount ?? "0")).toBe(afterArrivalCount);

    await act(async () => {
      scrollView.dispatchEvent(
        new CustomEvent("t3-scroll", {
          detail: {
            contentOffset: { x: 0, y: 1160 },
            contentSize: { width: 390, height: 1800 },
            layoutMeasurement: { width: 390, height: 600 },
          },
        }),
      );
    });
    await pushAgentMessage(5, "Arrived after returning near bottom.");

    expect(dom.textContent).toContain("Arrived after returning near bottom.");
    expect(Number(scrollView.dataset.scrollToEndCount ?? "0")).toBeGreaterThan(afterArrivalCount);

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks(10);

    expect(postedInputs).toHaveLength(1);
    expect(postedInputs[0]!.lastSeen).toBe(5);
    expect(postedInputs[0]!.reply.text).toBe("Keep my mobile draft");
    expect(postedInputs[0]!.reply.answers).toEqual({
      [agentQuestion.id]: { picked: ["Yes"] },
    });
    expect(postedInputs[0]!.reply.comments).toEqual([keptComment]);
    expect(postedInputs[0]!.reply.files).toEqual([keptFile]);
  });

  it("recalculates opening-only stickiness across onLayout/onContentSizeChange orders and after scrolling followed by content growth", async () => {
    const firstId = MailId.make("00000000-0000-4000-8000-000000000414");
    let firstMail = makeMailDetail({
      id: firstId,
      title: "Content before layout",
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Opening body before layout.",
          files: [],
        },
      ],
    });
    await installAppRpc({
      mail: firstMail,
      handlers: {
        getMail: () => firstMail,
        reply: () => HELD_RESULT,
        undo: () => undefined,
      },
    });
    const firstNav = makeTestNavigation({
      state: {
        index: 0,
        routes: [{ name: "Mail", params: { environmentId: String(ENV), mailId: String(firstId) } }],
      },
    });
    const firstAtom = mailboxEnvironment.mail({ environmentId: ENV, input: { mailId: firstId } });
    const firstDom = await renderNode(
      <NavigationContext value={firstNav}>
        <MailRouteScreen
          route={
            {
              key: "mail-opening-order-a",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(firstId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();

    const firstScroll = firstDom.querySelector<HTMLElement>("[data-scroll-view]")!;
    await act(async () => {
      firstScroll.dispatchEvent(
        new CustomEvent("t3-content-size-change", { detail: { width: 390, height: 900 } }),
      );
      firstScroll.dispatchEvent(
        new CustomEvent("t3-layout", { detail: { x: 0, y: 0, width: 390, height: 600 } }),
      );
    });
    firstMail = {
      ...firstMail,
      revision: 2,
      messages: [
        ...firstMail.messages,
        {
          id: msgId(2),
          seq: 2,
          at: UNDO_UNTIL,
          by: "agent",
          body: "First reply after content-then-layout.",
          files: [],
        },
      ],
    };
    await act(async () => {
      appAtomRegistry.refresh(firstAtom);
    });
    await flushMicrotasks(10);
    expect(firstDom.textContent).toContain("First reply after content-then-layout.");
    expect(firstScroll.dataset.scrolledToEnd).toBeUndefined();

    const secondId = MailId.make("00000000-0000-4000-8000-000000000415");
    let secondMail = makeMailDetail({
      id: secondId,
      title: "Opening grows after scroll",
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Opening body with delayed images.",
          files: [],
        },
      ],
    });
    await installAppRpc({
      mail: secondMail,
      handlers: {
        getMail: () => secondMail,
        reply: () => HELD_RESULT,
        undo: () => undefined,
      },
    });
    const secondNav = makeTestNavigation({
      state: {
        index: 0,
        routes: [
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(secondId) } },
        ],
      },
    });
    const secondAtom = mailboxEnvironment.mail({ environmentId: ENV, input: { mailId: secondId } });
    const secondDom = await renderNode(
      <NavigationContext value={secondNav}>
        <MailRouteScreen
          route={
            {
              key: "mail-opening-order-b",
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(secondId) },
            } as never
          }
        />
      </NavigationContext>,
      appAtomRegistry,
    );
    await flushMicrotasks();

    const secondScroll = secondDom.querySelector<HTMLElement>("[data-scroll-view]")!;
    await act(async () => {
      secondScroll.dispatchEvent(
        new CustomEvent("t3-layout", { detail: { x: 0, y: 0, width: 390, height: 600 } }),
      );
      secondScroll.dispatchEvent(
        new CustomEvent("t3-content-size-change", { detail: { width: 390, height: 900 } }),
      );
      secondScroll.dispatchEvent(
        new CustomEvent("t3-scroll", {
          detail: {
            contentOffset: { x: 0, y: 300 },
            contentSize: { width: 390, height: 900 },
            layoutMeasurement: { width: 390, height: 600 },
          },
        }),
      );
      secondScroll.dispatchEvent(
        new CustomEvent("t3-content-size-change", { detail: { width: 390, height: 1200 } }),
      );
      secondScroll.dispatchEvent(
        new CustomEvent("t3-content-size-change", { detail: { width: 390, height: 1500 } }),
      );
    });

    secondMail = {
      ...secondMail,
      revision: 2,
      messages: [
        ...secondMail.messages,
        {
          id: msgId(2),
          seq: 2,
          at: UNDO_UNTIL,
          by: "agent",
          body: "First reply after delayed image growth.",
          files: [],
        },
      ],
    };
    await act(async () => {
      appAtomRegistry.refresh(secondAtom);
    });
    await flushMicrotasks(10);
    expect(secondDom.textContent).toContain("First reply after delayed image growth.");
    expect(secondScroll.dataset.scrolledToEnd).toBeUndefined();

    await act(async () => {
      secondScroll.dispatchEvent(
        new CustomEvent("t3-scroll", {
          detail: {
            contentOffset: { x: 0, y: 950 },
            contentSize: { width: 390, height: 1550 },
            layoutMeasurement: { width: 390, height: 600 },
          },
        }),
      );
    });
    secondMail = {
      ...secondMail,
      revision: 3,
      messages: [
        ...secondMail.messages,
        {
          id: msgId(3),
          seq: 3,
          at: UNDO_UNTIL,
          by: "agent",
          body: "Second reply after scrolling to bottom.",
          files: [],
        },
      ],
    };
    await act(async () => {
      appAtomRegistry.refresh(secondAtom);
    });
    await flushMicrotasks(10);
    expect(secondDom.textContent).toContain("Second reply after scrolling to bottom.");
    expect(secondScroll.dataset.scrolledToEnd).toBe("true");
  });
});
