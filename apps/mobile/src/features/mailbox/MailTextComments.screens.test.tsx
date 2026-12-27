import { RegistryContext } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { EMPTY_MAIL_REPLY, type AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  isMailTextComment,
  markdownTableQuotesMatch,
  withMailTextComment,
} from "@t3tools/client-runtime/state/mailTextComments";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  IsoDateTime,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailComment,
  type MailDetail,
  MailFile,
  type MailFileView,
  MailId,
  MailMessageId,
  type MailMessageView,
  type MailReply,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import {
  findAssistantCitationText,
  formatAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";
import { serializeRenderedMarkdownBlock } from "@t3tools/shared/markdownClipboard";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { act, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Alert, AppState } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { MobileEnrichedMarkdownText } from "../../native/EnrichedMarkdownText";
import { assetEnvironment } from "../../state/assets";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { MailCommentEditorsProvider } from "./mailCommentEditor";
import { MailCommentStrip } from "./MailCommentStrip";
import { MailComposer } from "./MailComposer";
import { createMailDraftStore, StoredMailDraftSchema } from "./mailDraftCore";
import { MailPinsProvider } from "./MailPinsProvider";
import { createKeptPerMail } from "./mailStorage";
import { MailText } from "./MailText";
import { MailCommentableMarkdown, MailTextCommentsProvider } from "./MailTextComments";
import { SentMailComments } from "./SentMailComments";
import type { MailReplyControl } from "./useMailReply";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const decodeStoredMailDrafts = Schema.decodeUnknownSync(
  Schema.Record(Schema.String, StoredMailDraftSchema),
);

const ENV = EnvironmentId.make("env-text-comments");
const MAIL_A = MailId.make("00000000-0000-4000-8000-000000000301");
const MAIL_B = MailId.make("00000000-0000-4000-8000-000000000302");
const AT = IsoDateTime.make("2026-12-26T00:00:00.000Z");

const origin = {
  arrivedOver: { via: "this_machine", machine: "desk" },
  claimed: {
    environmentId: ENV,
    machine: "desk",
    origin: "internal",
    client: "Underwriting",
  },
} as const;

const BODY_MARKDOWN = [
  "## Rollout plan",
  "",
  "Run the canary check first, then retry the canary check after ten minutes.",
  "",
  "| Plan | Scope | Risk |",
  "| --- | --- | --- |",
  "| Option A — Single pass | One worker, 4 files | Low |",
  "| Option B — Split by type | Two workers, 9 files | Medium |",
  "",
  "| Item | Cost |",
  "| --- | ---: |",
  "| Tea | $6 |",
].join("\n");

function makeRegistry(assets: Readonly<Record<string, string>> = {}) {
  const registry = AtomRegistry.make();
  const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  hold(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  hold(mobilePreferencesAtom, AsyncResult.success({}));
  hold(environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() });
  hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  hold(serverEnvironment.configValueAtom(ENV), null);
  hold(
    environmentSession.preparedConnectionValueAtom(ENV),
    Option.some({ httpBaseUrl: "https://desk.local" } as never),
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
  for (const [sha256, relativeUrl] of Object.entries(assets)) {
    hold(
      assetEnvironment.createUrl({
        environmentId: ENV,
        input: {
          resource: {
            _tag: "mail-file",
            mailId: MAIL_A,
            sha256: MailFile.fields.sha256.make(sha256),
          },
        },
      }),
      AsyncResult.success({ relativeUrl, expiresAt: Date.UTC(2030, 0, 1) }) as never,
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

async function setTextareaValue(textarea: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(async () => {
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

function InteractiveMailHarness(props: {
  readonly mailId?: MailId;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly initialComments?: ReadonlyArray<MailComment>;
  readonly controlledComments?: ReadonlyArray<MailComment>;
  readonly canComment?: boolean;
  readonly sending?: boolean;
  readonly refuseWrite?: boolean;
  readonly onReplyChange?: (reply: MailReply) => void;
  readonly onFlushDraft?: () => void;
  readonly onRegisterEditor?: (flush: () => void) => () => void;
  readonly composer?: {
    readonly onSend: (reply: MailReply) => void;
    readonly chipLabel?: string;
  };
}) {
  const mailId = props.mailId ?? MAIL_A;
  const canComment = props.canComment ?? true;
  const sending = props.sending ?? false;
  const [reply, setReply] = useState<MailReply>({
    ...EMPTY_MAIL_REPLY,
    comments: props.initialComments ?? [],
  });

  const effectiveReply: MailReply =
    props.controlledComments !== undefined
      ? { ...reply, comments: props.controlledComments }
      : reply;
  const latestReplyRef = useRef(effectiveReply);
  useEffect(() => {
    latestReplyRef.current = effectiveReply;
  }, [effectiveReply]);
  const updateReply = (change: (current: MailReply) => MailReply) => {
    if (sending || props.refuseWrite) return false;
    const next = change(latestReplyRef.current);
    latestReplyRef.current = next;
    setReply(next);
    props.onReplyChange?.(next);
    return true;
  };

  const agentMessages = props.messages.filter((m): m is AgentMailMessage => m.by === "agent");
  const mail = {
    id: mailId,
    revision: 1,
    kind: "decision",
    status: { state: "open" },
    title: "Plan review",
    originalTitle: "Plan review",
    sentAt: AT,
    opened: true,
    origin,
    messages: props.messages,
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
  } as unknown as MailDetail;

  const chip = props.composer?.chipLabel
    ? {
        action: { id: "approve", label: props.composer.chipLabel },
        picked: { id: "approve", label: props.composer.chipLabel },
      }
    : null;

  const control = {
    mailRef: { environmentId: ENV, mailId },
    mail,
    agent: "Underwriting",
    messages: props.messages,
    seen: props.messages.length,
    waiting: [],
    showWaiting: () => undefined,
    questions: [],
    usersTurn: true,
    canReply: canComment,
    awayReason: null,
    sending,
    reply: effectiveReply,
    isEmpty: effectiveReply.text.trim() === "" && effectiveReply.comments.length === 0,
    uploads: [],
    notice: null,
    dismissNotice: () => undefined,
    setNoticeError: () => undefined,
    chips: chip ? [chip] : [],
    takesDone: false,
    setText: (text: string) => updateReply((current) => ({ ...current, text })),
    setAnswer: () => undefined,
    removeFile: () => undefined,
    addFiles: () => undefined,
    stopUpload: () => undefined,
    send: async () => {
      props.composer?.onSend(latestReplyRef.current);
    },
    finish: async () => undefined,
  } as unknown as MailReplyControl;

  return (
    <MailCommentEditorsProvider mailId={mailId} sending={sending}>
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId }}
        machine="desk"
        messages={props.messages}
        comments={effectiveReply.comments}
        canComment={canComment}
        sending={sending}
        onChange={updateReply}
      >
        <MailTextCommentsProvider
          mailId={mailId}
          messages={props.messages}
          comments={effectiveReply.comments}
          canComment={canComment}
          sending={sending}
          onChange={updateReply}
          onFlushDraft={props.onFlushDraft}
          onRegisterEditor={props.onRegisterEditor}
        >
          {agentMessages.map((msg) => (
            <MailText key={msg.id} message={msg} />
          ))}
          {props.messages
            .filter((m) => m.by === "user")
            .map((msg) => (
              <SentMailComments key={msg.id} comments={msg.reply.comments} />
            ))}
          {props.composer ? (
            <MailComposer control={control} bottomInset={0} />
          ) : (
            <MailCommentStrip />
          )}
        </MailTextCommentsProvider>
      </MailPinsProvider>
    </MailCommentEditorsProvider>
  );
}

describe("MailTextComments on phone", () => {
  const baseMessage: AgentMailMessage = {
    id: MailMessageId.make("00000000-0000-4000-8000-000000000310"),
    seq: 1,
    at: AT,
    by: "agent",
    body: BODY_MARKDOWN,
    files: [],
  } as unknown as AgentMailMessage;

  it("comments on a section heading via long-press with light haptic and via accessibilityAction, without wrapping prose in long-press", async () => {
    const hapticSpy = vi.spyOn(Haptics, "impactAsync").mockResolvedValue(undefined);
    const dom = await renderNode(<InteractiveMailHarness messages={[baseMessage]} />);

    // Prose block is NOT wrapped in long-press so native system text selection still works
    const proseNode = dom.querySelector<HTMLElement>("[data-enriched-markdown]");
    expect(proseNode).not.toBeNull();
    expect(proseNode!.closest('[data-long-pressable="true"]')).toBeNull();

    // Long-press on heading fires light haptic and opens editor Sheet
    const heading = dom.querySelector<HTMLElement>('[role="header"]');
    expect(heading?.getAttribute("data-long-pressable")).toBe("true");
    expect(heading?.getAttribute("data-accessibility-actions")).toContain(
      "comment:Comment on section",
    );

    await act(async () => {
      heading!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(hapticSpy).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Light);
    expect(dom.textContent).toContain("Add comment");

    const input = dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]');
    await setTextareaValue(input!, "Keep the canary window at 30 minutes");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });

    // Inline comment card + pill appear, and comment strip lists it
    expect(dom.textContent).toContain("1 section comment");
    expect(dom.textContent).toContain("Keep the canary window at 30 minutes");
    expect(dom.textContent).toContain("1 comment ready");

    // Accessibility action also opens editor without long-press
    await act(async () => {
      heading!.dispatchEvent(
        new CustomEvent("t3-accessibility-action", { detail: { actionName: "comment" } }),
      );
    });
    expect(dom.textContent).toContain("Add comment");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
  });

  it("comments on a selected passage and opens Choose passage when the selection matches twice", async () => {
    const dom = await renderNode(<InteractiveMailHarness messages={[baseMessage]} />);

    const proseNode = dom.querySelector<HTMLElement>("[data-enriched-markdown]")!;
    // Select "canary check" with non-disambiguating offsets (0..12) so both occurrences match
    proseNode.dataset.selectedText = "canary check";
    proseNode.dataset.selectedStart = "0";
    proseNode.dataset.selectedEnd = "12";

    await act(async () => {
      proseNode.querySelector<HTMLButtonElement>('[data-selection-menu-item="Comment"]')!.click();
    });

    // Duplicate-passage Sheet appears instead of silently picking the first occurrence
    expect(dom.textContent).toContain("Choose passage");
    const choices = Array.from(
      dom.querySelectorAll<HTMLElement>('[data-form-sheet] [role="button"]'),
    ).filter((btn) => btn.getAttribute("aria-label")?.includes("canary check"));
    expect(choices).toHaveLength(2);

    // Pick the 2nd occurrence
    await act(async () => {
      choices[1]!.click();
    });
    expect(dom.textContent).toContain("Add comment");
    const input = dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]');
    await setTextareaValue(input!, "Skip the second check");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });

    expect(dom.textContent).toContain("Skip the second check");
    // Highlight points to the 2nd occurrence in rendered text
    const highlights = JSON.parse(proseNode.dataset.highlights ?? "[]") as Array<{
      readonly start: number;
      readonly end: number;
    }>;
    expect(highlights).toHaveLength(1);
    expect(highlights[0]!.start).toBeGreaterThan(25);
  });

  it("comments on both stacked table row cards (wide table) and compact table rows (narrow table)", async () => {
    const dom = await renderNode(<InteractiveMailHarness messages={[baseMessage]} />);

    // Wide table rendered as stacked cards with first column header + title and Header: Value lines
    expect(dom.textContent).toContain("Plan");
    expect(dom.textContent).toContain("Scope:");
    expect(dom.textContent).toContain("Risk:");
    const wideRow = dom.querySelector<HTMLElement>(
      '[aria-label^="Plan: Option B — Split by type,"][data-long-pressable="true"]',
    );
    expect(wideRow).not.toBeNull();
    await act(async () => {
      wideRow!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Prefer Option B",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });
    expect(dom.textContent).toContain("Prefer Option B");
    expect(dom.textContent).toContain("1 comment");

    // Narrow 2-column table stayed a compact grid whose rows can still be commented on
    const narrowRow = dom.querySelector<HTMLElement>(
      '[aria-label="Item: Tea, Cost: $6"][data-long-pressable="true"]',
    );
    expect(narrowRow).not.toBeNull();
    await act(async () => {
      narrowRow!.dispatchEvent(
        new CustomEvent("t3-accessibility-action", { detail: { actionName: "comment" } }),
      );
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Make it $5",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });
    expect(dom.textContent).toContain("Make it $5");
    expect(dom.textContent).toContain("2 comments ready");
  });

  it("isolates comments across body, documents, and repeated filenames on different seqs, and jumps from MailCommentStrip", async () => {
    const shaM1A = "a".repeat(64);
    const shaM1B = "b".repeat(64);
    const shaM2A = "c".repeat(64);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith(shaM1A)) return new Response("## Part One\n\nBody A.", { status: 200 });
      if (url.endsWith(shaM1B)) return new Response("## Part Two\n\nBody B.", { status: 200 });
      return new Response("## Follow-up Plan\n\nBody seq 2.", { status: 200 });
    });

    const docFile = (name: string, sha256: string): MailFileView =>
      ({
        sha256,
        name,
        mimeType: "text/markdown",
        bytes: 120,
        state: "here",
      }) as unknown as MailFileView;

    const msg1: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000321"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "First message.",
      files: [docFile("plan.md", shaM1A), docFile("rollout.md", shaM1B)],
      documents: [
        { file: "plan.md", title: "Architecture" },
        { file: "rollout.md", title: "Rollout steps" },
      ],
    } as unknown as AgentMailMessage;

    const msg2: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000322"),
      seq: 2,
      at: AT,
      by: "agent",
      body: "Follow-up message.",
      files: [docFile("plan.md", shaM2A)],
      documents: [{ file: "plan.md", title: "Revised architecture" }],
    } as unknown as AgentMailMessage;

    const commentOnDoc2: MailComment = {
      id: "c-doc2",
      seq: 1,
      on: {
        what: "text",
        file: "rollout.md",
        heading: "Part Two",
        quote: "Part Two",
        start: 0,
        end: 8,
        prefix: "",
        suffix: "",
      },
      text: "Check step 2",
    };
    const commentOnSeq2Plan: MailComment = {
      id: "c-seq2",
      seq: 2,
      on: {
        what: "text",
        file: "plan.md",
        heading: "Follow-up Plan",
        quote: "Follow-up Plan",
        start: 0,
        end: 14,
        prefix: "",
        suffix: "",
      },
      text: "Seq 2 note",
    };

    const registry = makeRegistry({
      [shaM1A]: `/assets/${shaM1A}`,
      [shaM1B]: `/assets/${shaM1B}`,
      [shaM2A]: `/assets/${shaM2A}`,
    });

    const dom = await renderNode(
      <InteractiveMailHarness
        messages={[msg1, msg2]}
        initialComments={[commentOnDoc2, commentOnSeq2Plan]}
      />,
      registry,
    );
    await flush();

    // Strip shows document titles, never raw filenames
    expect(dom.textContent).toContain("Rollout steps · Part Two");
    expect(dom.textContent).toContain("Revised architecture · Follow-up Plan");
    expect(dom.textContent).not.toContain("plan.md");
    expect(dom.textContent).not.toContain("rollout.md");

    // Seq 2's comment does NOT leak onto Seq 1's plan.md ("Architecture")
    expect(dom.textContent).toContain("Body A.");
    expect(dom.textContent).toContain("Body seq 2.");

    // Tapping commentOnDoc2 in strip switches msg1 to Rollout steps and opens Edit comment Sheet
    const stripButton = dom.querySelector<HTMLElement>(
      '[aria-label="Rollout steps · Part Two: Check step 2"]',
    );
    expect(stripButton).not.toBeNull();
    await act(async () => {
      stripButton!.click();
    });
    await flush();
    expect(dom.textContent).toContain("Body B.");
    expect(dom.textContent).toContain("Edit comment");
  });

  it("supports edit, delete, Clear + Undo, SentMailComments labels, and enforces read-only and comment cap", async () => {
    const alertSpy = vi.spyOn(Alert, "alert").mockImplementation(() => undefined);

    const existing: MailComment = {
      id: "c-edit",
      seq: 1,
      on: {
        what: "text",
        file: null,
        heading: "Rollout plan",
        quote: "Rollout plan",
        start: 0,
        end: 12,
        prefix: "",
        suffix: "",
      },
      text: "Original note",
    };
    const sentMsg: MailMessageView = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000330"),
      seq: 2,
      at: AT,
      by: "user",
      reply: {
        ...EMPTY_MAIL_REPLY,
        comments: [
          {
            id: "c-sent",
            seq: 1,
            on: {
              what: "text",
              file: null,
              heading: "Rollout plan",
              quote: "Rollout plan",
              start: 0,
              end: 12,
              prefix: "",
              suffix: "",
            },
            text: "Sent note",
          },
        ],
      },
      delivery: { reached: "thread" },
    } as unknown as MailMessageView;

    const dom = await renderNode(
      <InteractiveMailHarness messages={[baseMessage, sentMsg]} initialComments={[existing]} />,
    );

    expect(dom.textContent).toContain("Sent note");

    // Edit inline comment
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Edit comment: Original note"]')!.click();
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Updated note",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });
    expect(dom.textContent).toContain("Updated note");

    // Clear + Undo restores the waiting text comment
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Clear"]')!.click();
    });
    expect(dom.textContent).toContain("Removed 1 comment");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Undo"]')!.click();
    });
    expect(dom.textContent).toContain("1 comment ready");
    expect(dom.textContent).toContain("Updated note");

    // Read-only hides Comment menu item, long-press, edit, and Clear
    await renderNode(
      <InteractiveMailHarness
        key="readonly"
        messages={[baseMessage, sentMsg]}
        initialComments={[existing]}
        canComment={false}
      />,
    );
    expect(dom.querySelector('[data-selection-menu-item="Comment"]')).toBeNull();
    expect(dom.querySelector('[data-long-pressable="true"]')).toBeNull();
    expect(dom.querySelector('[aria-label="Clear"]')).toBeNull();

    // Comment cap alerts cleanly instead of overwriting or losing comments
    const fullComments: ReadonlyArray<MailComment> = Array.from(
      { length: MAIL_REPLY_MAX_COMMENTS },
      (_, idx) => ({
        ...existing,
        id: `cap-${idx}`,
        text: `Note ${idx}`,
      }),
    );
    await renderNode(
      <InteractiveMailHarness
        key="comment-cap"
        messages={[baseMessage]}
        initialComments={fullComments}
        canComment
      />,
    );
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(alertSpy).toHaveBeenCalledWith(
      `One reply takes ${MAIL_REPLY_MAX_COMMENTS} comments`,
      "Send these first, then go on.",
    );
  });

  it("settles an open pending comment before Send and resets the editor when switching mails", async () => {
    let sentReply: MailReply | null = null;
    const dom = await renderNode(
      <InteractiveMailHarness
        mailId={MAIL_A}
        messages={[baseMessage]}
        composer={{
          onSend: (reply) => {
            sentReply = reply;
          },
          chipLabel: "Approve",
        }}
      />,
    );

    // Open heading comment editor and type without pressing Save
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Unsaved note settled on send",
    );

    // Send button is now enabled because hasPendingComment is true!
    const sendButton = dom.querySelector<HTMLElement>('[aria-label="Send"]')!;
    expect(sendButton.getAttribute("aria-disabled")).toBeNull();
    await act(async () => {
      sendButton.click();
    });
    expect(sentReply).not.toBeNull();
    expect(sentReply!.comments).toHaveLength(1);
    expect(sentReply!.comments[0]!.text).toBe("Unsaved note settled on send");

    // Re-open editor on MAIL_A, then switch to MAIL_B -> editor closes so nothing saves to MAIL_B
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(dom.textContent).toContain("Add comment");
    await renderNode(
      <InteractiveMailHarness
        mailId={MAIL_B}
        messages={[baseMessage]}
        composer={{ onSend: () => undefined }}
      />,
    );
    expect(dom.querySelector("[data-form-sheet]")).toBeNull();
  });

  it("persists text comments across app restart, Put off, and reply Undo", async () => {
    let diskRaw: string | null = null;
    const backing = {
      read: async () => diskRaw,
      write: async (raw: string | null) => {
        diskRaw = raw;
      },
    };
    const mailDetail: MailDetail = {
      id: MAIL_A,
      revision: 1,
      kind: "decision",
      status: { state: "open" },
      title: "Plan",
      originalTitle: "Plan",
      sentAt: AT,
      opened: true,
      origin,
      messages: [baseMessage],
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
    } as unknown as MailDetail;

    let currentMail: MailDetail = mailDetail;
    const ref = { environmentId: ENV, mailId: MAIL_A };

    const store1 = createMailDraftStore({
      kept: createKeptPerMail(backing, StoredMailDraftSchema),
      readMail: () => currentMail,
      saveDraft: async () => ({ _tag: "Failure", error: new Error("offline") }),
      saveAfterMs: 60_000,
    });
    await store1.hydrate();

    store1.changeMailDraft(ref, (reply) =>
      withMailTextComment([baseMessage], reply, {
        id: "c-persist",
        seq: 1,
        file: null,
        heading: "Rollout plan",
        quote: "Rollout plan",
        start: 0,
        end: 12,
        prefix: "",
        suffix: "",
        text: "Survives restart and delay",
      }),
    );
    // Let kept.write settle
    await flush();
    expect(diskRaw).not.toBeNull();
    // Validate JSON round-trip with StoredMailDraftSchema
    expect(decodeStoredMailDrafts(JSON.parse(diskRaw!))).toBeTruthy();

    // Put off mail -> status becomes delayed; recreate store to simulate app restart
    currentMail = {
      ...mailDetail,
      status: { state: "delayed", until: IsoDateTime.make("2030-01-01T12:00:00.000Z") },
    };
    store1.dispose();

    const store2 = createMailDraftStore({
      kept: createKeptPerMail(backing, StoredMailDraftSchema),
      readMail: () => currentMail,
      saveDraft: async () => ({ _tag: "Success", value: undefined }),
      saveAfterMs: 60_000,
    });
    await store2.hydrate();
    const restored = store2.readMailDraft(ref, currentMail);
    expect(restored.comments).toHaveLength(1);
    expect(restored.comments[0]!.text).toBe("Survives restart and delay");

    // Send & Undo puts the text comment right back
    const sentReplySnapshot = restored;
    store2.clearSentMailDraft(ref, currentMail);
    expect(store2.readMailDraft(ref, currentMail).comments).toHaveLength(0);
    store2.putBackUndoneMail(ref, {
      messageId: MailMessageId.make("00000000-0000-4000-8000-000000000399"),
      reply: sentReplySnapshot,
    });
    expect(store2.readMailDraft(ref, currentMail).comments.map((c) => c.text)).toEqual([
      "Survives restart and delay",
    ]);
    store2.dispose();
  });

  it("threads using MobileEnrichedMarkdownText without onCommentSelection never show Comment and keep Cite/Read/Copy unchanged", async () => {
    const onCite = vi.fn();
    const onRead = vi.fn();
    const onCopyThought = vi.fn();

    function ThreadMarkdownProbe() {
      const styles = useMarkdownPreviewStyles();
      return (
        <>
          <MobileEnrichedMarkdownText
            markdown="Plain assistant message in a normal thread."
            textStyle={styles.nativeTextStyle}
          />
          <MobileEnrichedMarkdownText
            markdown="Thread message with cite and read-aloud."
            textStyle={styles.nativeTextStyle}
            onCopyThought={onCopyThought}
            onCiteText={onCite}
            onReadFromSelection={onRead}
          />
        </>
      );
    }

    const dom = await renderNode(<ThreadMarkdownProbe />);
    expect(dom.querySelector('[data-selection-menu-item="Comment"]')).toBeNull();

    const citeButton = dom.querySelector<HTMLButtonElement>('[data-selection-menu-item="Cite"]');
    const readButton = dom.querySelector<HTMLButtonElement>(
      '[data-selection-menu-item="Read from here"]',
    );
    const copyButton = dom.querySelector<HTMLButtonElement>(
      '[data-selection-menu-item="Copy thought"]',
    );
    expect(citeButton).not.toBeNull();
    expect(readButton).not.toBeNull();
    expect(copyButton).not.toBeNull();

    await act(async () => {
      citeButton!.click();
      readButton!.click();
      copyButton!.click();
    });
    expect(onCite).toHaveBeenCalledTimes(1);
    expect(onRead).toHaveBeenCalledTimes(1);
    expect(onCopyThought).toHaveBeenCalledTimes(1);
  });

  it("renders links, files, and pictures inside headings and tables while keeping long-press commenting", async () => {
    const shaImg = "1".repeat(64);
    const shaPdf = "2".repeat(64);
    const richMessage: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000401"),
      seq: 1,
      at: AT,
      by: "agent",
      body: [
        "## ![diagram](a.png)",
        "",
        "| Option | Look | Details | Web |",
        "| --- | --- | --- | --- |",
        "| A | ![a](a.png) | [report](report.pdf) | [docs](https://example.com) |",
      ].join("\n"),
      files: [
        {
          sha256: shaImg,
          name: "a.png",
          mimeType: "image/png",
          bytes: 512,
          state: "here",
        },
        {
          sha256: shaPdf,
          name: "report.pdf",
          mimeType: "application/pdf",
          bytes: 1024,
          state: "here",
        },
      ],
    } as unknown as AgentMailMessage;

    const registry = makeRegistry({
      [shaImg]: `/assets/${shaImg}`,
      [shaPdf]: `/assets/${shaPdf}`,
    });
    const dom = await renderNode(<InteractiveMailHarness messages={[richMessage]} />, registry);

    // Image-only heading renders its picture and stays long-pressable
    const heading = dom.querySelector<HTMLElement>('[role="header"]');
    expect(heading).not.toBeNull();
    expect(heading!.querySelector('[aria-label="Open a.png"]')).not.toBeNull();
    await act(async () => {
      heading!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(dom.textContent).toContain("Add comment");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });

    // Table renders inline picture, mail-file link, and web link, and row stays long-pressable
    const tableRow = dom.querySelector<HTMLElement>(
      '[data-long-pressable="true"]:not([role="header"])',
    );
    expect(tableRow).not.toBeNull();
    expect(tableRow!.querySelector('[aria-label="Open a.png"]')).not.toBeNull();
    const rowLinks = Array.from(tableRow!.querySelectorAll<HTMLElement>('[role="link"]'));
    expect(rowLinks.map((link) => link.textContent)).toEqual(["report", "docs"]);

    await act(async () => {
      tableRow!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(dom.textContent).toContain("Add comment");
  });

  it("keeps editor text across failed session read, flushes on background and mail switch, and Cancel undoes autosave", async () => {
    const appStateListeners: Array<(state: string) => void> = [];
    vi.spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
      appStateListeners.push(listener as (state: string) => void);
      return {
        remove: () => {
          const idx = appStateListeners.indexOf(listener as (state: string) => void);
          if (idx >= 0) appStateListeners.splice(idx, 1);
        },
      };
    });

    const repliesA: Array<MailReply> = [];
    const dom = await renderNode(
      <InteractiveMailHarness
        mailId={MAIL_A}
        messages={[baseMessage]}
        onReplyChange={(reply) => repliesA.push(reply)}
      />,
    );

    // 1. Failed session read (canComment flips false, not sending): editor stays open, text kept, Save stays available for local draft; sending disables Save with inline reason
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Keep during reconnect",
    );
    await renderNode(
      <InteractiveMailHarness
        mailId={MAIL_A}
        messages={[baseMessage]}
        canComment={false}
        onReplyChange={(reply) => repliesA.push(reply)}
      />,
    );
    const reconnectInput = dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]');
    expect(reconnectInput?.value).toBe("Keep during reconnect");
    expect(
      dom.querySelector<HTMLElement>('[aria-label="Save"]')?.getAttribute("aria-disabled"),
    ).toBeNull();

    // While sending, Save is disabled with an inline reason and text stays
    await renderNode(
      <InteractiveMailHarness
        mailId={MAIL_A}
        messages={[baseMessage]}
        canComment={false}
        sending
        onReplyChange={(reply) => repliesA.push(reply)}
      />,
    );
    expect(
      dom.querySelector<HTMLElement>('[aria-label="Save"]')?.getAttribute("aria-disabled"),
    ).toBe("true");
    expect(dom.querySelector('[role="alert"]')?.textContent).toContain("finish sending");

    // Reconnect restores Save, and Cancel discards cleanly
    await renderNode(
      <InteractiveMailHarness
        mailId={MAIL_A}
        messages={[baseMessage]}
        canComment
        onReplyChange={(reply) => repliesA.push(reply)}
      />,
    );
    expect(
      dom.querySelector<HTMLElement>('[aria-label="Save"]')?.getAttribute("aria-disabled"),
    ).toBeNull();
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(repliesA).toHaveLength(0);

    // 2. Background flush on a NEW comment, followed by Cancel removing the autosaved comment
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Autosaved new note",
    );
    await act(async () => {
      for (const listener of appStateListeners.slice()) listener("background");
    });
    expect(repliesA.at(-1)?.comments.map((c) => c.text)).toEqual(["Autosaved new note"]);
    expect(dom.querySelector("[data-form-sheet]")).not.toBeNull();
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(repliesA.at(-1)?.comments).toEqual([]);

    // 3. Background flush on an EDIT comment, followed by Cancel restoring the old text
    const existingComment: MailComment = {
      id: "c-bg-edit",
      seq: 1,
      on: {
        what: "text",
        file: null,
        heading: "Rollout plan",
        quote: "Rollout plan",
        start: 0,
        end: 12,
        prefix: "",
        suffix: "",
      },
      text: "Original note",
    };
    const editReplies: Array<MailReply> = [];
    await renderNode(
      <InteractiveMailHarness
        key="bg-edit"
        mailId={MAIL_A}
        messages={[baseMessage]}
        initialComments={[existingComment]}
        onReplyChange={(reply) => editReplies.push(reply)}
      />,
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Edit comment: Original note"]')!.click();
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Edited before background",
    );
    await act(async () => {
      for (const listener of appStateListeners.slice()) listener("background");
    });
    expect(editReplies.at(-1)?.comments.map((c) => c.text)).toEqual(["Edited before background"]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(editReplies.at(-1)?.comments.map((c) => c.text)).toEqual(["Original note"]);

    // 4. Registered draft editor flush (e.g. Put off) saves open editor and Cancel still undoes it
    const registeredFlushers = new Set<() => void>();
    const putOffReplies: Array<MailReply> = [];
    await renderNode(
      <InteractiveMailHarness
        key="put-off"
        mailId={MAIL_A}
        messages={[baseMessage]}
        onReplyChange={(reply) => putOffReplies.push(reply)}
        onRegisterEditor={(flush) => {
          registeredFlushers.add(flush);
          return () => registeredFlushers.delete(flush);
        }}
      />,
    );
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Saved before put off",
    );
    await act(async () => {
      for (const flusher of registeredFlushers) flusher();
    });
    expect(putOffReplies.at(-1)?.comments.map((c) => c.text)).toEqual(["Saved before put off"]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(putOffReplies.at(-1)?.comments).toEqual([]);

    // 5. Switching to another mail flushes the open editor to the first mail's draft
    const switchRepliesA: Array<MailReply> = [];
    await renderNode(
      <InteractiveMailHarness
        key="switch-a"
        mailId={MAIL_A}
        messages={[baseMessage]}
        onReplyChange={(reply) => switchRepliesA.push(reply)}
      />,
    );
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Flushed before switching mails",
    );
    await renderNode(
      <InteractiveMailHarness key="switch-b" mailId={MAIL_B} messages={[baseMessage]} />,
    );
    expect(switchRepliesA.at(-1)?.comments.map((c) => c.text)).toEqual([
      "Flushed before switching mails",
    ]);
  });

  it("omits web-button mail-file link labels from phone quotes and matches web prose and table row serializers", async () => {
    const shaDoc = "3".repeat(64);
    const linkBody = [
      "See [plan.md](plan.md) for the steps.",
      "",
      "| Option | Details |",
      "| --- | --- |",
      "| A | See [plan.md](plan.md) for the steps. |",
    ].join("\n");
    const linkMessage: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000402"),
      seq: 1,
      at: AT,
      by: "agent",
      body: linkBody,
      files: [
        {
          sha256: shaDoc,
          name: "plan.md",
          mimeType: "text/markdown",
          bytes: 80,
          state: "here",
        },
      ],
      documents: [{ file: "plan.md", title: "Architecture" }],
    } as unknown as AgentMailMessage;

    let latestReply: MailReply = EMPTY_MAIL_REPLY;
    const dom = await renderNode(
      <InteractiveMailHarness
        messages={[linkMessage]}
        onReplyChange={(reply) => {
          latestReply = reply;
        }}
      />,
    );

    // Comment on the whole sentence spanning the document link on phone
    const proseNode = dom.querySelector<HTMLElement>("[data-enriched-markdown]")!;
    proseNode.dataset.selectedText = "See Architecture for the steps.";
    proseNode.dataset.selectedStart = "0";
    proseNode.dataset.selectedEnd = "31";
    await act(async () => {
      proseNode.querySelector<HTMLButtonElement>('[data-selection-menu-item="Comment"]')!.click();
    });
    expect(dom.textContent).toContain("Add comment");
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Sentence comment",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });

    const proseComment = latestReply.comments.find(isMailTextComment);
    expect(proseComment).toBeDefined();
    // Web omits <button>Architecture</button> from readAssistantText -> "See  for the steps."
    const webProsePlain = "See  for the steps.";
    expect(
      findAssistantCitationText(webProsePlain, {
        text: proseComment!.on.quote,
        start: proseComment!.on.start,
        end: proseComment!.on.end,
        prefix: proseComment!.on.prefix,
        suffix: proseComment!.on.suffix,
      }),
    ).not.toBeNull();

    // Comment on the table row containing the same file link
    const rowEl = dom.querySelector<HTMLElement>('[data-long-pressable="true"]')!;
    await act(async () => {
      rowEl.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Row comment",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });

    const rowComment = latestReply.comments.filter(isMailTextComment)[1];
    expect(rowComment).toBeDefined();
    // Compare directly against web's serializeRenderedMarkdownBlock on a DOM row with <button>
    const webTable = document.createElement("table");
    webTable.innerHTML =
      '<thead><tr><th>Option</th><th>Details</th></tr></thead><tbody><tr><td>A</td><td>See <button type="button">Architecture</button> for the steps.</td></tr></tbody>';
    const webRowQuote = serializeRenderedMarkdownBlock(webTable.querySelector("tbody > tr")!);
    expect(markdownTableQuotesMatch(rowComment!.on.quote, webRowQuote)).toBe(true);
  });

  it("prevents Sheet dismissal while a comment is too long or at the reply limit, keeping Cancel as the way out", async () => {
    const dom = await renderNode(<InteractiveMailHarness messages={[baseMessage]} />);

    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const overlong = "a".repeat(MAIL_COMMENT_MAX_CHARS + 40);
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      overlong,
    );
    expect(dom.querySelector("[data-form-sheet]")?.getAttribute("data-dismiss-disabled")).toBe(
      "true",
    );
    const closeBtn = dom.querySelector<HTMLElement>('[aria-label="Close Add comment"]')!;
    expect(closeBtn.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      closeBtn.click();
    });
    expect(dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')?.value).toBe(
      overlong,
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(dom.querySelector("[data-form-sheet]")).toBeNull();

    // At comment limit while editor is already open
    const makeExisting = (idx: number): MailComment => ({
      id: `limit-${idx}`,
      seq: 1,
      on: {
        what: "text",
        file: null,
        heading: "Rollout plan",
        quote: "Rollout plan",
        start: 0,
        end: 12,
        prefix: "",
        suffix: "",
      },
      text: `Note ${idx}`,
    });
    const almostFull = Array.from({ length: MAIL_REPLY_MAX_COMMENTS - 1 }, (_, i) =>
      makeExisting(i),
    );
    await renderNode(
      <InteractiveMailHarness
        key="limit-dismiss"
        messages={[baseMessage]}
        controlledComments={almostFull}
      />,
    );
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Waiting to save",
    );
    await renderNode(
      <InteractiveMailHarness
        key="limit-dismiss"
        messages={[baseMessage]}
        controlledComments={[...almostFull, makeExisting(MAIL_REPLY_MAX_COMMENTS)]}
      />,
    );
    expect(dom.querySelector("[data-form-sheet]")?.getAttribute("data-dismiss-disabled")).toBe(
      "true",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(dom.querySelector("[data-form-sheet]")).toBeNull();
  });

  it("keeps text in editor and alerts if the edited comment was removed elsewhere before Save", async () => {
    const existing: MailComment = {
      id: "c-gone",
      seq: 1,
      on: {
        what: "text",
        file: null,
        heading: "Rollout plan",
        quote: "Rollout plan",
        start: 0,
        end: 12,
        prefix: "",
        suffix: "",
      },
      text: "Original note",
    };
    const dom = await renderNode(
      <InteractiveMailHarness messages={[baseMessage]} controlledComments={[existing]} />,
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Edit comment: Original note"]')!.click();
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Careful rewrite",
    );

    // Comment removed on another device
    await renderNode(<InteractiveMailHarness messages={[baseMessage]} controlledComments={[]} />);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });

    expect(dom.querySelector("[data-form-sheet]")).not.toBeNull();
    expect(dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')?.value).toBe(
      "Careful rewrite",
    );
    expect(dom.querySelector('[role="alert"]')?.textContent).toContain("removed");
  });

  it("renders 4+ column header-only tables, shows the first column header on stacked cards, and drops selectable on headings and tables so long press wins", async () => {
    const tableMessage: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000403"),
      seq: 1,
      at: AT,
      by: "agent",
      body: [
        "## Rollout plan",
        "",
        "Prose stays selectable.",
        "",
        "| Alpha | Beta | Gamma | Delta |",
        "| --- | --- | --- | --- |",
        "",
        "| Plan | Scope | Risk |",
        "| --- | --- | --- |",
        "| Option A — Single pass | One worker, 4 files | Low |",
        "",
        "| Item | Cost |",
        "| --- | ---: |",
        "| Tea | $6 |",
      ].join("\n"),
      files: [],
    } as unknown as AgentMailMessage;

    const dom = await renderNode(<InteractiveMailHarness messages={[tableMessage]} />);

    // 4-column header-only table renders all four headers
    expect(dom.textContent).toContain("Alpha");
    expect(dom.textContent).toContain("Beta");
    expect(dom.textContent).toContain("Gamma");
    expect(dom.textContent).toContain("Delta");

    // Stacked card shows the first column's header ("Plan")
    expect(dom.textContent).toContain("Plan");

    // Headings and table cells drop selectable so long press opens commenting; prose keeps it
    const selectableTexts = Array.from(
      dom.querySelectorAll<HTMLElement>('[data-selectable="true"]'),
    ).map((el) => el.textContent ?? "");
    expect(selectableTexts).toHaveLength(1);
    expect(selectableTexts[0]).toContain("Prose stays selectable.");
    expect(selectableTexts.some((text) => text.includes("Rollout plan"))).toBe(false);
    expect(selectableTexts.some((text) => text.includes("Option A — Single pass"))).toBe(false);
    expect(selectableTexts.some((text) => text.includes("Tea"))).toBe(false);
  });

  it("opens the comment editor when tapping a strip comment for a document that fails to load", async () => {
    const shaFail = "4".repeat(64);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("boom", { status: 500 }));
    const docMessage: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000404"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Message body.",
      files: [
        {
          sha256: shaFail,
          name: "broken.md",
          mimeType: "text/markdown",
          bytes: 80,
          state: "here",
        },
        {
          sha256: "5".repeat(64),
          name: "missing.md",
          mimeType: "text/markdown",
          bytes: 80,
          state: "failed",
        },
      ],
      documents: [
        { file: "broken.md", title: "Broken doc" },
        { file: "missing.md", title: "Missing doc" },
      ],
    } as unknown as AgentMailMessage;

    const brokenComment: MailComment = {
      id: "c-broken-doc",
      seq: 1,
      on: {
        what: "text",
        file: "broken.md",
        heading: "Overview",
        quote: "Overview",
        start: 0,
        end: 8,
        prefix: "",
        suffix: "",
      },
      text: "Check broken doc",
    };
    const missingComment: MailComment = {
      id: "c-missing-doc",
      seq: 1,
      on: {
        what: "text",
        file: "missing.md",
        heading: "Details",
        quote: "Details",
        start: 0,
        end: 7,
        prefix: "",
        suffix: "",
      },
      text: "Check missing doc",
    };

    const registry = makeRegistry({ [shaFail]: `/assets/${shaFail}` });
    const dom = await renderNode(
      <InteractiveMailHarness
        messages={[docMessage]}
        initialComments={[brokenComment, missingComment]}
      />,
      registry,
    );
    await flush();

    // Document fetch failed -> tapping strip comment still opens Edit comment
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[aria-label="Broken doc · Overview: Check broken doc"]')!
        .click();
    });
    expect(dom.textContent).toContain("Edit comment");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });

    // Document with state="failed" -> tapping strip comment switches and opens Edit comment
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[aria-label="Missing doc · Details: Check missing doc"]')!
        .click();
    });
    expect(dom.textContent).toContain("Edit comment");
  });

  it("flushes and cancels to the local draft while locked, blocks swipe after autosave, closes on sent elsewhere, distinguishes refused from removed, and exposes heading/row link actions", async () => {
    const appStateListeners: Array<(state: string) => void> = [];
    vi.spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
      appStateListeners.push(listener as (state: string) => void);
      return {
        remove: () => {
          const idx = appStateListeners.indexOf(listener as (state: string) => void);
          if (idx >= 0) appStateListeners.splice(idx, 1);
        },
      };
    });

    const replies: Array<MailReply> = [];
    const dom = await renderNode(
      <InteractiveMailHarness
        messages={[baseMessage]}
        onReplyChange={(reply) => replies.push(reply)}
      />,
    );

    // 1. Type while online, flip canComment=false, background flushes to local draft
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Saved while locked",
    );
    await renderNode(
      <InteractiveMailHarness
        messages={[baseMessage]}
        canComment={false}
        onReplyChange={(reply) => replies.push(reply)}
      />,
    );
    await act(async () => {
      for (const listener of appStateListeners.slice()) listener("background");
    });
    expect(replies.at(-1)?.comments.map((c) => c.text)).toEqual(["Saved while locked"]);

    // 2. While sending=true, Cancel refuses to close, keeps comment intact, and shows sending reason (not "removed elsewhere")
    await renderNode(
      <InteractiveMailHarness
        messages={[baseMessage]}
        canComment={false}
        sending
        onReplyChange={(reply) => replies.push(reply)}
      />,
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(dom.querySelector("[data-form-sheet]")).not.toBeNull();
    expect(dom.querySelector('[role="alert"]')?.textContent).toContain("finish sending");
    expect(dom.querySelector('[role="alert"]')?.textContent).not.toContain("removed elsewhere");
    expect(replies.at(-1)?.comments.map((c) => c.text)).toEqual(["Saved while locked"]);

    // 3. Once sending ends (still canComment=false), Cancel removes the autosaved comment and closes
    await renderNode(
      <InteractiveMailHarness
        messages={[baseMessage]}
        canComment={false}
        onReplyChange={(reply) => replies.push(reply)}
      />,
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(dom.querySelector("[data-form-sheet]")).toBeNull();
    expect(replies.at(-1)?.comments).toEqual([]);

    // 3b. Refused write on an existing comment shows "couldn't be saved", never "removed elsewhere", and blocks swipe dismiss
    const keptExisting: MailComment = {
      id: "c-refused",
      seq: 1,
      on: {
        what: "text",
        file: null,
        heading: "Rollout plan",
        quote: "Rollout plan",
        start: 0,
        end: 12,
        prefix: "",
        suffix: "",
      },
      text: "Still here",
    };
    await renderNode(
      <InteractiveMailHarness
        key="refused-write"
        messages={[baseMessage]}
        controlledComments={[keptExisting]}
        refuseWrite
      />,
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Edit comment: Still here"]')!.click();
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Write refused",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });
    expect(dom.querySelector("[data-form-sheet]")).not.toBeNull();
    expect(dom.querySelector("[data-form-sheet]")?.getAttribute("data-dismiss-disabled")).toBe(
      "true",
    );
    expect(dom.querySelector('[role="alert"]')?.textContent).toContain("couldn't be saved");
    expect(dom.querySelector('[role="alert"]')?.textContent).not.toContain("removed elsewhere");

    // 4. Autosaved new comment removed on desktop -> alerts "removed elsewhere"; once sent -> auto-closes
    let latestDraft: MailReply = EMPTY_MAIL_REPLY;
    await renderNode(
      <InteractiveMailHarness
        key="sent-elsewhere"
        messages={[baseMessage]}
        controlledComments={latestDraft.comments}
        onReplyChange={(reply) => {
          latestDraft = reply;
        }}
      />,
    );
    await act(async () => {
      dom
        .querySelector<HTMLElement>('[role="header"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Autosaved then sent",
    );
    await act(async () => {
      for (const listener of appStateListeners.slice()) listener("background");
    });
    expect(latestDraft.comments).toHaveLength(1);
    const autosavedComment = latestDraft.comments[0]!;

    // Deleted on desktop (not sent) -> stays open and alerts
    await renderNode(
      <InteractiveMailHarness
        key="sent-elsewhere"
        messages={[baseMessage]}
        controlledComments={[]}
      />,
    );
    expect(dom.querySelector("[data-form-sheet]")).not.toBeNull();
    expect(dom.querySelector('[role="alert"]')?.textContent).toContain("removed elsewhere");
    expect(
      dom.querySelector<HTMLElement>('[aria-label="Save"]')?.getAttribute("aria-disabled"),
    ).toBe("true");

    // Arrives in a sent user message -> closes automatically without re-adding
    const sentMessage: MailMessageView = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000499"),
      seq: 2,
      at: AT,
      by: "user",
      reply: {
        text: "",
        answers: {},
        comments: [autosavedComment],
        files: [],
      },
    } as unknown as MailMessageView;
    await renderNode(
      <InteractiveMailHarness
        key="sent-elsewhere"
        messages={[baseMessage, sentMessage]}
        controlledComments={[]}
      />,
    );
    expect(dom.querySelector("[data-form-sheet]")).toBeNull();

    // Editing an existing comment that arrives sent with older text keeps newer text and saves under a fresh id
    let sentEditDraft: MailReply = {
      ...EMPTY_MAIL_REPLY,
      comments: [
        {
          id: "c-edit-sent",
          seq: 1,
          text: "Original note",
          on: {
            what: "text",
            file: null,
            heading: "Rollout",
            quote: "Rollout",
            start: 0,
            end: 7,
            prefix: "",
            suffix: "",
          },
        },
      ],
    };
    await renderNode(
      <InteractiveMailHarness
        key="sent-elsewhere-newer"
        messages={[baseMessage]}
        controlledComments={sentEditDraft.comments}
        onReplyChange={(reply) => {
          sentEditDraft = reply;
        }}
      />,
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Edit comment: Original note"]')!.click();
    });
    await setTextareaValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Original note plus follow-up",
    );
    const sentOlderMessage: MailMessageView = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000498"),
      seq: 2,
      at: AT,
      by: "user",
      reply: {
        text: "",
        answers: {},
        comments: [sentEditDraft.comments[0]!],
        files: [],
      },
    } as unknown as MailMessageView;
    sentEditDraft = EMPTY_MAIL_REPLY;
    await renderNode(
      <InteractiveMailHarness
        key="sent-elsewhere-newer"
        messages={[baseMessage, sentOlderMessage]}
        controlledComments={sentEditDraft.comments}
        onReplyChange={(reply) => {
          sentEditDraft = reply;
        }}
      />,
    );
    expect(dom.querySelector("[data-form-sheet]")).not.toBeNull();
    expect(dom.querySelector('[role="alert"]')?.textContent).toContain("already sent");
    expect(
      dom
        .querySelector<HTMLElement>('[aria-label="Delete comment"]')
        ?.getAttribute("aria-disabled"),
    ).toBe("true");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')?.click();
    });
    expect(dom.querySelector("[data-form-sheet]")).toBeNull();
    expect(sentEditDraft.comments).toHaveLength(1);
    expect(sentEditDraft.comments[0]!.id).not.toBe("c-edit-sent");
    expect(sentEditDraft.comments[0]!.text).toBe("Original note plus follow-up");

    // 5. Screen reader accessibility actions expose inline links in headings and rows
    const shaDoc = "6".repeat(64);
    const linkedMsg: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000410"),
      seq: 1,
      at: AT,
      by: "agent",
      body: [
        "## 1. See [plan.md](plan.md)",
        "",
        "| Option | Details |",
        "| --- | --- |",
        "| A | Open [plan.md](plan.md) |",
      ].join("\n"),
      files: [
        {
          sha256: shaDoc,
          name: "plan.md",
          mimeType: "text/markdown",
          bytes: 80,
          state: "here",
        },
      ],
      documents: [{ file: "plan.md", title: "Rollout Plan" }],
    } as unknown as AgentMailMessage;
    await renderNode(<InteractiveMailHarness key="sr-links" messages={[linkedMsg]} />);
    const headingEl = dom.querySelector<HTMLElement>('[role="header"]')!;
    expect(headingEl.getAttribute("data-accessibility-actions")).toContain(
      "open-link-0:Open Rollout Plan",
    );
    const rowEl = dom.querySelector<HTMLElement>(
      '[data-long-pressable="true"]:not([role="header"]):not([role="link"])',
    )!;
    expect(rowEl.getAttribute("data-accessibility-actions")).toContain(
      "open-link-0:Open Rollout Plan",
    );
  });

  it("suppresses nested link activation on release after long-pressing a heading or table row", async () => {
    const openedLinks: string[] = [];
    const linkedMsg: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000411"),
      seq: 1,
      at: AT,
      by: "agent",
      body: [
        "## Read [the guide](https://example.com/guide)",
        "",
        "| Option | Link |",
        "| --- | --- |",
        "| A | [Details](https://example.com/details) |",
      ].join("\n"),
      files: [],
    } as unknown as AgentMailMessage;

    const dom = await renderNode(
      <MailCommentEditorsProvider mailId={MAIL_A} sending={false}>
        <MailTextCommentsProvider
          mailId={MAIL_A}
          messages={[linkedMsg]}
          comments={[]}
          canComment
          onChange={() => true}
        >
          <MailCommentableMarkdown
            seq={1}
            file={null}
            message={linkedMsg}
            markdown={linkedMsg.body}
            onLinkPress={(href) => openedLinks.push(href)}
          />
        </MailTextCommentsProvider>
      </MailCommentEditorsProvider>,
    );

    const heading = dom.querySelector<HTMLElement>('[role="header"]')!;
    const headingLink = heading.querySelector<HTMLElement>('[role="link"]')!;
    expect(headingLink.textContent).toBe("the guide");
    expect(headingLink.getAttribute("data-long-pressable")).toBe("true");
    await act(async () => {
      headingLink.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      headingLink.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      headingLink.click();
    });
    expect(dom.querySelector("[data-form-sheet]")).not.toBeNull();
    expect(openedLinks).toEqual([]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(dom.querySelector("[data-form-sheet]")).toBeNull();

    await act(async () => {
      headingLink.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      headingLink.click();
    });
    expect(openedLinks).toEqual(["https://example.com/guide"]);

    const row = dom.querySelector<HTMLElement>(
      '[data-long-pressable="true"]:not([role="header"]):not([role="link"])',
    )!;
    const rowLink = row.querySelector<HTMLElement>('[role="link"]')!;
    expect(rowLink.textContent).toBe("Details");
    expect(rowLink.getAttribute("data-long-pressable")).toBe("true");
    await act(async () => {
      rowLink.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      rowLink.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      rowLink.click();
    });
    expect(dom.querySelector("[data-form-sheet]")).not.toBeNull();
    expect(openedLinks).toEqual(["https://example.com/guide"]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });

    await act(async () => {
      rowLink.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      rowLink.click();
    });
    expect(openedLinks).toEqual(["https://example.com/guide", "https://example.com/details"]);
  });

  it("opens AssistantCitationSheet when tapping a t3-citation link inside a heading or table cell", async () => {
    const headingHref = formatAssistantCitationHref({
      version: 1,
      environmentId: ENV,
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("msg-1"),
      text: "Quoted from heading",
      start: 0,
      end: 19,
      prefix: "",
      suffix: "",
    });
    const cellHref = formatAssistantCitationHref({
      version: 1,
      environmentId: ENV,
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("msg-2"),
      text: "Quoted from table",
      start: 0,
      end: 17,
      prefix: "",
      suffix: "",
    });
    const openedLinks: string[] = [];
    const citedMsg: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000412"),
      seq: 1,
      at: AT,
      by: "agent",
      body: [
        `## See [Assistant quote](${headingHref})`,
        "",
        "| Source | Ref |",
        "| --- | --- |",
        `| Log | [Assistant quote](${cellHref}) |`,
      ].join("\n"),
      files: [],
    } as unknown as AgentMailMessage;

    const dom = await renderNode(
      <MailCommentEditorsProvider mailId={MAIL_A} sending={false}>
        <MailTextCommentsProvider
          mailId={MAIL_A}
          messages={[citedMsg]}
          comments={[]}
          canComment
          onChange={() => true}
        >
          <MailCommentableMarkdown
            seq={1}
            file={null}
            message={citedMsg}
            markdown={citedMsg.body}
            onLinkPress={(href) => openedLinks.push(href)}
          />
        </MailTextCommentsProvider>
      </MailCommentEditorsProvider>,
    );

    const headingLink = dom.querySelector<HTMLElement>('[role="header"] [role="link"]')!;
    await act(async () => {
      headingLink.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      headingLink.click();
    });
    expect(dom.textContent).toContain("Quoted from heading");
    expect(openedLinks).toEqual([]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close Quote"]')!.click();
    });

    const row = dom.querySelector<HTMLElement>(
      '[data-long-pressable="true"]:not([role="header"]):not([role="link"])',
    )!;
    const rowLink = row.querySelector<HTMLElement>('[role="link"]')!;
    await act(async () => {
      rowLink.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      rowLink.click();
    });
    expect(dom.textContent).toContain("Quoted from table");
    expect(openedLinks).toEqual([]);
  });

  it("drops prose selectability while a comment sheet is open so native selection handles clear", async () => {
    const dom = await renderNode(<InteractiveMailHarness messages={[baseMessage]} />);
    const proseNode = dom.querySelector<HTMLElement>("[data-enriched-markdown]")!;
    expect(proseNode.getAttribute("data-selectable")).toBe("true");

    proseNode.dataset.selectedText = "ten minutes";
    proseNode.dataset.selectedStart = "56";
    proseNode.dataset.selectedEnd = "67";
    await act(async () => {
      proseNode.querySelector<HTMLButtonElement>('[data-selection-menu-item="Comment"]')!.click();
    });

    expect(dom.textContent).toContain("Add comment");
    expect(proseNode.getAttribute("data-selectable")).toBeNull();

    const input = dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]');
    await setTextareaValue(input!, "Make it five");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });

    expect(dom.textContent).not.toContain("Add comment");
    expect(proseNode.getAttribute("data-selectable")).toBe("true");
  });
});
