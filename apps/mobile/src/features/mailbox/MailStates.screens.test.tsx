import { RegistryContext } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { EMPTY_MAIL_REPLY, type AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  type MailDetail,
  MailId,
  MailMessageId,
  type OpenMailQuestion,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { mailboxEnvironment, mailboxStateAtom, type MailboxState } from "./mailboxState";
import { MailConversation } from "./MailConversation";
import { MailPinsProvider } from "./MailPins";
import { MailQuestions } from "./MailQuestions";
import { MailBody } from "./MailRouteScreen";
import { MailTextCommentsProvider } from "./MailTextComments";
import type { MailReplyControl } from "./useMailReply";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type MailboxView = Extract<MailboxState, { readonly state: "ready" }>["view"];

const ENV = EnvironmentId.make("env-mail-states");
const MAIL_ID = MailId.make("00000000-0000-4000-8000-000000000301");
const AT = IsoDateTime.make("2026-12-25T20:00:00.000Z");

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
    waiting: [],
    showWaiting: vi.fn(),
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
}) {
  const registry = AtomRegistry.make();
  const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  hold(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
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
