import {
  EnvironmentId,
  PEER_LINK_MAIL_DONE_ROUTE,
  PEER_LINK_MAIL_SCHEDULED_REPLIES_ROUTE,
  ProjectId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as StillCopies from "../htmlRender/StillCopies.ts";
import * as Identity from "../identity/index.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as UserClock from "../userClock/UserClock.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as MailArrivals from "./MailArrivals.ts";
import { layerMachine, startMailbox } from "./Mailbox.testkit.ts";
import * as Mailbox from "./Mailbox.ts";
import * as MailboxServices from "./MailboxServices.ts";
import * as MailLinkHttp from "./mailLinkHttp.ts";
import * as MailOutbox from "./MailOutbox.ts";
import * as MailScreening from "./MailScreening.ts";
import * as OutboxStore from "./OutboxStore.ts";
import * as UserWords from "./UserWords.ts";

export const agent = { origin: "internal", threadId: ThreadId.make("thread-1") } as const;
export const otherAgent = { origin: "internal", threadId: ThreadId.make("thread-2") } as const;

export const serveMailbox = (
  capabilities = { mailbox: true },
  find: UserWords.UserWords["Service"]["find"] = () => Effect.succeed({ found: "no_message" }),
) =>
  Effect.gen(function* () {
    const machine = yield* Layer.build(Layer.fresh(layerMachine));
    const { mailbox, arrivals, stop } = yield* startMailbox.pipe(Effect.provide(machine));
    const disk = { free: Number.POSITIVE_INFINITY };
    const whileTold: { run: Effect.Effect<void> } = { run: Effect.void };
    const older = { knowsNoWaits: false, asked: yield* Queue.unbounded<void>() };
    const onDisk = <A, E>(arriving: Effect.Effect<A, E>) =>
      Effect.provideService(arriving, FreeDiskBytes, () => Effect.sync(() => disk.free));
    const peer = yield* servePeer(
      descriptorOf("environment-desk", "Desk", capabilities),
      Layer.empty,
      MailLinkHttp.layer,
    ).pipe(
      Effect.provideService(MailArrivals.MailArrivals, {
        ...arrivals,
        answers: ({ waits, ...input }) => {
          if (waits === undefined || !older.knowsNoWaits) {
            return waits === undefined
              ? arrivals.answers(input)
              : Effect.tap(arrivals.answers({ ...input, waits }), () => whileTold.run);
          }
          return Effect.ensuring(arrivals.answers(input), Queue.offer(older.asked, undefined));
        },
        deliver: (input) => onDisk(arrivals.deliver(input)),
        receiveFile: (input) => onDisk(arrivals.receiveFile(input)),
      }),
      Effect.provideService(UserWords.UserWords, { find }),
    );
    return { mailbox, arrivals, disk, older, whileTold, peer, machine, stop };
  });

export interface Wire {
  state: "up" | "down" | "loses_the_reply" | "old_mailbox";
  readonly calls: Array<string>;
  beforeScheduledReply?: Effect.Effect<void>;
}

const layerWire = (wire: Wire) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      HttpClient.transform(client, (response, request) => {
        const cut = Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "cut in the test" }),
          }),
        );
        return Effect.suspend(() => {
          wire.calls.push(`${request.method} ${new URL(request.url).pathname}`);
          if (wire.state === "old_mailbox") {
            const pathname = new URL(request.url).pathname;
            return pathname === PEER_LINK_MAIL_SCHEDULED_REPLIES_ROUTE ||
              pathname === PEER_LINK_MAIL_DONE_ROUTE
              ? client.execute(HttpClientRequest.setUrl(request, new URL("/missing", request.url)))
              : response;
          }
          if (
            wire.beforeScheduledReply &&
            new URL(request.url).pathname === PEER_LINK_MAIL_SCHEDULED_REPLIES_ROUTE
          ) {
            return Effect.andThen(wire.beforeScheduledReply, response);
          }
          if (wire.state === "up") return response;
          return wire.state === "down" ? cut : Effect.andThen(response, cut);
        });
      }),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));

type Threads = ThreadManagementService.ThreadManagementService["Service"];
type Command = Parameters<Threads["dispatch"]>[0];

const threadsTitled = (
  named: { title: string; hasQuestion: boolean },
  received: Array<Command>,
  dispatches: Queue.Enqueue<Command>,
) =>
  ({
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed({
        id: threadId,
        title: named.title,
        projectId: ProjectId.make("project-1"),
        modelSelection: { model: "claude-opus-5-6" },
        deletedAt: null,
        archivedAt: null,
        pendingRuntimeRequest: named.hasQuestion ? { kind: "user_input" } : null,
      }),
    hasReceipt: () => Effect.succeed(false),
    dispatch: (command: Command) =>
      Effect.suspend(() => {
        received.push(command);
        return Effect.as(Queue.offer(dispatches, command), { storedEvents: [] });
      }),
  }) as unknown as Threads;

type ReadsTurns = Pick<Threads, "getThreadRecords" | "streamDomainEvents" | "waitForThread">;

interface SenderMachine {
  readonly mailboxIs?: EnvironmentId;
  readonly threads?: Pick<
    Threads,
    "getThreadShell" | "dispatch" | "getMessagesById" | "hasReceipt"
  > &
    Partial<ReadsTurns>;
  readonly peers?: PeerMcpClient.PeerMcpClient["Service"];
  readonly receipts?: CommandReceiptStore.CommandReceiptStoreV2["Service"];
  readonly prepareHtml?: HtmlRender.HtmlRender["Service"]["prepare"];
  readonly generateMailMessage?: TextGeneration.TextGeneration["Service"]["generateMailMessage"];
}

const layerWorkspace = (
  threads: NonNullable<SenderMachine["threads"]>,
  prepareHtml: HtmlRender.HtmlRender["Service"]["prepare"] = (html) => Effect.succeed(html),
  generateMailMessage?: SenderMachine["generateMailMessage"],
) =>
  Layer.mergeAll(
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      streamDomainEvents: Stream.never,
      ...threads,
    } as Threads),
    Layer.succeed(DocumentText.DocumentText, { ensure: () => Effect.undefined }),
    Layer.succeed(ProjectService.ProjectService, {
      getById: () => Effect.succeedSome({ title: "House", workspaceRoot: "/nowhere" }),
    } as unknown as ProjectService.ProjectService["Service"]),
    Layer.succeed(HtmlRender.HtmlRender, {
      prepare: prepareHtml,
    } as unknown as HtmlRender.HtmlRender["Service"]),
    Layer.succeed(TextGeneration.TextGeneration, {
      generateMailMessage:
        generateMailMessage ??
        (() =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateMailMessage",
              detail: "stand-in text generation in mailbox test",
            }),
          )),
    } as unknown as TextGeneration.TextGeneration["Service"]),
  );

export const senderMachine = ({
  mailboxIs,
  threads,
  peers,
  receipts,
  prepareHtml,
  generateMailMessage,
}: SenderMachine = {}) =>
  Effect.gen(function* () {
    const wire: Wire = { state: "up", calls: [] };
    const busyTerminals = new Set<string>();
    const thread = { title: "Paint the door", hasQuestion: false };
    const received: Array<Command> = [];
    const dispatches = yield* Queue.unbounded<Command>();
    const machine = yield* Layer.build(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-sender-test-" }),
        ProjectFaviconResolver.layer.pipe(
          Layer.provide(WorkspacePaths.layer),
          Layer.provide(T3ProjectFileLoader.layer),
        ),
        WorkspacePaths.layer,
        Layer.succeed(TerminalManager.TerminalManager, {
          hasActiveSubprocess: ({ threadId }) => Effect.succeed(busyTerminals.has(threadId)),
        } as TerminalManager.TerminalManager["Service"]),
        layerWire(wire),
        layerWorkspace(
          threads ?? threadsTitled(thread, received, dispatches),
          prepareHtml,
          generateMailMessage,
        ),
        receipts === undefined
          ? CommandReceiptStore.layer
          : Layer.succeed(CommandReceiptStore.CommandReceiptStoreV2, receipts),
        peers === undefined ? Layer.empty : Layer.succeed(PeerMcpClient.PeerMcpClient, peers),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-laptop")),
        }),
        Identity.layerBase.pipe(Layer.provide(FetchHttpClient.layer)),
        Identity.Overrides.layerStub,
      ).pipe(
        Layer.provideMerge(
          layerLinkingEnvironment(
            descriptorOf("environment-laptop", "Laptop"),
            undefined,
            undefined,
            ServerSettings.layerTest(
              mailboxIs === undefined ? {} : { mailbox: { environmentId: mailboxIs } },
            ),
          ),
        ),
      ),
    );
    const links = Context.get(machine, PeerLinks.PeerLinks);
    const settings = Context.get(machine, ServerSettings.ServerSettingsService);
    const fileSystem = Context.get(machine, FileSystem.FileSystem);
    const path = Context.get(machine, Path.Path);
    const { stateDir, attachmentsDir } = Context.get(machine, ServerConfig.ServerConfig);
    const desk = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());

    const start = Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const services = yield* Layer.buildWithScope(
        Layer.fresh(MailboxServices.layerWithoutHtmlRender).pipe(
          Layer.provide(StillCopies.layerEmpty),
          Layer.provide(UserClock.layerOf({ timeZone: "America/Chicago", hour12: true })),
        ),
        scope,
      ).pipe(Effect.provide(machine));
      const outbox = Context.get(services, MailOutbox.MailOutbox);
      const store = Context.get(services, OutboxStore.OutboxStore);
      const until = Effect.fn("until")(function* <A, E>(
        read: Effect.Effect<A, E>,
        isIt: (value: A) => boolean,
      ) {
        const changes = yield* store.changes;
        while (true) {
          const value = yield* read;
          if (isIt(value)) return value;
          yield* PubSub.take(changes);
        }
      }, Effect.scoped);
      return {
        outbox,
        arrivals: Context.get(services, MailArrivals.MailArrivals),
        fromT3: Context.get(services, MailOutbox.MailFromT3),
        store,
        mailbox: Context.get(services, Mailbox.Mailbox),
        screening: Context.get(services, MailScreening.MailScreening),
        until,
        stop: Scope.close(scope, Exit.void),
      };
    });

    return {
      wire,
      busyTerminals,
      thread,
      received,
      dispatches,
      sql: Context.get(machine, SqlClient.SqlClient),
      links,
      settings,
      roster: Context.get(machine, Identity.IdentityRoster.IdentityRoster),
      start,
      stateDir,
      attachmentsDir,
      fileSystem,
      file: (name: string, content: string | Uint8Array) => {
        const file = path.join(desk, name);
        return fileSystem
          .writeFile(file, typeof content === "string" ? Buffer.from(content) : content)
          .pipe(Effect.as(file));
      },
    };
  });

export const linkedMachines = Effect.gen(function* () {
  const desk = yield* serveMailbox();
  const { environmentId } = yield* Ref.get(desk.peer.descriptor);
  const laptop = yield* senderMachine({ mailboxIs: environmentId });
  yield* linkTo(laptop.links, desk.peer);
  return { desk, laptop };
});
