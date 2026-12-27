import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EMPTY_MAIL_REPLY, type AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  IsoDateTime,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailCards,
  type MailComment,
  type MailDetail,
  type MailFileHash,
  type MailFileView,
  MailId,
  MailMessageId,
  type MailMessageView,
  type MailReply,
  type MailResultRow,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AppState, Pressable, Text, TextInput, View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { assetEnvironment } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { MailCardsProvider } from "./cards/MailCardsProvider";
import { mailboxEnvironment, mailboxStateAtom, type MailboxState } from "./mailboxState";
import {
  isMailCommentSent,
  MailCommentEditorsProvider,
  sentMailCommentText,
  useAutosavedCommentEditor,
  useCommentEditorProblemMessage,
  type AutosavedCommentEditor,
  type CommentEditorProblem,
} from "./mailCommentEditor";
import { MailComposer } from "./MailComposer";
import { changeMailDraft, registerMailDraftEditor, saveMailDraft } from "./mailDraft";
import { createMailDraftStore, StoredMailDraftSchema } from "./mailDraftCore";
import { useMailPins } from "./MailPins";
import { MailPinsProvider } from "./MailPinsProvider";
import { createKeptPerMail, type MailStorageBacking } from "./mailStorage";
import { MailText } from "./MailText";
import { useMailReply, type MailReplyControl } from "./useMailReply";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-editor");
const MAIL_A = MailId.make("00000000-0000-4000-8000-000000000051");
const MAIL_B = MailId.make("00000000-0000-4000-8000-000000000052");
const AT = IsoDateTime.make("2026-12-26T00:00:00.000Z");

type ReadyMailboxView = Extract<MailboxState, { readonly state: "ready" }>["view"];

const origin = {
  arrivedOver: { via: "this_machine", machine: "desk" },
  claimed: {
    environmentId: ENV,
    machine: "desk",
    origin: "internal",
    client: "Release",
  },
} as const;

const makeFile = (name: string): MailFileView =>
  ({
    sha256: `sha-${name}`,
    name,
    mimeType: "image/png",
    bytes: 512,
    state: "here",
  }) as MailFileView;

const resultRows: [MailResultRow, ...MailResultRow[]] = [
  { id: "r1", title: "Migration dry-run", state: "failed", detail: "Timeout on step 2" },
  { id: "r2", title: "Lint check", state: "passed" },
];

const cards: MailCards = {
  checks: {
    title: "Release checks",
    preview: { show: "bullets", bullets: ["1 failed", "1 passed"] },
    full: { preset: "results", rows: resultRows },
  },
};

const baseAgentMessage: AgentMailMessage = {
  id: MailMessageId.make("00000000-0000-4000-8000-000000000201"),
  seq: 1,
  at: AT,
  by: "agent",
  body: "Inspect [Release checks](card:checks).",
  files: [makeFile("shot.png"), makeFile("second.png")],
  cards,
} as unknown as AgentMailMessage;

const makeMail = (
  mailId: MailId = MAIL_A,
  extraMessages: ReadonlyArray<MailMessageView> = [],
): MailDetail =>
  ({
    id: mailId,
    revision: 1,
    kind: "decision",
    status: { state: "open" },
    title: "Release sign-off",
    originalTitle: "Release sign-off",
    sentAt: AT,
    opened: true,
    origin,
    messages: [baseAgentMessage, ...extraMessages],
    questionCount: 0,
    fileCount: 2,
    questions: [],
    actions: [],
    combined: [],
    predictions: {},
    about: [],
    panel: null,
    written: null,
    closing: null,
    draft: null,
  }) as unknown as MailDetail;

function makeRegistry() {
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
  hold(serverEnvironment.connectedProvidersAtom(ENV), []);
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
  hold(
    environmentSession.preparedConnectionValueAtom(ENV),
    Option.some({ httpBaseUrl: "https://desk.test" } as never),
  );
  for (const name of ["shot.png", "second.png"]) {
    hold(
      assetEnvironment.createUrl({
        environmentId: ENV,
        input: {
          resource: {
            _tag: "mail-file",
            mailId: MAIL_A,
            sha256: `sha-${name}` as MailFileHash,
          },
        },
      }),
      AsyncResult.success({ relativeUrl: `/assets/${name}`, expiresAt: AT } as never),
    );
  }
  return registry;
}

function memoryBacking(): MailStorageBacking & { raw: string | null } {
  const state = { raw: null as string | null };
  return {
    get raw() {
      return state.raw;
    },
    set raw(value: string | null) {
      state.raw = value;
    },
    read: async () => state.raw,
    write: async (text) => {
      state.raw = text;
    },
  };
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

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function buttonByText(dom: HTMLElement, text: string): HTMLElement | undefined {
  return Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find((el) =>
    el.textContent?.includes(text),
  );
}

function linkByText(dom: HTMLElement, text: string): HTMLAnchorElement | undefined {
  return Array.from(dom.querySelectorAll<HTMLAnchorElement>("a")).find(
    (el) => el.textContent === text,
  );
}

type EditorTarget = "row" | "pin" | "text";

const TARGETS: ReadonlyArray<EditorTarget> = ["row", "pin", "text"];

const makeCommentForTarget = (target: EditorTarget, id: string, text: string): MailComment =>
  target === "row"
    ? { id, seq: 1, text, on: { what: "result", card: "checks", row: "r1" } }
    : target === "pin"
      ? { id, seq: 1, text, on: { what: "picture", file: "shot.png", x: 0.25, y: 0.35, pin: 1 } }
      : {
          id,
          seq: 1,
          text,
          on: {
            what: "text",
            file: null,
            quote: "Inspect",
            start: 0,
            end: 7,
            prefix: "",
            suffix: "",
          },
        };

const inputLabelOf = (target: EditorTarget): string =>
  target === "row"
    ? "Comment on this row…"
    : target === "pin"
      ? "Comment on this spot…"
      : "Plain text comment…";

interface PlainTextDraft {
  readonly id: string;
  readonly text: string;
  readonly openedWith: string;
  readonly isNew: boolean;
}

function PlainTextCommentHarness(props: {
  readonly mailId: MailId;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly sending: boolean;
  readonly onChange: (update: (reply: MailReply) => MailReply) => boolean;
  readonly onFlushDraft?: () => void;
  readonly onRegisterEditor?: (flush: () => void) => () => void;
}) {
  const { mailId, messages, comments, sending, onChange, onFlushDraft, onRegisterEditor } = props;
  const [draft, setDraft] = useState<PlainTextDraft | null>(null);
  const editor = useAutosavedCommentEditor({
    mailId,
    draft,
    sending,
    atLimit: comments.length >= MAIL_REPLY_MAX_COMMENTS,
    storedText: (id) => comments.find((comment) => comment.id === id)?.text,
    sentText: (id) => sentMailCommentText(messages, id),
    save: (active, text, options) =>
      !sending &&
      onChange((reply) => {
        if (isMailCommentSent(messages, active.id)) return reply;
        const exists = reply.comments.some((comment) => comment.id === active.id);
        if (options.updateOnly && !exists) return reply;
        if (exists) {
          return {
            ...reply,
            comments: reply.comments.map((comment) =>
              comment.id === active.id ? { ...comment, text } : comment,
            ),
          };
        }
        if (reply.comments.length >= MAIL_REPLY_MAX_COMMENTS) return reply;
        return {
          ...reply,
          comments: [...reply.comments, makeCommentForTarget("text", active.id, text)],
        };
      }),
    remove: (active) =>
      !sending &&
      onChange((reply) => ({
        ...reply,
        comments: reply.comments.filter((comment) => comment.id !== active.id),
      })),
    onClose: () => setDraft(null),
    flushDraft: onFlushDraft,
    registerEditor: onRegisterEditor,
  });

  const problemMessage = useCommentEditorProblemMessage(editor.problem);

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Start new text comment"
        onPress={() => setDraft({ id: "text-new", text: "", openedWith: "", isNew: true })}
      />
      {comments
        .filter((comment) => comment.on.what === "text")
        .map((comment) => (
          <Pressable
            key={comment.id}
            accessibilityRole="button"
            accessibilityLabel={`Edit text comment ${comment.id}`}
            onPress={() =>
              setDraft({
                id: comment.id,
                text: comment.text,
                openedWith: comment.text,
                isNew: false,
              })
            }
          />
        ))}
      {draft !== null ? (
        <View>
          <TextInput
            accessibilityLabel="Plain text comment…"
            value={draft.text}
            onChangeText={(text) => setDraft({ ...draft, text })}
          />
          {problemMessage !== null ? <Text accessibilityRole="alert">{problemMessage}</Text> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel"
            onPress={() => {
              editor.cancel();
            }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save comment"
            disabled={!editor.canSave}
            onPress={() => {
              if (!editor.canSave) return;
              editor.save();
            }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close text editor"
            onPress={() => {
              editor.saveAndClose();
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

interface HarnessOptions {
  readonly initialComments?: ReadonlyArray<MailComment>;
  readonly mail?: MailDetail;
  readonly canComment?: boolean;
  readonly sending?: boolean;
  readonly tabActive?: boolean;
  readonly withComposer?: {
    readonly onSend: (reply: MailReply) => void;
    readonly onFinish?: () => void;
  };
}

async function mountEditorHarness(options: HarnessOptions = {}) {
  const appStateListeners: Array<(state: string) => void> = [];
  vi.spyOn(AppState, "addEventListener").mockImplementation((_event, listener) => {
    appStateListeners.push(listener as (state: string) => void);
    return {
      remove: () => {
        const idx = appStateListeners.indexOf(listener as (state: string) => void);
        if (idx >= 0) appStateListeners.splice(idx, 1);
      },
    };
  });

  const backing = memoryBacking();
  const kept = createKeptPerMail(backing, StoredMailDraftSchema);
  let currentMail = options.mail ?? makeMail(MAIL_A);
  const mailRef = { environmentId: ENV, mailId: currentMail.id };
  const onChangeSpy = vi.fn();

  const store = createMailDraftStore({
    kept,
    readMail: (ref) => (ref.mailId === currentMail.id ? currentMail : null),
    saveDraft: async (_ref, input) => ({
      _tag: "Success",
      value: { outcome: "saved", draft: { reply: input.reply, savedAt: AT } },
    }),
    saveAfterMs: 60_000,
  });
  await store.hydrate();
  if (options.initialComments !== undefined && options.initialComments.length > 0) {
    store.changeMailDraft(mailRef, (reply) => ({ ...reply, comments: options.initialComments! }));
  }

  let state = {
    mail: currentMail,
    canComment: options.canComment ?? true,
    sending: options.sending ?? false,
    tabActive: options.tabActive ?? true,
  };

  function PinOpener(props: { readonly commentId?: string }) {
    const pins = useMailPins();
    return (
      <>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open existing pin"
          onPress={() => pins.open(1, "shot.png", props.commentId)}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open picture viewer"
          onPress={() => pins.open(1, "shot.png")}
        />
      </>
    );
  }

  function Harness(props: typeof state) {
    const activeRef = { environmentId: ENV, mailId: props.mail.id };
    const reply = useSyncExternalStore(
      store.subscribe,
      () => store.readMailDraft(activeRef),
      () => store.readMailDraft(activeRef),
    );
    const onChange = (update: (current: MailReply) => MailReply) => {
      if (props.sending) return false;
      onChangeSpy();
      return store.changeMailDraft(activeRef, update);
    };
    const firstPinId = reply.comments.find((c) => c.on.what === "picture")?.id;
    const tabContext = {
      active: props.tabActive,
      isActive: () => props.tabActive,
    };

    const composerControl: MailReplyControl | null = options.withComposer
      ? ({
          mailRef: activeRef,
          mail: props.mail,
          agent: "Agent",
          messages: props.mail.messages,
          seen: 1,
          waiting: [],
          showWaiting: () => undefined,
          questions: [],
          usersTurn: true,
          canReply: props.canComment,
          awayReason: null,
          sending: props.sending,
          reply,
          isEmpty:
            reply.text.trim() === "" &&
            Object.keys(reply.answers).length === 0 &&
            reply.comments.length === 0 &&
            reply.files.length === 0,
          uploads: [],
          notice: null,
          dismissNotice: () => undefined,
          setNoticeError: () => undefined,
          chips: [],
          takesDone:
            reply.text.trim() === "" &&
            reply.comments.length === 0 &&
            reply.files.length === 0 &&
            Object.keys(reply.answers).length === 0,
          setText: (text: string) => onChange((before) => ({ ...before, text })),
          setAnswer: () => undefined,
          removeFile: () => undefined,
          addFiles: () => undefined,
          stopUpload: () => undefined,
          send: async (text: string) => {
            const latest = store.readMailDraft(activeRef);
            options.withComposer!.onSend({ ...latest, text });
          },
          finish: async () => {
            options.withComposer!.onFinish?.();
          },
        } as unknown as MailReplyControl)
      : null;

    return (
      <NativeWorkspaceTabActivityContext value={tabContext}>
        <MailCommentEditorsProvider mailId={props.mail.id} sending={props.sending}>
          <MailPinsProvider
            mailRef={activeRef}
            machine="desk"
            messages={props.mail.messages}
            comments={reply.comments}
            canComment={props.canComment}
            sending={props.sending}
            onChange={onChange}
            onFlushDraft={() => void store.saveMailDraft(activeRef)}
            onRegisterEditor={(flush) => store.registerMailDraftEditor(activeRef, flush)}
          >
            <MailCardsProvider
              mail={props.mail}
              mailRef={activeRef}
              machine="desk"
              messages={props.mail.messages}
              comments={reply.comments}
              canComment={props.canComment}
              sending={props.sending}
              onChange={onChange}
              onFlushDraft={() => void store.saveMailDraft(activeRef)}
              onRegisterEditor={(flush) => store.registerMailDraftEditor(activeRef, flush)}
            >
              <MailText message={baseAgentMessage} />
              <PinOpener commentId={firstPinId} />
              <PlainTextCommentHarness
                mailId={props.mail.id}
                messages={props.mail.messages}
                comments={reply.comments}
                sending={props.sending}
                onChange={onChange}
                onFlushDraft={() => void store.saveMailDraft(activeRef)}
                onRegisterEditor={(flush) => store.registerMailDraftEditor(activeRef, flush)}
              />
              {composerControl !== null ? (
                <MailComposer control={composerControl} bottomInset={0} />
              ) : null}
            </MailCardsProvider>
          </MailPinsProvider>
        </MailCommentEditorsProvider>
      </NativeWorkspaceTabActivityContext>
    );
  }

  const registry = makeRegistry();
  const dom = await renderNode(<Harness {...state} />, registry);

  const rerender = async (patch: Partial<typeof state>) => {
    state = { ...state, ...patch };
    currentMail = state.mail;
    await renderNode(<Harness {...state} />, registry);
  };

  const triggerBackground = async () => {
    await act(async () => {
      for (const listener of Array.from(appStateListeners)) listener("background");
    });
  };

  const openEditor = async (
    target: EditorTarget,
    mode: "new" | "existing",
    existingId?: string,
  ) => {
    if (target === "row") {
      await act(async () => {
        linkByText(dom, "Release checks")!.click();
      });
      await act(async () => {
        dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
      });
      await act(async () => {
        buttonByText(dom, "Migration dry-run")!.click();
      });
      if (mode === "new") {
        await act(async () => {
          dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
        });
      } else {
        const existing = store.readMailDraft(mailRef).comments.find((c) => c.id === existingId)!;
        await act(async () => {
          dom.querySelector<HTMLElement>(`[aria-label="${existing.text}"]`)!.click();
        });
      }
      return;
    }
    if (target === "pin") {
      if (mode === "existing") {
        await act(async () => {
          dom.querySelector<HTMLElement>('[aria-label="Open existing pin"]')!.click();
        });
      } else {
        if (dom.querySelector('[aria-label="Close picture"]') === null) {
          await act(async () => {
            dom.querySelector<HTMLElement>('[aria-label="Open picture viewer"]')!.click();
          });
        }
        await act(async () => {
          for (const el of Array.from(dom.querySelectorAll<HTMLElement>("[data-has-layout]"))) {
            el.dispatchEvent(
              new CustomEvent("t3-layout", { detail: { x: 0, y: 0, width: 400, height: 300 } }),
            );
          }
          for (const img of Array.from(dom.querySelectorAll<HTMLElement>("[data-image]"))) {
            img.dispatchEvent(
              new CustomEvent("t3-image-load", { detail: { width: 800, height: 600 } }),
            );
          }
        });
        const placeSurface = dom.querySelector<HTMLElement>(
          '[aria-label="Tap to place a comment pin on shot.png"]',
        );
        expect(placeSurface).not.toBeNull();
        await act(async () => {
          placeSurface!.dispatchEvent(
            new MouseEvent("click", { bubbles: true, clientX: 120, clientY: 90 }),
          );
        });
      }
      return;
    }
    if (mode === "new") {
      await act(async () => {
        dom.querySelector<HTMLElement>('[aria-label="Start new text comment"]')!.click();
      });
    } else {
      await act(async () => {
        dom.querySelector<HTMLElement>(`[aria-label="Edit text comment ${existingId}"]`)!.click();
      });
    }
  };

  const readInput = (target: EditorTarget) =>
    dom.querySelector<HTMLInputElement>(`[aria-label="${inputLabelOf(target)}"]`);

  const typeInEditor = async (target: EditorTarget, text: string) => {
    const input = readInput(target)!;
    await act(async () => {
      setInputValue(input, text);
    });
  };

  const clickClose = async (target: EditorTarget) => {
    await act(async () => {
      if (target === "row") {
        dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
      } else if (target === "pin") {
        dom.querySelector<HTMLElement>('[aria-label="Close picture"]')!.click();
      } else {
        dom.querySelector<HTMLElement>('[aria-label="Close text editor"]')!.click();
      }
    });
  };

  return {
    dom,
    store,
    mailRef,
    onChangeSpy,
    rerender,
    triggerBackground,
    openEditor,
    readInput,
    typeInEditor,
    clickClose,
    dispose: () => store.dispose(),
  };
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
  if (container !== null) {
    container.remove();
    container = null;
  }
});

describe("mailCommentEditor 12-row contract across card row, pin, and plain text comment", () => {
  it("row 1: Cancel without an autosave leaves draft alone even when desktop changed stored text", async () => {
    for (const target of TARGETS) {
      const id = `r1-${target}`;
      const h = await mountEditorHarness({
        initialComments: [makeCommentForTarget(target, id, "Original")],
      });
      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, "Local unkept edit");

      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({
          ...reply,
          comments: reply.comments.map((c) => (c.id === id ? { ...c, text: "Desktop newer" } : c)),
        }));
      });
      h.onChangeSpy.mockClear();

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
      });

      expect(h.readInput(target)).toBeNull();
      expect(h.onChangeSpy).not.toHaveBeenCalled();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Desktop newer",
      );
      h.dispose();
    }
  });

  it("row 2: Cancel after an autosave leaves newer desktop text alone and reverts only when stored still matches", async () => {
    for (const target of TARGETS) {
      const id = `r2-${target}`;
      const h = await mountEditorHarness({
        initialComments: [makeCommentForTarget(target, id, "Original")],
      });
      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, "Phone v1");
      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Phone v1",
      );

      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({
          ...reply,
          comments: reply.comments.map((c) => (c.id === id ? { ...c, text: "Desktop v2" } : c)),
        }));
      });

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
      });
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Desktop v2",
      );

      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, "Phone v3");
      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Phone v3",
      );
      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
      });
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Desktop v2",
      );
      h.dispose();
    }
  });

  it("row 3: comment deleted elsewhere is never re-added by Save, autosave, or Cancel, and keeps user text with an alert", async () => {
    for (const target of TARGETS) {
      const id = `r3-${target}`;
      const h = await mountEditorHarness({
        initialComments: [makeCommentForTarget(target, id, "Original")],
      });
      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, "Important local edit");

      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({
          ...reply,
          comments: reply.comments.filter((c) => c.id !== id),
        }));
      });

      expect(h.dom.textContent).toContain(
        "This comment was removed elsewhere. Your text is still here.",
      );
      expect(h.readInput(target)?.value).toBe("Important local edit");

      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Save comment"]')!.click();
      });
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);
      expect(h.readInput(target)?.value).toBe("Important local edit");

      await h.clickClose(target);
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);
      expect(h.readInput(target)?.value).toBe("Important local edit");

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
      });
      expect(h.readInput(target)).toBeNull();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);

      await h.openEditor(target, "new");
      await h.typeInEditor(target, "Autosaved new on phone");
      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(1);
      const autoId = h.store.readMailDraft(h.mailRef).comments[0]!.id;

      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({
          ...reply,
          comments: reply.comments.filter((c) => c.id !== autoId),
        }));
      });
      await h.typeInEditor(target, "Autosaved new on phone v2");
      expect(h.dom.textContent).toContain(
        "This comment was removed elsewhere. Your text is still here.",
      );
      await h.triggerBackground();
      await h.clickClose(target);
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);
      expect(h.readInput(target)?.value).toBe("Autosaved new on phone v2");

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
      });
      expect(h.readInput(target)).toBeNull();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);
      h.dispose();
    }
  });

  it("row 4a: comment already sent elsewhere closes when trimmed text matches what was sent", async () => {
    for (const target of TARGETS) {
      const id = `r4a-${target}`;
      const comment = makeCommentForTarget(target, id, "Original");
      const h = await mountEditorHarness({ initialComments: [comment] });
      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, "  Original  ");

      const sentMessage: MailMessageView = {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000298"),
        seq: 2,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "web",
        reply: { ...EMPTY_MAIL_REPLY, comments: [comment] },
        delivery: { reached: "thread" },
      } as unknown as MailMessageView;

      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({ ...reply, comments: [] }));
      });
      await h.rerender({ mail: makeMail(MAIL_A, [sentMessage]) });

      expect(h.readInput(target)).toBeNull();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);

      await h.openEditor(target, "new");
      await h.typeInEditor(target, "Autosaved then sent unchanged");
      await h.triggerBackground();
      const autoComment = h.store.readMailDraft(h.mailRef).comments[0]!;
      const sentNewMessage: MailMessageView = {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000297"),
        seq: 3,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "web",
        reply: { ...EMPTY_MAIL_REPLY, comments: [autoComment] },
        delivery: { reached: "thread" },
      } as unknown as MailMessageView;
      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({ ...reply, comments: [] }));
      });
      await h.rerender({ mail: makeMail(MAIL_A, [sentMessage, sentNewMessage]) });

      expect(h.readInput(target)).toBeNull();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);
      h.dispose();
    }
  });

  it("row 4b: comment already sent elsewhere stays open with newer text; X and Back stay open, Save adds under a new id, Cancel drops", async () => {
    for (const target of TARGETS) {
      const id = `r4b-${target}`;
      const comment = makeCommentForTarget(target, id, "Original");
      const h = await mountEditorHarness({ initialComments: [comment] });
      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, "Unfinished follow-up");

      const sentMessage: MailMessageView = {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000299"),
        seq: 2,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "web",
        reply: { ...EMPTY_MAIL_REPLY, comments: [comment] },
        delivery: { reached: "thread" },
      } as unknown as MailMessageView;

      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({ ...reply, comments: [] }));
      });
      await h.rerender({ mail: makeMail(MAIL_A, [sentMessage]) });

      expect(h.readInput(target)?.value).toBe("Unfinished follow-up");
      expect(h.dom.textContent).toContain(
        "This comment was already sent. Your text is still here.",
      );
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);

      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(0);

      await h.clickClose(target);
      expect(h.readInput(target)?.value).toBe("Unfinished follow-up");

      const modal = h.dom.querySelector<HTMLElement>("[data-modal]");
      if (modal !== null) {
        await act(async () => {
          modal.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        expect(h.readInput(target)?.value).toBe("Unfinished follow-up");
      }

      if (target === "pin") {
        await act(async () => {
          h.dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
        });
        expect(h.readInput(target)?.value).toBe("Unfinished follow-up");
      }

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Save comment"]')!.click();
      });
      expect(h.readInput(target)).toBeNull();
      const added = h.store.readMailDraft(h.mailRef).comments;
      expect(added).toHaveLength(1);
      expect(added[0]?.id).not.toBe(id);
      expect(added[0]?.text).toBe("Unfinished follow-up");

      await h.openEditor(target, "new");
      await h.typeInEditor(target, "Autosaved new v1");
      await h.triggerBackground();
      const autoComment = h.store
        .readMailDraft(h.mailRef)
        .comments.find((c) => c.text === "Autosaved new v1")!;
      await h.typeInEditor(target, "Autosaved new v2");

      const sentAutoMessage: MailMessageView = {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000296"),
        seq: 3,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "web",
        reply: { ...EMPTY_MAIL_REPLY, comments: [autoComment] },
        delivery: { reached: "thread" },
      } as unknown as MailMessageView;
      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({
          ...reply,
          comments: reply.comments.filter((c) => c.id !== autoComment.id),
        }));
      });
      await h.rerender({ mail: makeMail(MAIL_A, [sentMessage, sentAutoMessage]) });

      expect(h.readInput(target)?.value).toBe("Autosaved new v2");
      expect(h.dom.textContent).toContain(
        "This comment was already sent. Your text is still here.",
      );
      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({
          ...reply,
          comments: Array.from({ length: MAIL_REPLY_MAX_COMMENTS }, (_, index) =>
            makeCommentForTarget("row", `filler-${index}`, `Filler ${index}`),
          ),
        }));
      });
      expect(
        h.dom
          .querySelector<HTMLElement>('[aria-label="Save comment"]')!
          .getAttribute("aria-disabled"),
      ).toBe("true");
      expect(h.dom.textContent).toContain(
        `One reply takes ${MAIL_REPLY_MAX_COMMENTS} comments. Send these first, then go on.`,
      );
      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({
          ...reply,
          comments: [makeCommentForTarget(target, "kept-after-limit", "Unfinished follow-up")],
        }));
      });
      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
      });
      expect(h.readInput(target)).toBeNull();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(1);
      expect(h.store.readMailDraft(h.mailRef).comments[0]?.text).toBe("Unfinished follow-up");
      h.dispose();
    }
  });

  it("row 5: autosave with unchanged text does not write again", async () => {
    for (const target of TARGETS) {
      const id = `r5-${target}`;
      const h = await mountEditorHarness({
        initialComments: [makeCommentForTarget(target, id, "Keep me")],
      });
      await h.openEditor(target, "existing", id);
      h.onChangeSpy.mockClear();

      await h.triggerBackground();
      expect(h.onChangeSpy).not.toHaveBeenCalled();

      await h.typeInEditor(target, "Updated once");
      await h.triggerBackground();
      expect(h.onChangeSpy).toHaveBeenCalledTimes(1);

      h.onChangeSpy.mockClear();
      await h.triggerBackground();
      expect(h.onChangeSpy).not.toHaveBeenCalled();
      h.dispose();
    }
  });

  it("row 6: erasing text after an autosave reverts or removes like Cancel on autosave and close", async () => {
    for (const target of TARGETS) {
      const id = `r6-${target}`;
      const h = await mountEditorHarness({
        initialComments: [makeCommentForTarget(target, id, "Before edit")],
      });
      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, "Temporary edit");
      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Temporary edit",
      );

      await h.typeInEditor(target, "   ");
      await h.clickClose(target);

      expect(h.readInput(target)).toBeNull();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Before edit",
      );

      await h.openEditor(target, "new");
      await h.typeInEditor(target, "Will erase");
      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(2);
      await h.typeInEditor(target, "");
      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(1);
      h.dispose();
    }
  });

  it("row 7: X, Back, pin swipe, and tab blur stay open when a save is refused, and Cancel on an inactive tab closes the overlay", async () => {
    for (const target of TARGETS) {
      const id = `r7-${target}`;
      const h = await mountEditorHarness({
        initialComments: [makeCommentForTarget(target, id, "Original")],
      });
      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, "x".repeat(MAIL_COMMENT_MAX_CHARS + 5));

      await h.clickClose(target);
      expect(h.readInput(target)?.value.length).toBe(MAIL_COMMENT_MAX_CHARS + 5);

      const modal = h.dom.querySelector<HTMLElement>("[data-modal]");
      if (modal !== null) {
        await act(async () => {
          modal.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        expect(h.readInput(target)?.value.length).toBe(MAIL_COMMENT_MAX_CHARS + 5);
      }

      if (target === "pin") {
        const scroller = h.dom.querySelector<HTMLElement>("[data-scroll-view]");
        expect(scroller).not.toBeNull();
        await act(async () => {
          scroller!.dispatchEvent(
            new CustomEvent("t3-momentum-scroll-end", {
              detail: {
                contentOffset: { x: 402, y: 0 },
                layoutMeasurement: { width: 402, height: 300 },
              },
            }),
          );
        });
        expect(h.dom.textContent).toContain("1 / 2");
        expect(h.readInput(target)?.value.length).toBe(MAIL_COMMENT_MAX_CHARS + 5);
      }

      await h.rerender({ tabActive: false });
      expect(h.readInput(target)?.value.length).toBe(MAIL_COMMENT_MAX_CHARS + 5);

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
      });
      expect(h.readInput(target)).toBeNull();
      if (target === "row" || target === "pin") {
        expect(h.dom.querySelector("[data-modal]")).toBeNull();
      }
      h.dispose();
    }

    const pinArrows = await mountEditorHarness({
      initialComments: [makeCommentForTarget("pin", "r7-arrows", "Pin text")],
    });
    await pinArrows.openEditor("pin", "existing", "r7-arrows");
    await pinArrows.typeInEditor("pin", "Saved before paging");
    await act(async () => {
      pinArrows.dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(pinArrows.store.readMailDraft(pinArrows.mailRef).comments[0]?.text).toBe(
      "Saved before paging",
    );
    await act(async () => {
      pinArrows.dom.querySelector<HTMLElement>('[aria-label="Next picture"]')!.click();
    });
    expect(pinArrows.dom.textContent).toContain("2 / 2");
    pinArrows.dispose();
  });

  it("pin card small X saves new and existing pins and stays open on refusal while Cancel drops", async () => {
    const h = await mountEditorHarness({
      initialComments: [makeCommentForTarget("pin", "pin-x-existing", "Initial pin")],
    });
    await h.openEditor("pin", "existing", "pin-x-existing");
    await h.typeInEditor("pin", "Edited via small X");
    await act(async () => {
      h.dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(h.readInput("pin")).toBeNull();
    expect(
      h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === "pin-x-existing")?.text,
    ).toBe("Edited via small X");

    await h.openEditor("pin", "new");
    await h.typeInEditor("pin", "New pin via small X");
    await act(async () => {
      h.dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(h.readInput("pin")).toBeNull();
    expect(h.store.readMailDraft(h.mailRef).comments.map((c) => c.text)).toEqual([
      "Edited via small X",
      "New pin via small X",
    ]);

    await h.openEditor("pin", "new");
    await h.typeInEditor("pin", "m".repeat(MAIL_COMMENT_MAX_CHARS + 3));
    await act(async () => {
      h.dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(h.readInput("pin")?.value.length).toBe(MAIL_COMMENT_MAX_CHARS + 3);
    await act(async () => {
      h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(h.readInput("pin")).toBeNull();
    expect(h.store.readMailDraft(h.mailRef).comments).toHaveLength(2);
    h.dispose();
  });

  it("row 8: Save while sending is disabled with an inline reason and X stays open", async () => {
    for (const target of TARGETS) {
      const id = `r8-${target}`;
      const h = await mountEditorHarness({
        initialComments: [makeCommentForTarget(target, id, "Original")],
      });
      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, "Edited before send started");

      await h.rerender({ sending: true });

      const saveBtn = h.dom.querySelector<HTMLElement>('[aria-label="Save comment"]')!;
      expect(saveBtn.getAttribute("aria-disabled")).toBe("true");
      expect(h.dom.textContent).toContain("Wait for the reply to finish sending.");

      await h.clickClose(target);
      expect(h.readInput(target)?.value).toBe("Edited before send started");

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
      });
      expect(h.readInput(target)).toBeNull();
      h.dispose();
    }
  });

  it("row 9: text over MAIL_COMMENT_MAX_CHARS is never cut silently, disables Save, and refuses autosave and close", async () => {
    for (const target of TARGETS) {
      const id = `r9-${target}`;
      const overLimit = "a".repeat(MAIL_COMMENT_MAX_CHARS + 12);
      const h = await mountEditorHarness({
        initialComments: [makeCommentForTarget(target, id, "Short")],
      });
      await h.openEditor(target, "existing", id);
      await h.typeInEditor(target, overLimit);

      expect(h.readInput(target)?.value.length).toBe(MAIL_COMMENT_MAX_CHARS + 12);
      expect(h.dom.textContent).toContain(MAIL_COMMENT_MAX_CHARS.toLocaleString("en-US"));
      expect(
        h.dom
          .querySelector<HTMLElement>('[aria-label="Save comment"]')!
          .getAttribute("aria-disabled"),
      ).toBe("true");

      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Short",
      );

      await h.clickClose(target);
      expect(h.readInput(target)?.value.length).toBe(MAIL_COMMENT_MAX_CHARS + 12);
      h.dispose();
    }
  });

  it("row 10: Send with an editor open enables Send, hides Done, settles the comment, and aborts on refusal", async () => {
    for (const target of TARGETS) {
      const sentReplies: Array<MailReply> = [];
      const h = await mountEditorHarness({
        withComposer: { onSend: (reply) => sentReplies.push(reply) },
      });

      expect(h.dom.querySelector<HTMLElement>('[aria-label="Done"]')).not.toBeNull();
      expect(
        h.dom.querySelector<HTMLElement>('[aria-label="Send"]')!.getAttribute("aria-disabled"),
      ).toBe("true");

      await h.openEditor(target, "new");
      await h.typeInEditor(target, "Ship after checking");

      expect(h.dom.querySelector<HTMLElement>('[aria-label="Done"]')).toBeNull();
      expect(
        h.dom.querySelector<HTMLElement>('[aria-label="Send"]')!.getAttribute("aria-disabled"),
      ).toBeNull();

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
      });

      expect(sentReplies).toHaveLength(1);
      expect(sentReplies[0]?.comments.map((c) => c.text)).toEqual(["Ship after checking"]);
      expect(h.readInput(target)).toBeNull();

      await h.openEditor(target, "new");
      await h.typeInEditor(target, "z".repeat(MAIL_COMMENT_MAX_CHARS + 5));
      await act(async () => {
        h.store.changeMailDraft(h.mailRef, (reply) => ({ ...reply, text: "Reply text" }));
      });
      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
      });
      expect(sentReplies).toHaveLength(1);
      expect(h.readInput(target)?.value.length).toBe(MAIL_COMMENT_MAX_CHARS + 5);
      h.dispose();
    }

    const pinSentReplies: Array<MailReply> = [];
    const pinHarness = await mountEditorHarness({
      initialComments: [makeCommentForTarget("pin", "pin-send", "Old pin")],
      withComposer: { onSend: (reply) => pinSentReplies.push(reply) },
    });
    await pinHarness.openEditor("pin", "existing", "pin-send");
    await pinHarness.typeInEditor("pin", "Updated pin before send");
    await act(async () => {
      pinHarness.dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    expect(pinSentReplies).toHaveLength(1);
    expect(pinSentReplies[0]?.comments.map((c) => c.text)).toEqual(["Updated pin before send"]);
    pinHarness.dispose();
  });

  it("settles an open comment editor through the real useMailReply hook for both Send and an action chip", async () => {
    const realEnv = EnvironmentId.make("env-real-reply");
    const mailSendId = MailId.make("00000000-0000-4000-8000-000000000061");
    const mailChipId = MailId.make("00000000-0000-4000-8000-000000000062");
    const makeActionMail = (mailId: MailId, withChip: boolean): MailDetail => {
      const agentMessage: AgentMailMessage = {
        ...baseAgentMessage,
        actions: withChip ? [{ id: "approve", label: "Approve" }] : [],
      } as unknown as AgentMailMessage;
      return {
        ...makeMail(mailId),
        origin: {
          ...origin,
          claimed: { ...origin.claimed, environmentId: realEnv },
        },
        messages: [agentMessage],
        actions: withChip ? [{ id: "approve", label: "Approve" }] : [],
      } as unknown as MailDetail;
    };

    const posted: Array<{ readonly mailId: MailId; readonly reply: MailReply }> = [];
    const target = new PrimaryConnectionTarget({
      environmentId: realEnv,
      label: "Desk",
      httpBaseUrl: "https://desk.test",
      wsBaseUrl: "wss://desk.test",
    });
    const envLayer = Layer.effect(
      EnvironmentRegistry.EnvironmentRegistry,
      Effect.gen(function* () {
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
            desired: true,
            network: "online",
            attempt: 1,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(
            Option.some({
              client: {
                [WS_METHODS.mailboxReply]: (input: {
                  readonly mails: ReadonlyArray<{
                    readonly mailId: MailId;
                    readonly reply: MailReply;
                  }>;
                }) =>
                  Effect.sync(() => {
                    for (const mail of input.mails) {
                      posted.push({ mailId: mail.mailId, reply: mail.reply });
                    }
                    return { now: AT, undoUntil: AT };
                  }),
                [WS_METHODS.mailboxSaveDraft]: () =>
                  Effect.succeed({ outcome: "saved" as const, draft: null }),
              },
              ready: Effect.void,
            } as unknown as RpcSession),
          ),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map());
        const environment = {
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
        return environment as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      }),
    );

    const holdReal = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
      appAtomRegistry.ensureNode(atom).setInitialValue(value);
      appAtomRegistry.mount(atom);
    };
    holdReal(connectionAtomRuntime.layer, envLayer as never);
    holdReal(mobilePreferencesAtom, AsyncResult.success({}));
    holdReal(environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() });
    holdReal(
      environmentCatalog.stateAtom(realEnv),
      AsyncResult.success(AVAILABLE_CONNECTION_STATE),
    );
    holdReal(serverEnvironment.configValueAtom(realEnv), null);
    holdReal(serverEnvironment.connectedProvidersAtom(realEnv), []);
    holdReal(
      environmentSession.sessionStateAtom(realEnv),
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
    holdReal(mailboxStateAtom, {
      state: "ready",
      environmentId: realEnv,
      name: "desk",
      away: null,
      view: {
        mails: [],
        counts: { open: 0, incoming: 0 },
        icons: {},
        closedRevision: 1,
        stuck: [],
      } as unknown as ReadyMailboxView,
    });

    function RealReplyHarness(props: { readonly mail: MailDetail }) {
      const ref = { environmentId: realEnv, mailId: props.mail.id };
      const control = useMailReply(ref, props.mail, {
        refresh: () => undefined,
        onSent: () => undefined,
      });
      const canComment = control.canReply && !control.sending;
      const onChange = (update: (reply: MailReply) => MailReply) =>
        !control.sending && changeMailDraft(ref, update);
      return (
        <MailCommentEditorsProvider mailId={props.mail.id} sending={control.sending}>
          <MailPinsProvider
            mailRef={ref}
            machine="desk"
            messages={control.messages}
            comments={control.reply.comments}
            canComment={canComment}
            sending={control.sending}
            onChange={onChange}
            onFlushDraft={() => void saveMailDraft(ref)}
            onRegisterEditor={(flush) => registerMailDraftEditor(ref, flush)}
          >
            <MailCardsProvider
              mail={props.mail}
              mailRef={ref}
              machine="desk"
              messages={control.messages}
              comments={control.reply.comments}
              canComment={canComment}
              sending={control.sending}
              onChange={onChange}
              onFlushDraft={() => void saveMailDraft(ref)}
              onRegisterEditor={(flush) => registerMailDraftEditor(ref, flush)}
            >
              <MailText message={props.mail.messages[0] as AgentMailMessage} />
              <MailComposer control={control} bottomInset={0} />
            </MailCardsProvider>
          </MailPinsProvider>
        </MailCommentEditorsProvider>
      );
    }

    const sendMail = makeActionMail(mailSendId, false);
    holdReal(
      mailboxEnvironment.mail({ environmentId: realEnv, input: { mailId: mailSendId } }),
      AsyncResult.success(sendMail),
    );
    const dom = await renderNode(<RealReplyHarness mail={sendMail} />, appAtomRegistry);
    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    await act(async () => {
      buttonByText(dom, "Migration dry-run")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Settled through real Send",
      );
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.mailId).toBe(mailSendId);
    expect(posted[0]?.reply.comments.map((c) => c.text)).toEqual(["Settled through real Send"]);
    expect(dom.querySelector('[aria-label="Comment on this row…"]')).toBeNull();

    const chipMail = makeActionMail(mailChipId, true);
    holdReal(
      mailboxEnvironment.mail({ environmentId: realEnv, input: { mailId: mailChipId } }),
      AsyncResult.success(chipMail),
    );
    await renderNode(<RealReplyHarness mail={chipMail} />, appAtomRegistry);
    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    await act(async () => {
      buttonByText(dom, "Migration dry-run")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "x".repeat(MAIL_COMMENT_MAX_CHARS + 5),
      );
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Approve"]')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(posted).toHaveLength(1);
    expect(
      dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')?.value.length,
    ).toBe(MAIL_COMMENT_MAX_CHARS + 5);

    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Settled through real Approve chip",
      );
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Approve"]')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(posted).toHaveLength(2);
    expect(posted[1]?.mailId).toBe(mailChipId);
    expect(posted[1]?.reply.action).toEqual({ id: "approve", label: "Approve" });
    expect(posted[1]?.reply.comments.map((c) => c.text)).toEqual([
      "Settled through real Approve chip",
    ]);
    expect(dom.querySelector('[aria-label="Comment on this row…"]')).toBeNull();
  });

  it("row 11: switching mailId flushes the previous mail's comment to the previous mail and resets saved state", async () => {
    const savedByMail: Array<{
      readonly mailId: MailId;
      readonly id: string;
      readonly text: string;
    }> = [];
    const removedByMail: Array<{ readonly mailId: MailId; readonly id: string }> = [];

    let latestSwitchEditor: AutosavedCommentEditor | null = null;
    function SwitchProbe(props: {
      readonly mailId: MailId;
      readonly draft: PlainTextDraft | null;
      readonly onClose: () => void;
      readonly onEditor: (editor: AutosavedCommentEditor) => void;
    }) {
      const { onEditor } = props;
      const editor = useAutosavedCommentEditor({
        mailId: props.mailId,
        draft: props.draft,
        sending: false,
        storedText: (id) =>
          savedByMail.findLast((entry) => entry.mailId === props.mailId && entry.id === id)?.text,
        save: (active, text) => {
          savedByMail.push({ mailId: props.mailId, id: active.id, text });
          return true;
        },
        remove: (active) => {
          removedByMail.push({ mailId: props.mailId, id: active.id });
          return true;
        },
        onClose: props.onClose,
      });
      useEffect(() => {
        onEditor(editor);
      });
      return null;
    }

    const captureEditor = (editor: AutosavedCommentEditor) => {
      latestSwitchEditor = editor;
    };
    const draftA: PlainTextDraft = {
      id: "same-id",
      text: "Unsaved on Mail A",
      openedWith: "",
      isNew: true,
    };
    await renderNode(
      <SwitchProbe
        mailId={MAIL_A}
        draft={draftA}
        onClose={() => undefined}
        onEditor={captureEditor}
      />,
    );

    const draftB: PlainTextDraft = {
      id: "same-id",
      text: "Untouched on Mail B",
      openedWith: "",
      isNew: true,
    };
    await renderNode(
      <SwitchProbe
        mailId={MAIL_B}
        draft={draftB}
        onClose={() => undefined}
        onEditor={captureEditor}
      />,
    );

    expect(savedByMail).toEqual([{ mailId: MAIL_A, id: "same-id", text: "Unsaved on Mail A" }]);

    await act(async () => {
      latestSwitchEditor!.cancel();
    });
    expect(removedByMail).toEqual([]);
  });

  it("row 12: when connection is down (canComment false, sending false), autosave, Save, X, and Cancel still write to the local draft", async () => {
    for (const target of TARGETS) {
      const id = `r12-${target}`;
      const h = await mountEditorHarness({
        initialComments: [makeCommentForTarget(target, id, "Original")],
      });
      await h.openEditor(target, "existing", id);
      await h.rerender({ canComment: false, sending: false });

      await h.typeInEditor(target, "Edited while offline");
      await h.triggerBackground();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Edited while offline",
      );

      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
      });
      expect(h.readInput(target)).toBeNull();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Original",
      );

      await h.rerender({ canComment: true, sending: false });
      await h.openEditor(target, "existing", id);
      await h.rerender({ canComment: false, sending: false });
      await h.typeInEditor(target, "Saved while offline");
      await act(async () => {
        h.dom.querySelector<HTMLElement>('[aria-label="Save comment"]')!.click();
      });
      expect(h.readInput(target)).toBeNull();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Saved while offline",
      );

      await h.rerender({ canComment: true, sending: false });
      await h.openEditor(target, "existing", id);
      await h.rerender({ canComment: false, sending: false });
      await h.typeInEditor(target, "Saved via X while offline");
      await h.clickClose(target);
      expect(h.readInput(target)).toBeNull();
      expect(h.store.readMailDraft(h.mailRef).comments.find((c) => c.id === id)?.text).toBe(
        "Saved via X while offline",
      );
      h.dispose();
    }
  });

  it("refuses Cancel after an autosave while sending or write fails, and honors canSaveDraft and reactive flags", async () => {
    const stored = new Map<string, string>();
    const problems: Array<CommentEditorProblem> = [];
    const flushes = vi.fn();
    let allowLocalWrite = true;
    let latest: AutosavedCommentEditor | null = null;
    let draft: PlainTextDraft | null = {
      id: "s-1",
      text: "Blocked by predicate",
      openedWith: "",
      isNew: true,
    };

    function Probe(props: {
      readonly current: PlainTextDraft | null;
      readonly sending: boolean;
      readonly predicatePasses: boolean;
      readonly onEditor: (editor: AutosavedCommentEditor) => void;
    }) {
      const { onEditor } = props;
      const editor = useAutosavedCommentEditor({
        mailId: MAIL_A,
        draft: props.current,
        sending: props.sending,
        storedText: (id) => stored.get(id),
        canSaveDraft: () => props.predicatePasses,
        save: (active, text) => {
          if (!allowLocalWrite) return false;
          stored.set(active.id, text);
          return true;
        },
        remove: (active) => {
          if (!allowLocalWrite) return false;
          stored.delete(active.id);
          return true;
        },
        onClose: () => {
          draft = null;
        },
        onProblem: (problem) => problems.push(problem),
        flushDraft: flushes,
      });
      useEffect(() => {
        onEditor(editor);
      });
      return null;
    }

    const setLatest = (editor: AutosavedCommentEditor) => {
      latest = editor;
    };

    await renderNode(
      <Probe current={draft} sending={false} predicatePasses={false} onEditor={setLatest} />,
    );
    expect(latest!.canSave).toBe(false);
    expect(latest!.cannotDismiss).toBe(true);
    expect(latest!.hasUnsavedChanges).toBe(true);
    expect(latest!.wasAutosaved).toBe(false);
    await act(async () => {
      expect(latest!.autosave()).toBe(false);
      expect(latest!.saveAndClose()).toBe(false);
    });
    expect(problems).toEqual(["refused"]);

    await renderNode(
      <Probe current={draft} sending={false} predicatePasses onEditor={setLatest} />,
    );
    expect(latest!.canSave).toBe(true);
    expect(latest!.cannotDismiss).toBe(false);
    await act(async () => {
      expect(latest!.autosave()).toBe(true);
    });
    expect(latest!.wasAutosaved).toBe(true);
    expect(stored.get("s-1")).toBe("Blocked by predicate");

    await renderNode(<Probe current={draft} sending predicatePasses onEditor={setLatest} />);
    await act(async () => {
      expect(latest!.cancel()).toBe(false);
    });
    expect(draft).not.toBeNull();
    expect(stored.get("s-1")).toBe("Blocked by predicate");

    allowLocalWrite = false;
    await renderNode(
      <Probe current={draft} sending={false} predicatePasses onEditor={setLatest} />,
    );
    await act(async () => {
      expect(latest!.cancel()).toBe(false);
    });
    expect(draft).not.toBeNull();
    expect(stored.get("s-1")).toBe("Blocked by predicate");

    allowLocalWrite = true;
    await act(async () => {
      expect(latest!.cancel()).toBe(true);
    });
    expect(draft).toBeNull();
    expect(stored.has("s-1")).toBe(false);
    expect(flushes).toHaveBeenCalledTimes(1);
  });
});
