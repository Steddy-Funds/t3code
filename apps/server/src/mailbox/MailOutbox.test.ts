// oxlint-disable effecttsgo/global-fetch-in-effect -- A browser origin and a wrong key are sent to the real routes.
// oxlint-disable effecttsgo/node-builtin-import -- a named pipe can only be made with a command
import * as NodeChildProcess from "node:child_process";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  type MailFile,
  MailFileHash,
  MailFileName,
  PEER_LINK_MAIL_ANSWERS_ROUTE,
  PEER_LINK_MAIL_ESCALATE_ROUTE,
  PEER_LINK_MAIL_KEY_HEADER,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { linkTo } from "../peer/PeerLinks.testkit.ts";
import {
  agent,
  linkedMachines,
  otherAgent,
  senderMachine,
  serveMailbox,
} from "./LinkedMachines.testkit.ts";
import {
  at,
  colour,
  envelopeOf,
  key,
  mailId,
  messageIdOf,
  overLink,
  says,
  setTime,
  snapshotWhere,
  untilMailIs,
  words,
} from "./Mailbox.testkit.ts";
import { mailFileRouteOf } from "./mailLinkCarrier.ts";
import type { SentMailState } from "./MailOutbox.ts";

const picksAColour = {
  title: "Pick a colour",
  body: "It is for the door.",
  kind: "today",
  questions: [colour],
} as const;
const blue = words("", { answers: { colour: { picked: ["Blue"] } } });
const isState = (state: SentMailState["state"]) => (sent: { readonly status: SentMailState }) =>
  sent.status.state === state;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const fileOf = Effect.fn("fileOf")(function* (content: string) {
  const digest = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(content);
  const sha256 = MailFileHash.make(yield* digest.digestHex(Digest.sha256, bytes));
  const file: MailFile = {
    sha256,
    bytes: bytes.byteLength,
    name: MailFileName.make("notes.txt"),
    mimeType: "text/plain",
  };
  return { file, sha256 };
}, Effect.provide(NodeCrypto.layer));
const saidIn = (messages: ReadonlyArray<{ readonly by: string; readonly seq: number | null }>) =>
  messages.map(({ by, seq }) => `${seq} ${by}`);

const onTwoMachines = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.andThen(setTime("10:00:00"), body)).pipe(
    Effect.provide(NodeHttpServer.layerTest),
  );

describe("mail over a link", () => {
  it.effect(
    "is there once with its files, over a mailbox that was off, a lost reply and a restart",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const { desk, laptop } = yield* linkedMachines;
          const first = yield* laptop.start;
          laptop.wire.state = "down";
          const picture = yield* laptop.file("door.txt", "a red door");
          const { id, status } = yield* first.outbox.send({
            caller: agent,
            draft: { ...picksAColour, files: [{ path: picture, caption: "Now" }] },
          });
          assert.strictEqual(status.state, "queued");
          yield* laptop.fileSystem.remove(picture);
          const readMail = first.outbox.read({ caller: agent, mailId: id });
          const waiting = yield* first.until(
            readMail,
            ({ status }) => status.state === "queued" && status.stuck !== null,
          );
          assert.deepStrictEqual(waiting.status, { state: "queued", stuck: "unreachable" });
          const { stuck } = yield* snapshotWhere(first.mailbox, ({ stuck }) => stuck.length > 0);
          assert.deepStrictEqual(
            stuck.map(({ mailboxName, count, reason }) => [mailboxName, count, reason]),
            [["Desk", 1, "unreachable"]],
          );
          yield* first.stop;

          laptop.wire.state = "loses_the_reply";
          const second = yield* laptop.start;
          yield* untilMailIs(desk.mailbox, "open", id);
          yield* second.until(
            second.store.stuck.pipe(second.store.read("test")),
            (all) => all.length > 0,
          );
          laptop.wire.state = "up";
          yield* TestClock.adjust("1 second");
          yield* second.until(second.outbox.read({ caller: agent, mailId: id }), isState("open"));

          const { mails } = yield* snapshotWhere(desk.mailbox, ({ mails }) => mails.length > 0);
          assert.strictEqual(mails.length, 1);
          const { origin } = mails[0]!;
          assert.deepStrictEqual(origin.arrivedOver, { via: "link", linkName: "Laptop" });
          assert.strictEqual(origin.claimed.project?.title, "House");
          const arrived = yield* desk.mailbox.changes.pipe(
            Stream.mapEffect(() => desk.mailbox.get({ mailId: id })),
            Stream.filter(({ messages: [first] }) =>
              first.by === "agent" ? first.files.some(({ state }) => state === "here") : false,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          assert.deepStrictEqual(saidIn(arrived.messages), ["1 agent"]);
        }),
      ),
  );

  it.effect("carries every message both ways, once and in order", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, until } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        const readMail = outbox.read({ caller: agent, mailId: id });
        yield* untilMailIs(desk.mailbox, "open", id);
        yield* until(readMail, isState("open"));
        yield* desk.mailbox.reply(says("answer", blue, 1, id));
        yield* TestClock.adjust("10 seconds");
        yield* until(readMail, isState("answered"));

        laptop.wire.state = "loses_the_reply";
        const said = { body: "Blue is sold out. Red?" };
        yield* outbox.reply({ caller: agent, mailId: id, said, clientRequestId: "again" });
        yield* until(readMail, ({ status }) => status.state === "queued" && status.stuck !== null);
        laptop.wire.state = "up";
        yield* outbox.reply({ caller: agent, mailId: id, said, clientRequestId: "again" });
        yield* TestClock.adjust("2 seconds");
        const { messages } = yield* until(readMail, isState("open"));
        assert.deepStrictEqual(saidIn(messages), ["1 agent", "2 user", "3 agent"]);

        const detail = yield* desk.mailbox.get({ mailId: id });
        assert.strictEqual(detail.status.state, "open");
        assert.deepStrictEqual(saidIn(detail.messages), ["1 agent", "2 user", "3 agent"]);
      }),
    ),
  );

  it.effect("takes the answer from the mailbox it went to, though the setting names another", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, store, mailbox, until } = yield* laptop.start;
        const send = outbox.send({ caller: agent, draft: picksAColour });
        const { id } = yield* send;
        yield* until(outbox.read({ caller: agent, mailId: id }), isState("open"));
        const another = EnvironmentId.make("environment-laptop");
        yield* laptop.settings.updateSettings({ mailbox: { environmentId: another } });

        const forged = {
          by: "user" as const,
          id: messageIdOf("forged"),
          seq: 2,
          at: at("10:00:00"),
          lastSeen: 1,
          surface: "web" as const,
          reply: words("Paint it red."),
        };
        yield* store
          .takeNews(another, [{ mailId: id, messages: [forged], closing: null }], forged.at)
          .pipe(store.change("test"));
        yield* store.lost(another, [id], forged.at).pipe(store.change("test"));
        yield* desk.mailbox.reply(says("answer", blue, 1, id));
        yield* TestClock.adjust("10 seconds");
        const { messages } = yield* until(
          outbox.read({ caller: agent, mailId: id }),
          ({ status }) => status.state !== "open",
        );
        assert.deepStrictEqual(saidIn(messages), ["1 agent", "2 user"]);
        assert.deepStrictEqual(messages[1]?.by === "user" && messages[1].reply, blue);

        const { id: next } = yield* send;
        yield* untilMailIs(mailbox, "open", next);
      }),
    ),
  );

  it.effect("brings the user's file in ranges, and to the mail it was added to alone", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, until } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        yield* untilMailIs(desk.mailbox, "open", id);

        const { attachmentsDir } = Context.get(desk.machine, ServerConfig.ServerConfig);
        const attachmentId = createPendingAttachmentId("bin");
        const content = new Uint8Array(8 * 1024 ** 2 + 3).fill(7).fill(9, -3);
        yield* laptop.fileSystem.makeDirectory(attachmentsDir, { recursive: true });
        yield* laptop.fileSystem.writeFile(`${attachmentsDir}/${attachmentId}.bin`, content);
        const name = MailFileName.make("plan.bin");
        const file = yield* desk.mailbox.addFile({ mailId: id, attachmentId, name });
        const emptyId = createPendingAttachmentId("png");
        yield* laptop.fileSystem.writeFile(`${attachmentsDir}/${emptyId}.png`, new Uint8Array());
        const empty = yield* desk.mailbox.addFile({
          mailId: id,
          attachmentId: emptyId,
          name: MailFileName.make("empty.png"),
        });
        const files = [empty, file];
        yield* desk.mailbox.reply(says("answer", words("See this.", { files }), 1, id));
        yield* TestClock.adjust("10 seconds");
        yield* until(outbox.read({ caller: agent, mailId: id }), ({ messages }) =>
          messages.some((said) => said.by === "user" && said.delivery.reached === "thread"),
        );

        const [command] = laptop.received;
        const attachment =
          command?.type === "message.dispatch"
            ? command.attachments.find((each) => each.name === name)
            : undefined;
        const path = resolveAttachmentPath({
          attachmentsDir: laptop.attachmentsDir,
          attachment: attachment!,
        });
        assert.isTrue(Buffer.from(content).equals(yield* laptop.fileSystem.readFile(path!)));
        const route = mailFileRouteOf(file.sha256);
        assert.lengthOf(
          laptop.wire.calls.filter((made) => made === `GET ${route}`),
          2,
        );

        yield* desk.arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
        const { environmentId } = yield* Ref.get(desk.peer.descriptor);
        const { url, token } = yield* laptop.links.resolve(environmentId);
        const askFor = (mail: string) =>
          Effect.promise(async () => {
            const response = await fetch(`${url}${route}?mailId=${mail}`, {
              headers: {
                authorization: `Bearer ${token}`,
                [PEER_LINK_MAIL_KEY_HEADER]: "k".repeat(43),
              },
            });
            return response.text();
          });
        assert.include(yield* askFor(mailId), "file_not_found");
        assert.include(yield* askFor(id), "mail_not_found");
      }),
    ),
  );

  it.effect("waits while the link is refused, and leaves once it is linked again", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, until } = yield* laptop.start;
        const [session] = yield* desk.peer.linkedSessions;
        yield* desk.peer.auth.revokeClient(session!.sessionId);
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        const readMail = outbox.read({ caller: agent, mailId: id });
        yield* until(
          readMail,
          ({ status }) => status.state === "queued" && status.stuck === "link_refused",
        );
        yield* linkTo(laptop.links, desk.peer);
        yield* TestClock.adjust("2 seconds");
        yield* until(readMail, isState("open"));
        const { mails } = yield* untilMailIs(desk.mailbox, "open", id);
        assert.strictEqual(mails.length, 1);
      }),
    ),
  );

  it.effect("says when the mailbox's version has none", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { peer } = yield* serveMailbox({ mailbox: false });
        const laptop = yield* senderMachine({
          mailboxIs: (yield* Ref.get(peer.descriptor)).environmentId,
        });
        yield* linkTo(laptop.links, peer);
        const { outbox, until } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        const { status } = yield* until(
          outbox.read({ caller: agent, mailId: id }),
          ({ status }) => status.state === "queued" && status.stuck !== null,
        );
        assert.deepStrictEqual(status, { state: "queued", stuck: "mailbox_too_old" });
      }),
    ),
  );
});

describe("who may bring mail and ask for answers", () => {
  it.effect("a link with the mail's own key, and no browser", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { environmentId } = yield* Ref.get(desk.peer.descriptor);
        const { url, token } = yield* laptop.links.resolve(environmentId);
        const { file, sha256 } = yield* fileOf("notes");
        yield* desk.arrivals.deliver({
          envelope: envelopeOf(mailId, {}, [file]),
          key,
          arrivedOver: overLink,
        });
        const call = Effect.fn("call")(function* (
          path: string,
          headers: Record<string, string>,
          init: RequestInit = {},
        ) {
          const response = yield* Effect.promise(() =>
            fetch(`${url}${path}`, { ...init, headers: { ...init.headers, ...headers } }),
          );
          return { status: response.status, text: yield* Effect.promise(() => response.text()) };
        });
        const ask = (headers: Record<string, string>, itsKey = "k") =>
          call(PEER_LINK_MAIL_ANSWERS_ROUTE, headers, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeJson({
              asks: [{ mailId, key: itsKey.repeat(43), after: 0, closedAt: null }],
              arrivals: [],
              waitSeconds: 0,
            }),
          });
        const linked = { authorization: `Bearer ${token}` };
        const putAt = (offset: number, body: string, itsKey = "k") =>
          call(
            `${mailFileRouteOf(sha256)}?mailId=${mailId}&offset=${offset}`,
            { ...linked, [PEER_LINK_MAIL_KEY_HEADER]: itsKey.repeat(43) },
            { method: "PUT", body },
          );

        assert.strictEqual((yield* ask({})).status, 401);
        const fromPage = yield* ask({ ...linked, origin: url });
        assert.strictEqual(fromPage.status, 403);
        assert.include((yield* ask(linked, "x")).text, `"notFound":["${mailId}"]`);
        assert.notInclude((yield* ask(linked)).text, mailId);

        assert.include((yield* putAt(0, "notes", "x")).text, "mail_not_found");
        assert.include((yield* putAt(0, "no")).text, `"receivedBytes":2`);
        assert.include((yield* putAt(0, "notes")).text, `"receivedBytes":2`);
        assert.include((yield* putAt(2, "xyz")).text, "wrong_hash");
        assert.include((yield* putAt(0, "no")).text, `"arriving"`);
        desk.disk.free = 10 * 1024 ** 3 - 1;
        assert.include((yield* putAt(2, "tes")).text, "left_with_sender");
        desk.disk.free = Number.POSITIVE_INFINITY;
        assert.include((yield* putAt(2, "tes")).text, `"here"`);

        const other = yield* senderMachine({ mailboxIs: environmentId });
        yield* linkTo(other.links, desk.peer, "read-only");
        const readOnly = yield* other.links.resolve(environmentId);
        const refused = yield* ask({ authorization: `Bearer ${readOnly.token}` });
        assert.include(refused.text, "link_read_only");
      }),
    ),
  );
});

describe("what an agent sends", () => {
  it.effect("goes once for one request id, stays with its caller and can be taken back", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, store, until } = yield* laptop.start;
        laptop.wire.state = "down";
        const thread = {
          environmentId: EnvironmentId.make("environment-laptop"),
          threadId: agent.threadId,
        };
        const request = {
          caller: agent,
          draft: {
            ...picksAColour,
            about: [thread],
            files: [{ path: yield* laptop.file("notes.txt", "notes") }],
          },
          clientRequestId: "one",
        };
        const [first, again] = yield* Effect.all([outbox.send(request), outbox.send(request)], {
          concurrency: 2,
        });
        assert.strictEqual(first.id, again.id);
        const copies = `${laptop.stateDir}/mailbox/outbox-files`;
        assert.deepStrictEqual(yield* laptop.fileSystem.readDirectory(copies), [first.id]);
        laptop.thread.title = "Paint the gate";
        assert.strictEqual((yield* outbox.send(request)).id, first.id);
        const sent = yield* store.mail(first.id);
        assert.deepStrictEqual(sent?.envelope.draft.about, [
          { ...thread, title: "Paint the door" },
        ]);
        const reused = yield* outbox
          .send({ ...request, draft: { ...picksAColour, title: "Another" } })
          .pipe(Effect.flip);
        assert.strictEqual(reused._tag, "MailRequestReusedError");
        const theirs = yield* outbox.send({ ...request, caller: otherAgent });
        assert.notStrictEqual(theirs.id, first.id);
        const notTheirs = yield* outbox
          .read({ caller: otherAgent, mailId: first.id })
          .pipe(Effect.flip);
        assert.strictEqual(notTheirs._tag, "MailNotFoundError");

        const cantReach = yield* until(
          outbox.read({ caller: agent, mailId: first.id }),
          ({ status }) => status.state === "queued" && status.stuck !== null,
        ).pipe(Effect.andThen(outbox.withdraw({ caller: agent, mailId: first.id })), Effect.flip);
        assert.strictEqual(cantReach._tag, "MailboxUnreachableError");
        laptop.wire.state = "up";
        const { status } = yield* outbox.withdraw({ caller: agent, mailId: first.id });
        assert.strictEqual(status.state, "closed");

        yield* TestClock.adjust("2 seconds");
        yield* until(outbox.read({ caller: otherAgent, mailId: theirs.id }), isState("open"));
        yield* desk.mailbox.reply(says("answer", blue, 1, theirs.id));
        const late = yield* outbox
          .withdraw({ caller: otherAgent, mailId: theirs.id })
          .pipe(Effect.flip);
        assert.strictEqual(late._tag, "MailAlreadyClosedError");
        yield* TestClock.adjust("10 seconds");
        const { mails } = yield* desk.mailbox.closed({});
        assert.deepStrictEqual(
          mails.map(({ id }) => id),
          [theirs.id],
        );
      }),
    ),
  );

  it.effect("takes a regular file only, and neither waits on a pipe nor follows a link", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { start, fileSystem, file } = yield* senderMachine();
        const { outbox } = yield* start;
        const real = yield* file("notes.txt", "notes");
        yield* fileSystem.symlink(real, `${real}.link`);
        NodeChildProcess.execFileSync("mkfifo", [`${real}.pipe`]);
        for (const path of [`${real}.link`, `${real}.pipe`]) {
          const refused = yield* outbox
            .send({ caller: agent, draft: { ...picksAColour, files: [{ path }] } })
            .pipe(Effect.flip);
          assert.strictEqual(refused._tag, "MailFileUnreadableError");
        }
        assert.deepStrictEqual(yield* outbox.list({ caller: agent }), []);
      }),
    ),
  );

  it.effect("reaches this machine's own mailbox with its file, and no link at all", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const here = yield* senderMachine();
        const { outbox, mailbox, until } = yield* here.start;
        const path = yield* here.file("notes.txt", "notes");
        const { id } = yield* outbox.send({
          caller: agent,
          draft: { ...picksAColour, files: [{ path }] },
        });
        yield* until(outbox.read({ caller: agent, mailId: id }), isState("open"));
        yield* mailbox.reply(says("answer", blue, 1, id));
        yield* TestClock.adjust("10 seconds");
        const { messages } = yield* until(
          outbox.read({ caller: agent, mailId: id }),
          isState("answered"),
        );
        assert.deepStrictEqual(saidIn(messages), ["1 agent", "2 user"]);
        assert.deepStrictEqual(here.wire.calls, []);
      }),
    ),
  );
});

describe("root-thread mailbox lineage and escalation", () => {
  const rootId = ThreadId.make("thread-root");
  const childId = ThreadId.make("thread-child");
  const grandchildId = ThreadId.make("thread-grandchild");
  const forkId = ThreadId.make("thread-fork");
  const forkChildId = ThreadId.make("thread-fork-child");
  const forkSideChatId = ThreadId.make("thread-fork-side-chat");
  const unrelatedId = ThreadId.make("thread-unrelated");
  const missingParentId = ThreadId.make("thread-missing-parent");
  const cycleA = ThreadId.make("thread-cycle-a");
  const cycleB = ThreadId.make("thread-cycle-b");

  const shellOf = (
    id: ThreadId,
    title: string,
    parentThreadId: ThreadId | null,
    rootThreadId: ThreadId,
    options?: {
      readonly relationshipToParent?: "subagent" | "fork" | null;
      readonly sideChat?: true;
      readonly deletedAt?: string | null;
    },
  ) => ({
    id,
    title,
    projectId: ProjectId.make("project-1"),
    modelSelection: { model: "claude-opus-5-6" },
    deletedAt: options?.deletedAt ?? null,
    archivedAt: null,
    pendingRuntimeRequest: null,
    lineage: {
      rootThreadId,
      parentThreadId,
      relationshipToParent:
        options?.relationshipToParent !== undefined
          ? options.relationshipToParent
          : parentThreadId === null
            ? null
            : ("subagent" as const),
      ...(options?.sideChat === true ? { sideChat: true as const } : {}),
    },
  });

  const makeLineageThreads = () => {
    const shells = new Map<ThreadId, ReturnType<typeof shellOf>>([
      [rootId, shellOf(rootId, "Checkout refactor", null, rootId)],
      [childId, shellOf(childId, "Worker coordinator", rootId, rootId)],
      [grandchildId, shellOf(grandchildId, "Parser subagent", childId, rootId)],
      [forkId, shellOf(forkId, "Checkout fork", rootId, rootId, { relationshipToParent: "fork" })],
      [forkChildId, shellOf(forkChildId, "Fork subagent", forkId, rootId)],
      [
        forkSideChatId,
        shellOf(forkSideChatId, "Fork side chat", forkId, rootId, {
          relationshipToParent: "fork",
          sideChat: true,
        }),
      ],
      [unrelatedId, shellOf(unrelatedId, "Unrelated thread", null, unrelatedId)],
      [cycleA, shellOf(cycleA, "Cycle A", cycleB, cycleA)],
      [cycleB, shellOf(cycleB, "Cycle B", cycleA, cycleA)],
    ]);
    return {
      shells,
      threads: {
        getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
        dispatch: () => Effect.succeed({ storedEvents: [] }),
      } as unknown as NonNullable<NonNullable<Parameters<typeof senderMachine>[0]>["threads"]>,
    };
  };

  it.effect(
    "resolves multi-level rootThread while preserving child sender and escalating over peer link",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const desk = yield* serveMailbox();
          const { environmentId } = yield* Ref.get(desk.peer.descriptor);
          const { threads } = makeLineageThreads();
          const laptop = yield* senderMachine({ mailboxIs: environmentId, threads });
          yield* linkTo(laptop.links, desk.peer);
          const { outbox, until } = yield* laptop.start;

          const grandchild = { origin: "internal", threadId: grandchildId } as const;
          const root = { origin: "internal", threadId: rootId } as const;
          const unrelated = { origin: "internal", threadId: unrelatedId } as const;

          const sent = yield* outbox.send({
            caller: grandchild,
            draft: { ...picksAColour, scope: "thread", title: "Keep fallback parser?" },
          });
          assert.strictEqual(sent.scope, "thread");
          assert.deepStrictEqual(sent.rootThread, {
            environmentId: EnvironmentId.make("environment-laptop"),
            threadId: rootId,
            title: "Checkout refactor",
          });

          yield* until(outbox.read({ caller: grandchild, mailId: sent.id }), isState("open"));
          const threadSnap = yield* snapshotWhere(desk.mailbox, ({ threadMails }) =>
            (threadMails ?? []).some((mail) => mail.id === sent.id && mail.status.state === "open"),
          );
          assert.deepStrictEqual(threadSnap.mails, []);
          assert.deepStrictEqual(threadSnap.counts, { open: 0, incoming: 0 });
          assert.strictEqual(
            threadSnap.threadMails?.[0]?.origin.claimed.thread?.threadId,
            grandchildId,
          );
          assert.deepStrictEqual(threadSnap.threadMails?.[0]?.rootThread, sent.rootThread);

          const outsider = yield* outbox
            .escalate({ caller: unrelated, mailId: sent.id, reason: "Unauthorized" })
            .pipe(Effect.flip);
          assert.strictEqual(outsider._tag, "MailNotFoundError");

          const escalated = yield* outbox.escalate({
            caller: root,
            mailId: sent.id,
            reason: "Blocks rollout",
          });
          assert.strictEqual(escalated.escalated, true);
          assert.strictEqual(escalated.mail.scope, "global");
          assert.strictEqual(escalated.mail.escalation?.by, "agent");
          assert.strictEqual(escalated.mail.escalation?.reason, "Blocks rollout");
          assert.include(laptop.wire.calls, `POST ${PEER_LINK_MAIL_ESCALATE_ROUTE}`);

          const globalSnap = yield* untilMailIs(desk.mailbox, "open", sent.id);
          assert.strictEqual(globalSnap.mails.length, 1);
          assert.deepStrictEqual(globalSnap.counts, { open: 1, incoming: 0 });
          assert.deepStrictEqual(globalSnap.threadMails, []);
          assert.strictEqual(globalSnap.mails[0]?.origin.claimed.thread?.threadId, grandchildId);

          const repeat = yield* outbox.escalate({
            caller: grandchild,
            mailId: sent.id,
            reason: "Again",
          });
          assert.strictEqual(repeat.escalated, false);
          assert.strictEqual(repeat.mail.escalation?.reason, "Blocks rollout");
        }),
      ),
  );

  it.effect("handles missing parents, cycles, external rejection, and default global scope", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { shells, threads } = makeLineageThreads();
        const orphanChildId = ThreadId.make("thread-orphan-child");
        shells.set(orphanChildId, shellOf(orphanChildId, "Orphan child", missingParentId, rootId));
        const here = yield* senderMachine({ threads });
        const { outbox } = yield* here.start;

        const fallbackSent = yield* outbox.send({
          caller: { origin: "internal", threadId: orphanChildId },
          draft: { ...picksAColour, scope: "thread" },
        });
        assert.strictEqual(fallbackSent.rootThread?.threadId, orphanChildId);
        assert.strictEqual(fallbackSent.rootThread?.title, "Orphan child");

        const cycleSent = yield* outbox.send({
          caller: { origin: "internal", threadId: cycleA },
          draft: { ...picksAColour, scope: "thread" },
        });
        assert.strictEqual(cycleSent.scope, "thread");
        assert.include([cycleA, cycleB], cycleSent.rootThread?.threadId);

        const defaultGlobal = yield* outbox.send({
          caller: { origin: "internal", threadId: grandchildId },
          draft: picksAColour,
        });
        assert.strictEqual(defaultGlobal.scope, "global");
        assert.strictEqual(defaultGlobal.rootThread?.threadId, rootId);

        const externalRefused = yield* outbox
          .send({
            caller: {
              origin: "external",
              sessionId: AuthSessionId.make("session-ext"),
              client: "External script",
            },
            draft: { ...picksAColour, scope: "thread" },
          })
          .pipe(Effect.flip);
        assert.strictEqual(externalRefused._tag, "MailDraftRefusedError");
      }),
    ),
  );

  it.effect("escalates an unsent thread mail locally before delivery reaches the mailbox", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const desk = yield* serveMailbox();
        const { environmentId } = yield* Ref.get(desk.peer.descriptor);
        const { threads } = makeLineageThreads();
        const laptop = yield* senderMachine({ mailboxIs: environmentId, threads });
        yield* linkTo(laptop.links, desk.peer);
        laptop.wire.state = "down";
        const { outbox, store, until } = yield* laptop.start;
        const grandchild = { origin: "internal", threadId: grandchildId } as const;

        const sent = yield* outbox.send({
          caller: grandchild,
          draft: {
            ...picksAColour,
            scope: "thread",
            deliverAt: at("12:00:00"),
          },
        });
        const storedBefore = yield* store.mail(sent.id).pipe(store.read("test"));
        assert.strictEqual(storedBefore?.scope, "thread");

        const escalated = yield* outbox.escalate({
          caller: grandchild,
          mailId: sent.id,
          reason: "Urgent update",
        });
        assert.strictEqual(escalated.escalated, true);
        assert.strictEqual(escalated.mail.scope, "global");

        yield* until(
          Effect.sync(() => store.stuckReason(environmentId)),
          (reason) => reason !== null,
        );
        laptop.wire.state = "up";
        yield* setTime("12:00:00");
        yield* TestClock.adjust("2 seconds");
        yield* until(outbox.read({ caller: grandchild, mailId: sent.id }), isState("open"));
        const snap = yield* untilMailIs(desk.mailbox, "open", sent.id);
        assert.strictEqual(snap.mails.length, 1);
        assert.strictEqual(snap.mails[0]?.escalation?.reason, "Urgent update");
        assert.deepStrictEqual(snap.threadMails, []);
      }),
    ),
  );

  it.effect(
    "treats a non-side-chat fork as its own mailbox root and blocks the source thread from escalating its mail",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const { threads } = makeLineageThreads();
          const here = yield* senderMachine({ threads });
          const { outbox, mailbox, until } = yield* here.start;
          const root = { origin: "internal", threadId: rootId } as const;
          const fork = { origin: "internal", threadId: forkId } as const;
          const forkChild = { origin: "internal", threadId: forkChildId } as const;
          const forkSideChat = { origin: "internal", threadId: forkSideChatId } as const;

          const fromFork = yield* outbox.send({
            caller: fork,
            draft: { ...picksAColour, scope: "thread", title: "Fork direct question" },
          });
          assert.strictEqual(fromFork.rootThread?.threadId, forkId);
          assert.strictEqual(fromFork.rootThread?.title, "Checkout fork");

          const fromForkChild = yield* outbox.send({
            caller: forkChild,
            draft: { ...picksAColour, scope: "thread", title: "Fork child question" },
          });
          assert.strictEqual(fromForkChild.rootThread?.threadId, forkId);

          const fromForkSideChat = yield* outbox.send({
            caller: forkSideChat,
            draft: { ...picksAColour, scope: "thread", title: "Fork side chat question" },
          });
          assert.strictEqual(fromForkSideChat.rootThread?.threadId, forkId);

          yield* until(
            outbox.read({ caller: forkChild, mailId: fromForkChild.id }),
            isState("open"),
          );

          const sourceEscalateFork = yield* outbox
            .escalate({ caller: root, mailId: fromFork.id, reason: "Source takeover" })
            .pipe(Effect.flip);
          assert.strictEqual(sourceEscalateFork._tag, "MailNotFoundError");

          const sourceEscalateChild = yield* outbox
            .escalate({ caller: root, mailId: fromForkChild.id, reason: "Source takeover" })
            .pipe(Effect.flip);
          assert.strictEqual(sourceEscalateChild._tag, "MailNotFoundError");

          const forkEscalateChild = yield* outbox.escalate({
            caller: fork,
            mailId: fromForkChild.id,
            reason: "Fork owns child",
          });
          assert.strictEqual(forkEscalateChild.escalated, true);
          assert.strictEqual(forkEscalateChild.mail.scope, "global");
          const snap = yield* untilMailIs(mailbox, "open", fromForkChild.id);
          assert.strictEqual(snap.mails[0]?.rootThread?.threadId, forkId);
        }),
      ),
  );

  it.effect(
    "queues escalation for an already-delivered mail while the linked mailbox is offline and delivers it on reconnect",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const desk = yield* serveMailbox();
          const { environmentId } = yield* Ref.get(desk.peer.descriptor);
          const { threads } = makeLineageThreads();
          const laptop = yield* senderMachine({ mailboxIs: environmentId, threads });
          yield* linkTo(laptop.links, desk.peer);
          const { outbox, store, until } = yield* laptop.start;
          const grandchild = { origin: "internal", threadId: grandchildId } as const;

          const sent = yield* outbox.send({
            caller: grandchild,
            draft: { ...picksAColour, scope: "thread", title: "Offline escalate me" },
          });
          yield* until(outbox.read({ caller: grandchild, mailId: sent.id }), isState("open"));
          yield* snapshotWhere(desk.mailbox, ({ threadMails }) =>
            (threadMails ?? []).some((mail) => mail.id === sent.id && mail.status.state === "open"),
          );

          laptop.wire.state = "down";
          const escalated = yield* outbox.escalate({
            caller: grandchild,
            mailId: sent.id,
            reason: "Blocks deploy",
          });
          assert.strictEqual(escalated.escalated, true);
          assert.strictEqual(escalated.mail.scope, "global");
          assert.strictEqual(escalated.mail.escalation?.reason, "Blocks deploy");

          yield* until(store.stuck.pipe(store.read("test")), (all) =>
            all.some((entry) => entry.mailbox === environmentId && entry.count > 0),
          );

          laptop.wire.state = "up";
          yield* TestClock.adjust("2 seconds");
          const globalSnap = yield* untilMailIs(desk.mailbox, "open", sent.id);
          assert.strictEqual(globalSnap.mails.length, 1);
          assert.deepStrictEqual(globalSnap.counts, { open: 1, incoming: 0 });
          assert.deepStrictEqual(globalSnap.threadMails, []);
          assert.strictEqual(globalSnap.mails[0]?.escalation?.reason, "Blocks deploy");
          yield* until(
            Effect.sync(() => store.stuckReason(environmentId)),
            (reason) => reason === null,
          );
        }),
      ),
  );

  it.effect("syncs single-machine user setScope changes back to the sender outbox", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { threads } = makeLineageThreads();
        const here = yield* senderMachine({ threads });
        const { outbox, mailbox, until } = yield* here.start;
        const grandchild = { origin: "internal", threadId: grandchildId } as const;

        const sent = yield* outbox.send({
          caller: grandchild,
          draft: { ...picksAColour, scope: "thread", title: "User scope sync" },
        });
        yield* until(outbox.read({ caller: grandchild, mailId: sent.id }), isState("open"));
        yield* snapshotWhere(mailbox, ({ threadMails }) =>
          (threadMails ?? []).some((mail) => mail.id === sent.id && mail.status.state === "open"),
        );

        yield* mailbox.setScope({
          mailId: sent.id,
          scope: "global",
          reason: "Handle in main queue",
        });
        const promotedRead = yield* outbox.read({ caller: grandchild, mailId: sent.id });
        assert.strictEqual(promotedRead.scope, "global");
        assert.strictEqual(promotedRead.escalation?.by, "user");
        assert.strictEqual(promotedRead.escalation?.reason, "Handle in main queue");
        const promotedList = yield* outbox.list({ caller: grandchild });
        assert.strictEqual(promotedList.find(({ id }) => id === sent.id)?.scope, "global");

        yield* mailbox.setScope({ mailId: sent.id, scope: "thread" });
        const demotedRead = yield* outbox.read({ caller: grandchild, mailId: sent.id });
        assert.strictEqual(demotedRead.scope, "thread");
        assert.isUndefined(demotedRead.escalation);
      }),
    ),
  );
});
