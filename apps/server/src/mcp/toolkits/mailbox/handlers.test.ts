import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  type ComputeFailure,
  EnvironmentId,
  MailAlreadyClosedError,
  type MailDraft,
  MailId,
  MailMessageId,
  MailNotFoundError,
  MessageId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { layerStub } from "../../../compute/ComputeService.testkit.ts";
import { failure } from "../../../compute/Core.ts";
import * as ServerConfig from "../../../config.ts";
import * as MailOutbox from "../../../mailbox/MailOutbox.ts";
import { screenerChatOf } from "../../../mailbox/mailScreenerChat.ts";
import * as MailScreening from "../../../mailbox/MailScreening.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as UserClock from "../../../userClock/UserClock.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as MailboxHandlers from "./handlers.ts";
import { MailboxToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:mail");
const threadId = ThreadId.make("thread:sender");
const otherThreadId = ThreadId.make("thread:other");
const mailId = MailId.make("6f0d3c1e-3a52-4f0b-9a63-0d5a1c2b7e11");
const otherMailId = MailId.make("7a1e4d2f-4b63-4c1c-8b74-1e6b2d3c8f22");

const sentMail: MailOutbox.SentMail = {
  id: mailId,
  title: "Does v1.11.1 go to staging?",
  kind: "decision",
  sentAt: "2026-12-26T10:00:00.000Z",
  mailbox: environmentId,
  status: { state: "queued", stuck: null },
};

type Client = McpInvocationContext.McpInvocationScope["client"];

const outsideClient = {
  sessionId: AuthSessionId.make("session:outside"),
  label: "Laptop agent",
  access: "full-access",
} as NonNullable<Client>;

const harness = Effect.fnUntraced(function* (options?: {
  readonly timeZone?: string;
  readonly as?: ThreadId;
  readonly runtimeMode?: RuntimeMode;
  readonly client?: Client;
  readonly title?: () => string;
  readonly deleted?: boolean;
  readonly sandboxFile?: (path: string) => Effect.Effect<Uint8Array, ComputeFailure>;
  readonly copyLeftByKilledServer?: string;
  readonly outbox?: Partial<MailOutbox.MailOutbox["Service"]>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const checkout = path.join(root, "checkout");
  yield* fs.makeDirectory(checkout);
  const outside = path.join(root, "outside.png");
  yield* fs.writeFileString(outside, "png");
  yield* fs.writeFileString(path.join(checkout, "today.png"), "png");
  yield* fs.symlink(outside, path.join(checkout, "linked.png"));

  const sent: Array<Parameters<MailOutbox.MailOutbox["Service"]["send"]>[0]> = [];
  const replied: Array<Parameters<MailOutbox.MailOutbox["Service"]["reply"]>[0]> = [];
  const asked: Array<MailOutbox.MailCaller> = [];
  const decided: Array<Parameters<MailScreening.MailScreening["Service"]["decide"]>[0]> = [];
  const dependencies = yield* Layer.mergeAll(
    UserClock.layerOf(options?.timeZone ? { timeZone: options.timeZone, hour12: false } : null),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:mail",
      ...(options?.client === undefined
        ? {
            thread: {
              threadId: options?.as ?? threadId,
              providerSessionId: "provider:mail",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
          }
        : { thread: undefined, client: options.client }),
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
      ...(options?.sandboxFile === undefined ? {} : { compute: "bound_root" as const }),
    }),
    layerStub({
      readToPublish: (_, { path }) => options!.sandboxFile!(path),
    }),
    Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (real) =>
        ThreadManagement.ThreadManagementService.of({
          ...real,
          getThreadShell: (id) =>
            Effect.succeed(
              options?.deleted !== true &&
                (id === threadId || id === otherThreadId || id === options?.as)
                ? {
                    ...liveThreadShell(id, { runtimeMode: options?.runtimeMode ?? "full-access" }),
                    title: options?.title?.() ?? `Title of ${id}`,
                    worktreePath: checkout,
                  }
                : null,
            ),
        }),
      ),
    ),
    Layer.succeed(
      MailOutbox.MailOutbox,
      MailOutbox.MailOutbox.of({
        send: (input) => Effect.sync(() => (sent.push(input), sentMail)),
        reply: (input) => Effect.sync(() => (replied.push(input), sentMail)),
        list: ({ caller }) =>
          Effect.sync(() => {
            asked.push(caller);
            return [{ ...sentMail, title: "Older", sentAt: "2026-12-25T10:00:00.000Z" }, sentMail];
          }),
        read: () => Effect.succeed({ ...sentMail, messages: [] }),
        withdraw: () => Effect.succeed(sentMail),
        done: () => Effect.succeed({ ...sentMail, status: { state: "answered" } }),
        ...options?.outbox,
      }),
    ),
    Layer.succeed(
      MailScreening.MailScreening,
      MailScreening.MailScreening.of({
        decide: (input) => Effect.sync(() => void decided.push(input)),
      }),
    ),
  ).pipe(
    Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ name: "mail-tools" })),
    Layer.provideMerge(ServerConfig.layerTest(root, path.join(root, "home"))),
    Layer.build,
  );
  const { secretsDir, stateDir } = Context.get(dependencies, ServerConfig.ServerConfig);
  if (options?.copyLeftByKilledServer !== undefined) {
    const left = path.join(stateDir, "mail-from-sandbox", "thread", "mail");
    yield* fs.makeDirectory(left, { recursive: true });
    yield* fs.writeFileString(path.join(left, "file"), options.copyLeftByKilledServer);
  }
  const kit = yield* MailboxToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(MailboxHandlers.layer).pipe(
        Layer.provide(Layer.succeedContext(dependencies)),
      ),
    ),
  );
  const call = <Name extends keyof typeof MailboxToolkit.tools>(
    name: Name,
    args: Parameters<typeof kit.handle<Name>>[1],
  ) =>
    kit.handle(name, args).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((results) => results.at(-1)?.result),
      Effect.provide(dependencies),
    );
  return { checkout, outside, secretsDir, stateDir, sent, replied, asked, decided, call };
});

const decision = { title: "Staging?", body: "It is ready.", kind: "decision" } as const;

it("advertises card shapes once and still validates cards on replies", () => {
  const { t3_mail_send, t3_mail } = MailboxToolkit.tools;
  expect(advertisedJsonSchema(t3_mail_send)).toMatchObject({
    properties: {
      cards: {
        additionalProperties: {
          required: expect.arrayContaining(["title", "preview", "full"]),
          properties: {
            preview: {
              properties: {
                show: { enum: expect.arrayContaining(["bullets", "pictures", "drawing"]) },
              },
            },
            full: {
              properties: {
                preset: {
                  enum: expect.arrayContaining([
                    "gallery",
                    "results",
                    "before_after",
                    "document",
                    "html",
                  ]),
                },
              },
            },
          },
        },
      },
    },
  });
  expect(advertisedJsonSchema(t3_mail)).toMatchObject({
    properties: { cards: { type: "object", description: expect.stringContaining("t3_mail_send") } },
  });
  const decode = Schema.decodeUnknownOption(t3_mail.parametersSchema);
  const reply = { action: "reply", mailId, body: "[Updated](card:shots)" };
  const card = { title: "Screenshots", full: { preset: "gallery" } };
  expect(decode({ ...reply, cards: { shots: card } })._tag).toBe("None");
  const valid = { ...card, preview: { show: "bullets", bullets: ["New header"] } };
  expect(decode({ ...reply, cards: { "bad id": valid } })._tag).toBe("None");
  expect(decode({ ...reply, cards: { shots: valid } })._tag).toBe("Some");
});

it.layer(NodeServices.layer)("mail tools", (it) => {
  it.effect("names the mailbox and shows the reply time on the user's clock", () =>
    Effect.gen(function* () {
      const deliverAt = "2026-12-28T13:00:00.000Z";
      const { call } = yield* harness({
        timeZone: "America/Chicago",
        outbox: {
          reply: ({ said, waitForMailbox }) => {
            expect(said).toEqual({ body: "Still a good time?", deliverAt });
            expect(waitForMailbox).toBe(true);
            return Effect.succeed({
              ...sentMail,
              mailboxName: "Desk",
              status: { state: "waiting", atMailbox: true, deliverAt },
            });
          },
        },
      });
      const reply = {
        action: "reply",
        mailId,
        body: "Still a good time?",
        deliverAt: "2026-12-28T08:00:00-05:00",
      } as const;
      expect(yield* call("t3_mail", reply)).toMatchObject({
        mail: { mailbox: "Desk", status: { state: "waiting", atMailbox: true, deliverAt } },
        next: expect.stringContaining(
          "Desk holds this reply until 2026-12-28T07:00:00.000-06:00[America/Chicago]",
        ),
      });
    }),
  );

  it.effect(
    "reads a first mail and replies on the user's clock across a daylight saving change",
    () =>
      Effect.gen(function* () {
        const { call, sent, replied } = yield* harness({ timeZone: "America/Chicago" });
        yield* call("t3_mail_send", { ...decision, deliverAt: "2026-10-30T08:00" });
        yield* call("t3_mail", {
          action: "reply",
          mailId,
          body: "Again?",
          deliverAt: "2026-11-02T08:00:00.123",
        });
        expect(sent[0]?.draft.deliverAt).toBe("2026-10-30T13:00:00.000Z");
        expect(replied[0]?.said.deliverAt).toBe("2026-11-02T14:00:00.123Z");
      }),
  );

  it.effect("asks for an offset when no device has reported the user's clock", () =>
    Effect.gen(function* () {
      const { call, sent, replied } = yield* harness();
      const deliverAt = "2026-11-02T08:00";
      const failure = { code: "invalid_request", message: expect.stringContaining("offset") };
      expect(yield* call("t3_mail_send", { ...decision, deliverAt })).toMatchObject(failure);
      expect(
        yield* call("t3_mail", { action: "reply", mailId, body: "Again?", deliverAt }),
      ).toMatchObject(failure);
      expect(sent).toEqual([]);
      expect(replied).toEqual([]);
    }),
  );

  it.effect("a quiet addition says what will bring the mail back", () =>
    Effect.gen(function* () {
      const { call } = yield* harness({
        outbox: {
          reply: () => Effect.succeed({ ...sentMail, status: { state: "quiet" } }),
        },
      });
      expect(yield* call("t3_mail", { action: "reply", mailId, body: "A detail." })).toMatchObject({
        mail: { status: { state: "quiet" } },
        next: expect.stringMatching(/quietly.*questions.*new mail/),
      });
    }),
  );

  it.effect("a mail goes out as its own thread's, with files and threads the outbox can use", () =>
    Effect.gen(function* () {
      const { checkout, sent, call } = yield* harness();
      const result = yield* call("t3_mail_send", {
        ...decision,
        questions: [
          {
            id: "go",
            header: "Go",
            question: "Go?",
            options: [{ label: "Yes" }, { label: "No" }],
            predicted: "Yes",
          },
        ],
        combined: [{ label: "Yes to all", answers: { go: "Yes" } }],
        actions: [{ id: "drop", label: "Drop it" }],
        files: [{ path: "today.png", caption: "Today", group: "Before" }],
        about: [{ threadId: otherThreadId }],
        userAskedIn: {},
        clientRequestId: "mail-1",
      });
      expect(result).toMatchObject({ mail: { mailId, status: { state: "queued" } } });
      expect(sent).toMatchObject([
        {
          caller: { origin: "internal", threadId },
          clientRequestId: "mail-1",
          draft: {
            questions: [{ id: "go", predicted: "Yes" }],
            actions: [{ id: "drop", label: "Drop it" }],
            files: [{ path: `${checkout}/today.png`, caption: "Today", group: "Before" }],
            about: [{ environmentId, threadId: otherThreadId }],
            userAskedIn: { environmentId, threadId },
          },
        },
      ]);
    }),
  );

  it.effect("no parameter makes a mail T3's own", () =>
    Effect.gen(function* () {
      const { sent, call } = yield* harness();
      const claim = { origin: "t3", from: { origin: "t3" }, caller: { origin: "t3", threadId } };
      yield* call("t3_mail_send", { ...decision, ...claim });
      expect(sent.map(({ caller }) => caller)).toEqual([{ origin: "internal", threadId }]);
      expect(sent[0]?.draft).not.toHaveProperty("from");
    }),
  );

  it.effect("a refused draft says what to change, and nothing goes out", () =>
    Effect.gen(function* () {
      const { sent, call } = yield* harness();
      expect(yield* call("t3_mail_send", { ...decision, kind: "update" })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("pass `userAskedIn`"),
      });
      const unanswerable = { id: "why", header: "Why", question: "Why?", options: [] };
      expect(yield* call("t3_mail_send", { ...decision, questions: [unanswerable] })).toMatchObject(
        {
          code: "invalid_request",
          message: expect.stringContaining("`allowCustomAnswer: true`"),
        },
      );
      expect(
        yield* call("t3_mail_send", {
          ...decision,
          about: [{ threadId: ThreadId.make("thread:gone") }],
          clientRequestId: "mail-1",
        }),
      ).toMatchObject({
        code: "thread_not_found",
        message: expect.stringContaining("an earlier try"),
      });
      expect(
        yield* call("t3_mail_send", {
          ...decision,
          userAskedIn: { environmentId: EnvironmentId.make("environment:other") },
        }),
      ).toMatchObject({ message: expect.stringContaining("`threadId`") });
      expect(sent).toEqual([]);
    }),
  );

  it.effect("both mail tools accept a panel and apply mail file permissions to its path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { checkout, sent, replied, call } = yield* harness({
        runtimeMode: "approval-required",
      });
      const panel = { title: "Schedule", height: 100, path: "pick.html" };
      yield* fs.writeFileString(
        `${checkout}/pick.html`,
        "<!doctype html><button>Tomorrow</button>",
      );
      expect(yield* call("t3_mail_send", { ...decision, panel })).toMatchObject({
        mail: { mailId },
      });
      expect(sent[0]?.draft.panel).toEqual({ ...panel, path: `${checkout}/pick.html` });
      const reply = { action: "reply", mailId, body: "Try these dates." } as const;
      const inline = { title: "Dates", height: 150, html: "<button>Today</button>" };
      yield* call("t3_mail", { ...reply, panel: inline });
      yield* call("t3_mail", { ...reply, panel: null });
      yield* call("t3_mail", reply);
      expect(replied.map(({ said }) => said.panel)).toEqual([inline, null, undefined]);
      expect(
        yield* call("t3_mail", { ...reply, panel: { ...panel, path: "linked.png" } }),
      ).toMatchObject({ code: "capability_denied" });
      expect(replied).toHaveLength(3);
      const sandbox = yield* harness({ sandboxFile: () => failure("denied") });
      expect(yield* sandbox.call("t3_mail_send", { ...decision, panel })).toMatchObject({
        code: "capability_denied",
      });
      expect(sandbox.sent).toHaveLength(0);
    }),
  );

  it.effect("a picture can name its phone version in a mail and in a reply", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { checkout, sent, replied, call } = yield* harness();
      yield* fs.writeFileString(`${checkout}/phone.png`, "png");

      expect(
        yield* call("t3_mail_send", {
          ...decision,
          files: [{ path: "today.png", mobile: "phone.png" }, { path: "phone.png" }],
        }),
      ).toMatchObject({ mail: { mailId } });
      expect(sent[0]?.draft.files).toEqual([
        { path: `${checkout}/today.png`, mobile: "phone.png" },
        { path: `${checkout}/phone.png` },
      ]);

      expect(
        yield* call("t3_mail", {
          action: "reply",
          mailId,
          body: "Updated.",
          files: [
            { path: "today.png", name: "home.png", mobile: "home-phone.png" },
            { path: "phone.png", name: "home-phone.png" },
          ],
        }),
      ).toMatchObject({ mail: { mailId } });
      expect(replied[0]?.said.files).toEqual([
        { path: `${checkout}/today.png`, name: "home.png", mobile: "home-phone.png" },
        { path: `${checkout}/phone.png`, name: "home-phone.png" },
      ]);
    }),
  );

  it.effect("a phone version that isn't in the message is refused, and nothing goes out", () =>
    Effect.gen(function* () {
      const { sent, replied, call } = yield* harness();
      expect(
        yield* call("t3_mail_send", {
          ...decision,
          files: [{ path: "today.png", mobile: "phone.png" }],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining('names the file "phone.png"'),
      });
      expect(
        yield* call("t3_mail_send", {
          ...decision,
          files: [{ path: "today.png", mobile: "today.png" }],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("names itself"),
      });
      expect(
        yield* call("t3_mail", {
          action: "reply",
          mailId,
          body: "Updated.",
          files: [{ path: "today.png", mobile: "phone.png" }],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining('names the file "phone.png"'),
      });
      expect(sent).toEqual([]);
      expect(replied).toEqual([]);
    }),
  );

  it.effect("a mail and a reply can list Markdown files as documents", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const docs = [{ title: "Rollout plan", file: "rollout.md" }] as const;
      const { checkout, sent, replied, call } = yield* harness({
        outbox: {
          read: () =>
            Effect.succeed({
              ...sentMail,
              messages: [
                {
                  by: "agent",
                  id: MailMessageId.make("6f0d3c1e-3a52-4f0b-9a63-0d5a1c2b7e23"),
                  seq: 1,
                  at: "2026-12-26T10:00:00.000Z",
                  body: "Plans.",
                  documents: docs,
                  files: [],
                },
              ],
            }),
        },
      });
      yield* fs.writeFileString(`${checkout}/plan.md`, "# Plan\n");
      yield* fs.writeFileString(`${checkout}/rollout-v2.md`, "# Rollout\n");

      expect(
        yield* call("t3_mail_send", {
          ...decision,
          files: [{ path: "plan.md" }, { path: "rollout-v2.md", name: "rollout.md" }],
          documents: [
            { title: "Partitioning strategy", file: "plan.md" },
            { title: "Rollout plan", file: "rollout.md" },
          ],
        }),
      ).toMatchObject({ mail: { mailId } });
      expect(sent[0]?.draft.documents).toEqual([
        { title: "Partitioning strategy", file: "plan.md" },
        { title: "Rollout plan", file: "rollout.md" },
      ]);

      expect(
        yield* call("t3_mail", {
          action: "reply",
          mailId,
          body: "Revised plan.",
          files: [{ path: "rollout-v2.md", name: "rollout.md" }],
          documents: docs,
        }),
      ).toMatchObject({ mail: { mailId } });
      expect(replied[0]?.said.documents).toEqual(docs);

      expect(yield* call("t3_mail", { action: "read", mailId })).toMatchObject({
        messages: [{ documents: docs }],
      });
    }),
  );

  it.effect("a document whose file isn't in the message is refused, and nothing goes out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { checkout, sent, replied, call } = yield* harness();
      yield* fs.writeFileString(`${checkout}/plan.md`, "# Plan\n");

      expect(
        yield* call("t3_mail_send", {
          ...decision,
          files: [{ path: "plan.md" }],
          documents: [{ title: "Rollout plan", file: "rollout.md" }],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining('The document "Rollout plan" names the file "rollout.md"'),
      });
      expect(
        yield* call("t3_mail_send", {
          ...decision,
          files: [{ path: "plan.md" }],
          documents: [{ title: "Partitioning strategy", file: "docs/plan.md" }],
        }),
      ).toMatchObject({
        message: expect.stringContaining(
          '{"path":"docs/plan.md"}, and only its name here: "plan.md"',
        ),
      });
      expect(
        yield* call("t3_mail", {
          action: "reply",
          mailId,
          body: "Revised plan.",
          documents: [{ title: "Rollout plan", file: "rollout.md" }],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining('The document "Rollout plan" names the file "rollout.md"'),
      });
      expect(sent).toEqual([]);
      expect(replied).toEqual([]);
    }),
  );

  it.effect("cards, question icons and cards, and HTML files pass through and validate", () =>
    Effect.gen(function* () {
      const { checkout, sent, replied, call } = yield* harness();
      const cards = {
        checks: {
          title: "14 contract checks",
          preview: {
            show: "bullets" as const,
            bullets: ["14 passed, 0 failed."],
            badge: "14 / 14 passed",
          },
          full: {
            preset: "results" as const,
            rows: [{ id: "retry", title: "Webhook retries", state: "passed" as const }],
          },
        },
        diagram: {
          title: "Flow diagram",
          preview: { show: "drawing" as const, html: "flow.html" },
          full: { preset: "html" as const, file: "flow.html" },
        },
      };
      const files = [
        { path: "today.png" },
        {
          html: '<div data-comment="header">Flow</div>',
          name: "flow.html",
          title: "Flow diagram",
          height: 320,
        },
      ];
      expect(
        yield* call("t3_mail_send", {
          ...decision,
          body: "See [14 contract checks](card:checks) and [Flow diagram](card:diagram).",
          cards,
          files,
          questions: [
            {
              id: "cert",
              header: "Cert",
              question: "Renew cert?",
              card: "checks",
              icon: { logo: "cloudflare.com" },
              options: [{ label: "Yes" }, { label: "No" }],
            },
            {
              id: "shot",
              header: "Shot",
              question: "Ship the screenshot?",
              icon: { picture: "today.png" },
              options: [{ label: "Yes" }, { label: "No" }],
            },
          ],
        }),
      ).toMatchObject({ mail: { mailId } });
      expect(sent[0]?.draft).toMatchObject({
        cards,
        files: [
          { path: `${checkout}/today.png` },
          {
            html: '<div data-comment="header">Flow</div>',
            name: "flow.html",
            title: "Flow diagram",
            height: 320,
          },
        ],
        questions: [
          { id: "cert", card: "checks", icon: { logo: "cloudflare.com" } },
          { id: "shot", icon: { picture: "today.png" } },
        ],
      });

      expect(
        yield* call("t3_mail", {
          action: "reply",
          mailId,
          body: "Updated [diagram](card:diagram).",
          cards: { diagram: cards.diagram },
          files: [files[1]!],
        }),
      ).toMatchObject({ mail: { mailId } });
      expect(replied[0]?.said).toMatchObject({
        cards: { diagram: cards.diagram },
        files: [
          {
            html: '<div data-comment="header">Flow</div>',
            name: "flow.html",
            title: "Flow diagram",
            height: 320,
          },
        ],
      });

      expect(
        yield* call("t3_mail_send", {
          ...decision,
          questions: [
            {
              id: "lost",
              header: "Lost",
              question: "Lost card?",
              card: "missing",
              options: [{ label: "Yes" }],
            },
          ],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining('names the card "missing"'),
      });
      expect(
        yield* call("t3_mail_send", {
          ...decision,
          cards: { diagram: cards.diagram },
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining('names the file "flow.html"'),
      });
      expect(sent).toHaveLength(1);
      expect(replied).toHaveLength(1);
    }),
  );
  it.effect(
    "only full access sends a file from outside the checkout, and none sends T3's own",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const supervised = yield* harness({ runtimeMode: "approval-required" });
        yield* fs.link(supervised.outside, `${supervised.checkout}/hard.png`);
        for (const path of [
          "../outside.png",
          supervised.outside,
          "linked.png",
          "hard.png",
          "missing.png",
        ]) {
          expect(
            yield* supervised.call("t3_mail_send", { ...decision, files: [{ path }] }),
          ).toMatchObject({ code: "capability_denied" });
        }
        expect(supervised.sent).toEqual([]);
        yield* supervised.call("t3_mail_send", { ...decision, files: [{ path: "today.png" }] });
        expect(supervised.sent).toHaveLength(1);

        const full = yield* harness();
        yield* full.call("t3_mail_send", { ...decision, files: [{ path: "linked.png" }] });
        expect(full.sent[0]?.draft.files).toEqual([{ path: full.outside, name: "linked.png" }]);
        const secret = `${full.secretsDir}/key`;
        yield* fs.makeDirectory(full.secretsDir, { recursive: true });
        yield* fs.writeFileString(secret, "secret");
        expect(
          yield* full.call("t3_mail_send", { ...decision, files: [{ path: secret }] }),
        ).toMatchObject({ code: "capability_denied" });
        expect(full.sent).toHaveLength(1);
      }),
  );

  it.effect("a retry is the same draft after a thread is renamed", () =>
    Effect.gen(function* () {
      let title = "New thread";
      const { sent, call } = yield* harness({ title: () => title });
      const update = {
        ...decision,
        kind: "update",
        userAskedIn: {},
        about: [{ threadId: otherThreadId }],
        clientRequestId: "mail-1",
      } as const;
      yield* call("t3_mail_send", update);
      title = "Orders move to partitions";
      yield* call("t3_mail_send", update);
      expect(sent[1]).toEqual(sent[0]);
    }),
  );

  it.effect("a file that can't be sent is named as the agent named it", () =>
    Effect.gen(function* () {
      const { checkout, outside, call } = yield* harness({
        outbox: {
          send: ({ draft }) =>
            Effect.fail(
              new MailOutbox.MailFileUnreadableError({
                path: draft.files?.flatMap((file) => ("path" in file ? [file.path] : []))[1] ?? "",
              }),
            ),
        },
      });
      const files = [{ path: "today.png" }, { path: "linked.png" }];
      const failed = yield* call("t3_mail_send", { ...decision, files });
      expect(failed).toMatchObject({ message: expect.stringContaining("`linked.png`") });
      expect(JSON.stringify(failed)).not.toContain(outside);
      expect(
        yield* call("t3_mail_send", { ...decision, files: [{ path: checkout }] }),
      ).toMatchObject({ code: "invalid_request", message: expect.stringContaining("no file") });
    }),
  );

  it.effect("a sandbox's mail takes its files from the sandbox, and its words as written", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const carried: Array<{ readonly path: string; readonly text: string }> = [];
      const carry = (files: MailDraft["files"]) =>
        Effect.forEach(files ?? [], (file) =>
          "path" in file
            ? Effect.map(fs.readFileString(file.path), (text) =>
                carried.push({ path: file.path, text }),
              )
            : Effect.void,
        ).pipe(Effect.orDie, Effect.as(sentMail));
      let sandboxFile: Effect.Effect<Uint8Array, ComputeFailure> = Effect.succeed(
        new TextEncoder().encode("the sandbox's"),
      );
      const { call, stateDir } = yield* harness({
        sandboxFile: () => sandboxFile,
        outbox: {
          send: ({ draft }) => {
            expect(draft.body).toBe("Publish the post");
            expect(draft.files).toMatchObject([{ name: "today.png" }]);
            return carry(draft.files);
          },
          reply: ({ said }) => carry(said.files),
        },
      });
      const elsewhere = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      yield* fs.symlink(elsewhere, `${stateDir}/mail-from-sandbox`);
      const mail = { ...decision, body: "Publish the post", files: [{ path: "today.png" }] };
      yield* call("t3_mail_send", mail);
      yield* call("t3_mail_send", mail);
      yield* call("t3_mail", { action: "reply", mailId, body: "Done", files: mail.files });
      expect(carried.map(({ text }) => text)).toEqual(Array(3).fill("the sandbox's"));
      expect(new Set(carried.map(({ path }) => path)).size).toBe(1);
      expect(carried[0]?.path.startsWith(elsewhere)).toBe(true);
      expect(yield* fs.readDirectory(`${stateDir}/mail-from-sandbox`)).toEqual([]);

      for (const [refused, reason] of [
        [failure("unavailable"), "couldn't be read from the sandbox"],
        [failure("not_found"), "no file"],
        [failure("denied", "roots"), "may not leave"],
        [failure("denied", "saved_value"), "saved for this project"],
        [failure("invalid_request", "quota"), "over 64 MB"],
      ] as const) {
        sandboxFile = refused;
        expect(yield* call("t3_mail_send", mail)).toMatchObject({
          message: expect.stringContaining(reason),
        });
      }
      expect(carried).toHaveLength(3);
    }),
  );

  it.effect("a server's start clears the copies of a sandbox's files that a killed one left", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* harness({ copyLeftByKilledServer: "the sandbox's" });
      expect(yield* fs.exists(`${stateDir}/mail-from-sandbox`)).toBe(false);
    }),
  );

  it.effect("an outside client mails as itself; a linked machine and a read-only one can't", () =>
    Effect.gen(function* () {
      const outside = yield* harness({ client: outsideClient });
      yield* outside.call("t3_mail_send", decision);
      expect(outside.sent[0]?.caller).toEqual({
        origin: "external",
        sessionId: outsideClient.sessionId,
        client: "Laptop agent",
      });

      const linked = yield* harness({ client: { ...outsideClient, linked: true } });
      const readOnly = yield* harness({ client: { ...outsideClient, access: "read-only" } });
      for (const { call, sent } of [linked, readOnly]) {
        expect(yield* call("t3_mail_send", decision)).toMatchObject({ code: "capability_denied" });
        expect(yield* call("t3_mail", { action: "withdraw", mailId })).toMatchObject({
          code: "capability_denied",
        });
        expect(sent).toEqual([]);
      }
      expect(yield* linked.call("t3_mail", { action: "list" })).toMatchObject({
        code: "capability_denied",
      });
    }),
  );

  it.effect(
    "a reply writes back in the mail and keeps apart what is left out and what is gone",
    () =>
      Effect.gen(function* () {
        const { replied, call } = yield* harness();
        expect(yield* call("t3_mail", { action: "reply", mailId })).toMatchObject({
          message: expect.stringContaining("`body`"),
        });
        yield* call("t3_mail", { action: "reply", mailId, body: "Done.", questions: [] });
        expect(replied).toEqual([
          {
            caller: { origin: "internal", threadId },
            mailId,
            said: { body: "Done.", questions: [] },
            waitForMailbox: true,
          },
        ]);
      }),
  );

  it.effect("read numbers the agent's messages, which the user's comments point to", () =>
    Effect.gen(function* () {
      const at = "2026-12-26T10:00:00.000Z";
      const said = { by: "agent", at, body: "Look", files: [] } as const;
      const { call } = yield* harness({
        outbox: {
          read: () =>
            Effect.succeed({
              ...sentMail,
              messages: [
                { ...said, id: MailMessageId.make("6f0d3c1e-3a52-4f0b-9a63-0d5a1c2b7e21"), seq: 1 },
                {
                  ...said,
                  id: MailMessageId.make("6f0d3c1e-3a52-4f0b-9a63-0d5a1c2b7e22"),
                  seq: null,
                },
              ],
            }),
        },
      });
      expect(yield* call("t3_mail", { action: "read", mailId })).toMatchObject({
        messages: [{ seq: 1 }, { seq: null }],
      });
    }),
  );

  it.effect("list and read ask for the caller's own mail, and a refusal keeps its words", () =>
    Effect.gen(function* () {
      const { asked, call } = yield* harness({
        outbox: {
          read: ({ mailId }) => Effect.fail(new MailNotFoundError({ mailId })),
          withdraw: ({ mailId }) =>
            Effect.fail(new MailAlreadyClosedError({ mailId, outcome: "done" })),
        },
      });
      expect(yield* call("t3_mail", { action: "list" })).toMatchObject({
        mails: [{ title: sentMail.title }, { title: "Older" }],
      });
      expect(asked).toEqual([{ origin: "internal", threadId }]);
      expect(yield* call("t3_mail", { action: "read" })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("`mailId`"),
      });
      expect(yield* call("t3_mail", { action: "read", mailId })).toMatchObject({
        message: "This mail isn't here.",
      });
      expect(yield* call("t3_mail", { action: "withdraw", mailId })).toMatchObject({
        message: "This mail is already closed (done).",
      });

      const withdrawn: Array<unknown> = [];
      const own = yield* harness({
        outbox: { withdraw: (input) => Effect.sync(() => (withdrawn.push(input), sentMail)) },
      });
      const reason = "The check passed on its own.";
      yield* own.call("t3_mail", { action: "withdraw", mailId, reason });
      expect(withdrawn).toEqual([{ caller: { origin: "internal", threadId }, mailId, reason }]);

      const closed: Array<unknown> = [];
      const closing = yield* harness({
        outbox: {
          done: (input) =>
            Effect.sync(() => {
              closed.push(input);
              return { ...sentMail, status: { state: "answered" } };
            }),
        },
      });
      expect(yield* closing.call("t3_mail", { action: "done", mailId })).toMatchObject({
        mail: { mailId, status: { state: "answered" } },
        next: expect.stringContaining("Closed."),
      });
      expect(closed).toEqual([{ caller: { origin: "internal", threadId }, mailId }]);

      const queuedClose = yield* harness({
        outbox: {
          done: () =>
            Effect.succeed({ ...sentMail, status: { state: "queued", stuck: "unreachable" } }),
        },
      });
      expect(yield* queuedClose.call("t3_mail", { action: "done", mailId })).toMatchObject({
        mail: { mailId, status: { state: "queued", stuck: "unreachable" } },
        next: expect.stringContaining("Queued here."),
      });

      const refusedClose = yield* harness({
        outbox: {
          done: ({ mailId: id }) =>
            Effect.fail(
              new MailOutbox.MailDoneRefusedError({
                mailId: id,
                problem: "The user has an unsent draft in this mail.",
              }),
            ),
        },
      });
      expect(yield* refusedClose.call("t3_mail", { action: "done", mailId })).toMatchObject({
        code: "invalid_request",
        message: "The user has an unsent draft in this mail.",
      });
      expect(yield* refusedClose.call("t3_mail", { action: "done" })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("`mailId`"),
      });

      const deleted = yield* harness({ deleted: true });
      for (const args of [{ action: "list" }, { action: "read", mailId }] as const) {
        expect(yield* deleted.call("t3_mail", args)).toMatchObject({ code: "thread_not_found" });
      }
    }),
  );

  it.effect("only the side chat of a mail screens, and returns it only with the user's words", () =>
    Effect.gen(function* () {
      const by = screenerChatOf(mailId);
      const { call, decided } = yield* harness({ as: by });
      const userWords = "Every door is blue.";
      const saidIn = { threadId: otherThreadId, messageId: MessageId.make("message:doors") };
      const note = "It asks for a door's colour.";
      const there = EnvironmentId.make("environment:there");
      expect(
        yield* call("t3_mail_screen", { action: "return", note: "They'd want it blue." }),
      ).toMatchObject({ code: "invalid_request" });
      yield* call("t3_mail_screen", { action: "return", userWords, saidIn, note });
      yield* call("t3_mail_screen", {
        action: "return",
        userWords,
        saidIn: { ...saidIn, environmentId: there },
      });
      yield* call("t3_mail_screen", { action: "admit" });
      expect(decided).toEqual([
        {
          by,
          mailId,
          verdict: { action: "return", userWords, saidIn: { ...saidIn, environmentId }, note },
        },
        {
          by,
          mailId,
          verdict: { action: "return", userWords, saidIn: { ...saidIn, environmentId: there } },
        },
        { by, mailId, verdict: { action: "admit" } },
      ]);

      const bundle = { title: "Meals", message: "Three small ones" };
      expect(
        yield* call("t3_mail_screen", { action: "bundle", with: [otherMailId] }),
      ).toMatchObject({ code: "invalid_request" });
      yield* call("t3_mail_screen", { action: "bundle", with: [otherMailId], ...bundle });
      expect(decided.at(-1)?.verdict).toEqual({
        action: "bundle",
        mailIds: [otherMailId],
        ...bundle,
      });

      const question = {
        header: "Doors",
        question: "May I return every mail about a door's colour?",
        options: [{ label: "Yes" }, { label: "No" }],
      };
      yield* call("t3_mail_screen", { action: "admit", question });
      expect(decided.at(-1)?.verdict).toEqual({ action: "admit", question });
      const decidedBefore = decided.length;
      for (const verdict of [
        { action: "bundle", with: [otherMailId], ...bundle },
        { action: "return", userWords, saidIn },
      ] as const) {
        expect(yield* call("t3_mail_screen", { ...verdict, question })).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("`admit`"),
        });
      }
      expect(decided).toHaveLength(decidedBefore);

      const elsewhere = yield* harness();
      expect(yield* elsewhere.call("t3_mail_screen", { action: "admit" })).toMatchObject({
        code: "capability_denied",
      });
      expect(elsewhere.decided).toEqual([]);
    }),
  );
});
