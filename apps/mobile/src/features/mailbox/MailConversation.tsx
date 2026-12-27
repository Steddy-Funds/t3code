import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { filesWithoutMarkedCopies, withoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import {
  askedMailQuestion,
  isPolicyAgentQuestion,
  isPolicyOnlyReply,
} from "@t3tools/client-runtime/state/mailQuestions";
import type {
  AgentMailMessage,
  MailMessages,
  UserMailMessage,
} from "@t3tools/client-runtime/state/mailReply";
import type {
  EnvironmentId,
  MailDelivery,
  MailDetail,
  MailFile,
  MailMessageId,
  MailWait,
  OpenMailQuestion,
} from "@t3tools/contracts";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import { useNavigation } from "@react-navigation/native";
import { Image } from "expo-image";
import { signedOnlyRejectionMessage } from "@t3tools/client-runtime/signed-message-ui";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { useImageAssetUrlState } from "../../state/assets";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useOpenThreadLink } from "../threads/useOpenThreadLink";
import { isAgentClosed } from "./mailChat";
import type { MailRef } from "./mailDraft";
import { AnswerWords, MailQuestions } from "./MailQuestions";
import { MailText } from "./MailText";
import { useUndoMail } from "./MailUndoNotice";
import { SentMailComments } from "./SentMailComments";
import type { MailReplyControl } from "./useMailReply";

const ON_ITS_WAY_MS = 60_000;

function useIsPastAge(at: string, waitMs: number): boolean {
  const subscribe = (onChange: () => void) => {
    const remaining = Date.parse(at) + waitMs - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return () => undefined;
    const timer = setTimeout(onChange, remaining);
    return () => clearTimeout(timer);
  };
  const getSnapshot = () => Date.now() - Date.parse(at) >= waitMs;
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

export function mailConversationTail(mail: MailDetail, messages: MailMessages) {
  const [, ...later] = messages;
  const agentClosedAt =
    mail.status.state === "closed" && isAgentClosed(mail.status) ? mail.status.closedAt : undefined;
  const count = later.length + (agentClosedAt === undefined ? 0 : 1);
  const id = agentClosedAt !== undefined ? `closed:${agentClosedAt}` : (later.at(-1)?.id ?? null);
  return { later, agentClosedAt, count, id };
}

export function MailConversation(props: {
  readonly control: MailReplyControl;
  readonly machine: string;
}) {
  const gt = useGT();
  const { control, machine } = props;
  const { later, agentClosedAt } = mailConversationTail(control.mail, control.messages);
  if (later.length === 0 && agentClosedAt === undefined) return null;
  const newestOfUser = later.findLast(({ by }) => by === "user");
  const waitingSince =
    control.mail.status.state === "open" ? control.mail.status.waitingOnAgent : undefined;
  const waiting =
    waitingSince === undefined
      ? undefined
      : later.findLast(
          (message) =>
            message.by === "user" &&
            message.at === waitingSince &&
            !isPolicyOnlyReply(control.messages, message.reply),
        );

  return (
    <View accessibilityLabel={gt`Conversation`} className="mt-6 gap-5">
      {later.map((message) => (
        <View key={message.id}>
          {message.by === "agent" ? (
            <AgentMessage control={control} message={message} />
          ) : (
            <MailUserMessage
              mailRef={control.mailRef}
              messages={control.messages}
              agent={control.agent}
              canReply={control.canReply}
              message={message}
              machine={machine}
              canUndo={message === newestOfUser}
              waitingOnAgent={message === waiting}
            />
          )}
        </View>
      ))}
      {agentClosedAt === undefined ? null : (
        <View accessibilityLiveRegion="polite" className="flex-row items-center gap-1.5">
          <View accessible={false} importantForAccessibility="no-hide-descendants">
            <SymbolView name="checkmark" size={13} tintColorClassName="accent-icon-muted" />
          </View>
          <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
            {gt`Closed by ${{ agent: control.agent }}`}
            {" · "}
            <RelativeTime timestamp={agentClosedAt} />
          </Text>
        </View>
      )}
    </View>
  );
}

function AgentMessage(props: {
  readonly control: MailReplyControl;
  readonly message: AgentMailMessage;
}) {
  const { control, message } = props;
  return (
    <View className="gap-2">
      <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
        {control.agent}
        {" · "}
        <RelativeTime timestamp={message.at} />
      </Text>
      <MailText message={message} />
      <MailQuestions control={control} message={message} />
    </View>
  );
}

export function MailUserMessage(props: {
  readonly mailRef: MailRef;
  readonly messages: MailMessages;
  readonly agent: string;
  readonly canReply: boolean;
  readonly message: UserMailMessage;
  readonly machine: string;
  readonly canUndo: boolean;
  readonly waitingOnAgent?: boolean;
}) {
  const gt = useGT();
  const { undoing, undo } = useUndoMail();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const {
    mailRef,
    messages,
    agent,
    canReply,
    message,
    machine,
    canUndo,
    waitingOnAgent = false,
  } = props;
  const { action, answers, comments, text } = message.reply;
  const files = filesWithoutMarkedCopies(message.reply);
  const answered = Object.entries(answers).map(([id, answer]) => ({
    id,
    answer,
    question: askedMailQuestion(messages, id),
  }));
  const progress = waitingOnAgent ? (
    <Text textRole="caption" className="px-1 text-right text-foreground-muted">
      {gt`The agent is on it`}
      {" · "}
      <RelativeTime timestamp={message.at} />
    </Text>
  ) : null;
  const policyAgentLabel = gt`Policy agent`;
  const questionLabel = (question: OpenMailQuestion | undefined) => {
    const header = question?.header;
    if (!isPolicyAgentQuestion(question)) return header ?? gt`Question`;
    const normalized = header?.trim().toLowerCase();
    if (
      normalized === undefined ||
      normalized === "" ||
      normalized === "policy agent" ||
      normalized === policyAgentLabel.trim().toLowerCase()
    ) {
      return policyAgentLabel;
    }
    return `${policyAgentLabel} · ${header}`;
  };
  const textDir = markdownProseDirection(text);

  return (
    <View className="max-w-[90%] items-end gap-1.5 self-end">
      <View className="max-w-full gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5">
        {action === undefined ? null : (
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            {action.label}
          </Text>
        )}
        {answered.length > 0 ? (
          <View className="gap-1.5">
            {answered.map(({ id, question, answer }) => {
              const isPolicy = isPolicyAgentQuestion(question);
              return (
                <View key={id} className="gap-0.5">
                  {isPolicy ? (
                    <View className="flex-row items-center gap-1">
                      <View accessible={false} importantForAccessibility="no-hide-descendants">
                        <SymbolView
                          name="shield"
                          size={12}
                          tintColorClassName="accent-icon-muted"
                        />
                      </View>
                      <Text textRole="caption" className="text-foreground-muted">
                        {questionLabel(question)}
                      </Text>
                    </View>
                  ) : (
                    <Text textRole="caption" className="text-foreground-muted">
                      {questionLabel(question)}
                    </Text>
                  )}
                  <AnswerWords question={question} answer={answer} className="font-t3-medium" />
                </View>
              );
            })}
          </View>
        ) : null}
        <SentMailComments comments={comments} />
        {text.trim() === "" ? null : (
          <Text
            selectable
            textRole="body"
            className="text-foreground"
            style={textDir ? { writingDirection: textDir } : undefined}
          >
            {text}
          </Text>
        )}
        {files.length > 0 ? (
          <View className="flex-row flex-wrap gap-1.5">
            {files.map((file) => (
              <SentFile key={file.name} mailRef={mailRef} file={file} onPreview={setPreview} />
            ))}
          </View>
        ) : null}
      </View>

      {message.undoUntil !== undefined && canUndo && canReply ? (
        <View className="flex-row items-center gap-1">
          {progress}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Undo`}
            accessibilityState={{ disabled: undoing }}
            disabled={undoing}
            onPress={() =>
              void undo({
                ...mailRef,
                kind: "reply",
                messageId: message.id,
                reply: withoutMarkedCopies(
                  messages.filter(({ id }) => id !== message.id),
                  message.reply,
                ),
              })
            }
            hitSlop={8}
            className="px-2 py-1 active:opacity-70"
          >
            <Text textRole="caption" className="font-t3-semibold text-primary-text">
              {gt`Undo`}
            </Text>
          </Pressable>
        </View>
      ) : (
        <WhereItWent
          environmentId={mailRef.environmentId}
          message={message}
          messages={messages}
          machine={machine}
          agent={agent}
          progress={progress}
        />
      )}
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}

function SentFile(props: {
  readonly mailRef: MailRef;
  readonly file: MailFile;
  readonly onPreview: (source: FilePreviewSource) => void;
}) {
  const { mailRef, file, onPreview } = props;
  const isImage = mailFileShows(file) === "image";
  const resource = { _tag: "mail-file", mailId: mailRef.mailId, sha256: file.sha256 } as const;
  const asset = useImageAssetUrlState(mailRef.environmentId, isImage ? resource : null);

  const open = () => {
    onPreview({
      kind: isImage ? "image" : file.mimeType === "application/pdf" ? "pdf" : "document",
      name: file.name,
      mimeType: file.mimeType,
      environmentId: mailRef.environmentId,
      resource: isImage ? resource : { ...resource, disposition: "attachment" },
    });
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={file.name}
      onPress={open}
      className="max-w-full overflow-hidden rounded-lg border border-border bg-subtle active:opacity-75"
    >
      {isImage && asset._tag === "Success" ? (
        <Image
          source={{
            uri: asset.url,
            cacheKey: assetImageCacheKey(mailRef.environmentId, resource),
          }}
          contentFit="cover"
          cachePolicy="memory-disk"
          accessible={false}
          style={{ width: 96, height: 64 }}
        />
      ) : (
        <View className="flex-row items-center gap-1.5 px-2.5 py-1.5">
          <SymbolView name="doc" size={13} tintColorClassName="accent-icon-muted" />
          <Text
            textRole="caption"
            numberOfLines={1}
            className="max-w-[160px] text-foreground-muted"
          >
            {file.name}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

const policyDeliveryOf = (message: UserMailMessage): MailDelivery =>
  message.policyAnswer === undefined
    ? message.delivery
    : message.policyAnswer.reached === "not_yet" &&
        message.policyAnswer.waits === undefined &&
        message.delivery.reached === "not_yet" &&
        message.delivery.waits !== undefined
      ? message.delivery
      : message.policyAnswer;

export function mailDeliveryWaits(messages: MailMessages): ReadonlyArray<{
  readonly id: MailMessageId;
  readonly wait: MailWait;
  readonly forPolicyAgent: boolean;
}> {
  const waits: Array<{
    readonly id: MailMessageId;
    readonly wait: MailWait;
    readonly forPolicyAgent: boolean;
  }> = [];
  for (const message of messages) {
    if (message.by !== "user") continue;
    if (isPolicyOnlyReply(messages, message.reply)) {
      const policyDelivery = policyDeliveryOf(message);
      if (policyDelivery.reached === "not_yet" && policyDelivery.waits !== undefined) {
        waits.push({ id: message.id, wait: policyDelivery.waits, forPolicyAgent: true });
      }
      continue;
    }
    if (message.delivery.reached === "not_yet" && message.delivery.waits !== undefined) {
      waits.push({ id: message.id, wait: message.delivery.waits, forPolicyAgent: false });
    }
    if (message.policyAnswer?.reached === "not_yet" && message.policyAnswer.waits !== undefined) {
      waits.push({ id: message.id, wait: message.policyAnswer.waits, forPolicyAgent: true });
    }
  }
  return waits;
}

function WhereItWent(props: {
  readonly environmentId: EnvironmentId;
  readonly message: UserMailMessage;
  readonly messages: MailMessages;
  readonly machine: string;
  readonly agent: string;
  readonly progress: ReactNode;
}) {
  const { environmentId, message, messages, machine, agent, progress } = props;
  if (isPolicyOnlyReply(messages, message.reply)) {
    return (
      <PolicyDeliveryLine
        environmentId={environmentId}
        at={message.at}
        delivery={policyDeliveryOf(message)}
      />
    );
  }
  return (
    <>
      <AgentDeliveryLine
        environmentId={environmentId}
        at={message.at}
        delivery={message.delivery}
        machine={machine}
        agent={agent}
        progress={progress}
      />
      {message.policyAnswer === undefined ? null : (
        <PolicyDeliveryLine
          environmentId={environmentId}
          at={message.at}
          delivery={message.policyAnswer}
          quietWhileWaiting
        />
      )}
    </>
  );
}

export function DeliveryWaitLine(props: {
  readonly environmentId: EnvironmentId;
  readonly wait: MailWait;
  readonly forPolicyAgent?: boolean;
  readonly align?: "start" | "end";
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const openThreadLink = useOpenThreadLink(props.environmentId);
  const { wait, forPolicyAgent = false, align = "end" } = props;
  const { presentation } = useEnvironmentPresentation(wait.thread.environmentId);
  const targetMachine =
    presentation?.entry.target.label.trim() ||
    presentation?.serverConfig?.environment.label.trim() ||
    null;
  const ref = scopeThreadRef(wait.thread.environmentId, wait.thread.threadId);
  const shell = useThreadShell(ref);
  const isInThisApp = presentation !== null;
  const threadTitle = shell?.title ?? gt`Thread`;
  const message =
    wait.reason === "signed_only"
      ? forPolicyAgent
        ? targetMachine !== null
          ? gt`Your answer to the policy agent waits: ${{ machine: targetMachine }} takes only signed messages`
          : gt`Your answer to the policy agent waits: another machine takes only signed messages`
        : targetMachine !== null
          ? gt`Waiting: ${{ machine: targetMachine }} takes only signed messages`
          : gt`Waiting: another machine takes only signed messages`
      : forPolicyAgent
        ? targetMachine !== null
          ? gt`Your answer to the policy agent waits: the link to ${{ machine: targetMachine }} refused it`
          : gt`Your answer to the policy agent waits: another machine's link refused it`
        : targetMachine !== null
          ? gt`Waiting: the link to ${{ machine: targetMachine }} refused this answer`
          : gt`Waiting: another machine's link refused this answer`;

  return (
    <View
      className={
        align === "start"
          ? "max-w-full flex-row flex-wrap items-center justify-start gap-x-1.5 gap-y-0.5"
          : "max-w-full flex-row flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 px-1"
      }
    >
      <Text
        textRole="caption"
        className={
          align === "start" ? "text-left text-foreground-muted" : "text-right text-foreground-muted"
        }
      >
        {wait.signedOnly && wait.signedOnly.reason !== "unsigned"
          ? `${message} · ${m(signedOnlyRejectionMessage(wait.signedOnly, { isMobile: true }))}`
          : message}
      </Text>
      {isInThisApp ? (
        <>
          <Text textRole="caption" className="text-foreground-muted">
            ·
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={threadTitle}
            onPress={() => openThreadLink(ref, threadTitle)}
            hitSlop={6}
            className="flex-row items-center gap-0.5 active:opacity-70"
          >
            <Text textRole="caption" className="text-foreground-muted underline">
              {threadTitle}
            </Text>
            <SymbolView name="arrow.up.right" size={11} tintColorClassName="accent-icon-muted" />
          </Pressable>
        </>
      ) : null}
      {wait.reason === "link_access" ? (
        <>
          <Text textRole="caption" className="text-foreground-muted">
            ·
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open environments`}
            onPress={() => navigation.navigate("SettingsEnvironments")}
            hitSlop={6}
            className="active:opacity-70"
          >
            <Text textRole="caption" className="text-foreground-muted underline">
              {gt`Environments`}
            </Text>
          </Pressable>
        </>
      ) : null}
    </View>
  );
}

function AgentDeliveryLine(props: {
  readonly environmentId: EnvironmentId;
  readonly at: string;
  readonly delivery: MailDelivery;
  readonly machine: string;
  readonly agent: string;
  readonly progress: ReactNode;
}) {
  const gt = useGT();
  const openThreadLink = useOpenThreadLink(props.environmentId);
  const { at, delivery, machine, agent, progress } = props;
  const pastInitialWait = useIsPastAge(at, ON_ITS_WAY_MS);

  switch (delivery.reached) {
    case "thread":
      return progress;
    case "not_yet":
      if (delivery.waits !== undefined) {
        return <DeliveryWaitLine environmentId={props.environmentId} wait={delivery.waits} />;
      }
      if (!pastInitialWait) return progress;
      return (
        <Text textRole="caption" className="px-1 text-right text-foreground-muted">
          {gt`Goes to ${{ machine }} when it's back`}
        </Text>
      );
    case "moved_thread": {
      const ref = scopeThreadRef(delivery.thread.environmentId, delivery.thread.threadId);
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Went to the thread's new place`}
          onPress={() => openThreadLink(ref, null)}
          hitSlop={6}
          className="flex-row items-center gap-1 px-1 py-0.5 active:opacity-70"
        >
          <Text textRole="caption" className="text-foreground-muted">
            {gt`Went to the thread's new place`}
          </Text>
          <SymbolView name="arrow.up.right" size={11} tintColorClassName="accent-icon-muted" />
        </Pressable>
      );
    }
    case "nobody":
      return (
        <Text textRole="caption" className="px-1 text-right text-foreground-muted">
          {delivery.reason === "thread_deleted"
            ? gt`This reached nobody: its thread was deleted`
            : gt`Waits here until ${{ agent }} looks`}
        </Text>
      );
  }
}

function PolicyDeliveryLine(props: {
  readonly environmentId: EnvironmentId;
  readonly at: string;
  readonly delivery: MailDelivery;
  readonly quietWhileWaiting?: boolean;
}) {
  const gt = useGT();
  const openThreadLink = useOpenThreadLink(props.environmentId);
  const { at, delivery, quietWhileWaiting = false } = props;
  const pastInitialWait = useIsPastAge(at, ON_ITS_WAY_MS);

  switch (delivery.reached) {
    case "thread":
      return null;
    case "not_yet":
      if (delivery.waits !== undefined) {
        return (
          <DeliveryWaitLine
            environmentId={props.environmentId}
            wait={delivery.waits}
            forPolicyAgent
          />
        );
      }
      if (quietWhileWaiting || !pastInitialWait) return null;
      return (
        <Text textRole="caption" className="px-1 text-right text-foreground-muted">
          {gt`Waiting for the policy thread`}
        </Text>
      );
    case "moved_thread": {
      const ref = scopeThreadRef(delivery.thread.environmentId, delivery.thread.threadId);
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Your answer to the policy agent went to its thread's new place`}
          onPress={() => openThreadLink(ref, null)}
          hitSlop={6}
          className="flex-row items-center gap-1 px-1 py-0.5 active:opacity-70"
        >
          <Text textRole="caption" className="text-foreground-muted">
            {gt`Your answer to the policy agent went to its thread's new place`}
          </Text>
          <SymbolView name="arrow.up.right" size={11} tintColorClassName="accent-icon-muted" />
        </Pressable>
      );
    }
    case "nobody":
      return (
        <Text textRole="caption" className="px-1 text-right text-foreground-muted">
          {gt`Your answer to the policy agent reached nobody: its thread was deleted`}
        </Text>
      );
  }
}
