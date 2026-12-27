import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type MailboxSnapshot,
  type MailContent,
  type MailEnvelope,
  type MailDetail,
  type MailFile,
  MailId,
  MailKey,
  MailMessageId,
  type MailQuestion,
  type MailReply,
  type MailReplyKind,
  type MailStatus,
  ThreadId,
} from "@t3tools/contracts";
import {
  buildMailReplyStatement,
  replyForPolicyAgent,
  replyForSender,
} from "@t3tools/shared/mailReplySignedText";
import { buildSignedBytes } from "@t3tools/shared/signedText";
import { signBytesWithOpenPgp } from "@t3tools/shared/signatureVerify.testkit";
import * as DateTime from "effect/DateTime";
import type { key as signingKey } from "../identity/signing.testkit.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as StillCopies from "../htmlRender/StillCopies.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MailApns from "./MailApns.ts";
import * as MailArrivals from "./MailArrivals.ts";
import type { MailCarrier } from "./mailCarrier.ts";
import * as MailCarriers from "./MailCarriers.ts";
import * as Mailbox from "./Mailbox.ts";
import * as MailDevices from "./MailDevices.ts";
import * as MailFiles from "./MailFiles.ts";
import * as MailPush from "./MailPush.ts";
import * as MailReplyClassifier from "./MailReplyClassifier.ts";
import * as MailScreener from "./MailScreener.ts";
import * as MailScreening from "./MailScreening.ts";
import * as MailStore from "./MailStore.ts";
import * as MailWriter from "./MailWriter.ts";
import * as OutboxStore from "./OutboxStore.ts";

interface Helpers {
  readonly apns?: typeof MailApns.layer;
  readonly classify?: MailReplyClassifier.Classify;
  readonly wake?: MailScreener.MailScreener["Service"]["wake"];
  readonly write?: MailWriter.MailWriter["Service"]["write"];
  readonly userWords?: MailCarrier["userWords"];
  readonly notify?: MailPush.MailPush["Service"]["notify"];
  readonly draw?: StillCopies.StillCopies["Service"]["draw"];
}

const layerMailbox = ({
  apns = MailApns.layer,
  classify = () => Effect.succeed(null),
  wake = () => Effect.succeed(false),
  write = () => Effect.succeed(null),
  userWords = () => Effect.succeed({ found: "no_message" }),
  notify = () => Effect.succeed({ reached: 0 }),
  draw = () => Effect.void,
}: Helpers) =>
  Layer.mergeAll(
    Mailbox.layerWithApns,
    MailArrivals.layer,
    MailScreening.layer,
    MailDevices.layer,
  ).pipe(
    Layer.provide(apns),
    Layer.provideMerge(Layer.mergeAll(MailStore.layer, MailFiles.layer, OutboxStore.layer)),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(MailReplyClassifier.MailReplyClassifier, classify),
        Layer.succeed(MailWriter.MailWriter, MailWriter.MailWriter.of({ write })),
        Layer.succeed(MailScreener.MailScreener, MailScreener.MailScreener.of({ wake })),
        Layer.succeed(MailCarriers.MailCarriers, {
          here: EnvironmentId.make("environment-desk"),
          to: () => ({ userWords }) as MailCarrier,
          nameOf: Effect.succeed,
        }),
        Layer.succeed(MailPush.MailPush, {
          notify,
          key: Effect.succeed({ publicKey: "test-key" }),
          subscribe: () => Effect.void,
          unsubscribe: () => Effect.void,
        }),
        Layer.succeed(StillCopies.StillCopies, {
          draw,
          layouts: () => Effect.succeed("never"),
          copies: () => Effect.succeedNone,
        }),
      ),
    ),
  );

export const layerNoScreener = Layer.succeed(MailScreener.MailScreener, {
  wake: () => Effect.succeed(false),
});

export const layerMachine = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ServerSettings.layerTest(),
  ServerSecretStore.layer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mailbox-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

export const startMailboxWith = Effect.fnUntraced(function* (helpers: Helpers) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  const services = yield* Layer.buildWithScope(Layer.fresh(layerMailbox(helpers)), scope);
  return {
    mailbox: Context.get(services, Mailbox.Mailbox),
    devices: Context.get(services, MailDevices.MailDevices),
    arrivals: Context.get(services, MailArrivals.MailArrivals),
    screening: Context.get(services, MailScreening.MailScreening),
    stop: Scope.close(scope, Exit.void),
  };
});

export const startMailbox = startMailboxWith({});

export const at = (time: string) => `2026-12-26T${time}.000Z`;
export const setTime = (time: string) => TestClock.setTime(Date.parse(at(time)));

const decodeKey = Schema.decodeSync(MailKey);
export const keyOf = (letter: string) => decodeKey(letter.repeat(43));

const uuidOf = (name: string) => {
  const hex = Hash.string(name).toString(16).replace("-", "").padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
};
export const mailIdOf = (name: string) => MailId.make(uuidOf(`mail ${name}`));
export const messageIdOf = (name: string) => MailMessageId.make(uuidOf(`message ${name}`));

export const mailId = mailIdOf("first");
export const key = keyOf("k");

export const colour: MailQuestion = {
  id: "colour",
  header: "Colour",
  question: "Which colour?",
  options: [{ label: "Red" }, { label: "Blue" }],
};

export const envelopeOf = (
  id: MailId = mailId,
  draft: Partial<MailContent> = {},
  files: ReadonlyArray<MailFile> = [],
): MailEnvelope => ({
  v: 1,
  id,
  sentAt: at("09:00:00"),
  draft: {
    title: "Pick a colour",
    body: "It is for the door.",
    kind: "today",
    questions: [],
    ...draft,
  },
  files,
  from: {
    environmentId: EnvironmentId.make("environment-sender"),
    machine: "says it is the laptop",
    origin: "internal",
    thread: { threadId: ThreadId.make("thread-1") },
  },
});

export const overLink = { via: "link", linkName: "Studio" } as const;

export const words = (text: string, more: Partial<MailReply> = {}): MailReply => ({
  text,
  answers: {},
  comments: [],
  files: [],
  ...more,
});

export const says = (id: string, reply: MailReply, lastSeen = 1, to: MailId = mailId) => ({
  surface: "web" as const,
  mails: [{ mailId: to, messageId: messageIdOf(id), lastSeen, reply }] as const,
});

export const signedReply = Effect.fn("test.signedReply")(function* (
  signer: Effect.Success<ReturnType<typeof signingKey>>,
  mail: MailDetail,
  reply: MailReply,
  name = "signed",
  kind?: MailReplyKind,
) {
  const row = {
    ...says(name, reply, 1, mail.id).mails[0],
    ...(kind === undefined ? {} : { kind }),
  };
  const base = {
    ...row,
    title: mail.originalTitle,
    signers: [`github:${signer.person}`],
    date: DateTime.formatIso(yield* DateTime.now),
  };
  const sign = ({ statement, text }: ReturnType<typeof buildMailReplyStatement>) =>
    Effect.promise(async () => ({
      statement,
      armored: (
        await signBytesWithOpenPgp(
          buildSignedBytes(statement, text),
          signer.privateKey,
          statement.date,
        )
      ).trim(),
    }));
  const from = mail.origin.claimed;
  const sender = replyForSender(reply, mail.policyTarget?.questionId ?? null);
  const policy = mail.policyTarget && replyForPolicyAgent(reply, mail.policyTarget.questionId);
  const signature =
    sender &&
    from.thread &&
    (yield* sign(
      buildMailReplyStatement({
        ...base,
        scope: "sender",
        reply: sender,
        messages: mail.messages,
        to: { environmentId: from.environmentId, threadId: from.thread.threadId },
      }),
    ));
  const policySignature =
    policy &&
    mail.policyTarget &&
    (yield* sign(
      buildMailReplyStatement({
        ...base,
        scope: "policy_agent",
        reply: policy,
        question: mail.questions.find((q) => q.id === mail.policyTarget?.questionId)!,
        to: {
          environmentId: EnvironmentId.make("environment-laptop"),
          threadId: mail.policyTarget.threadId,
        },
      }),
    ));
  return {
    ...row,
    ...(signature ? { signature } : {}),
    ...(policySignature ? { policySignature } : {}),
  };
});

export const snapshotWhere = (
  { changes }: Pick<Mailbox.Mailbox["Service"], "changes">,
  isIt: (snapshot: MailboxSnapshot) => boolean,
) => changes.pipe(Stream.filter(isIt), Stream.runHead, Effect.map(Option.getOrThrow));

export const untilMailIs = (
  mailbox: Pick<Mailbox.Mailbox["Service"], "changes">,
  state: MailStatus["state"],
  id: MailId = mailId,
) =>
  snapshotWhere(mailbox, ({ mails }) =>
    mails.some((mail) => mail.id === id && mail.status.state === state),
  );
