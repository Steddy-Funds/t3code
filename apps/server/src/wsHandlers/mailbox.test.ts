import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthSettingsWriteScope,
  MailDesktopPresence,
  MailNotifications,
  type AuthEnvironmentScope,
  type MailSaveDraftResult,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import * as LogoIcons from "../LogoIcons.ts";
import * as Mailbox from "../mailbox/Mailbox.ts";
import {
  at,
  envelopeOf,
  key,
  layerMachine,
  mailId,
  mailIdOf,
  messageIdOf,
  overLink,
  setTime,
  startMailbox,
  untilMailIs,
  words,
} from "../mailbox/Mailbox.testkit.ts";
import * as MailPush from "../mailbox/MailPush.ts";
import { mailboxHandlers } from "./mailbox.ts";

const missingMailId = mailIdOf("missing");
const otherMailId = mailIdOf("other");

const handlersOf = (
  mailbox: Mailbox.Mailbox["Service"],
  logoFor: (domain: string) => string | undefined = () => undefined,
  scopes: ReadonlyArray<AuthEnvironmentScope> = [],
) =>
  mailboxHandlers({ sessionId: AuthSessionId.make("session-1"), scopes }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(Mailbox.Mailbox, mailbox),
        MailPush.layer,
        Layer.succeed(
          LogoIcons.LogoIcons,
          LogoIcons.LogoIcons.of({ logoFor: (domain) => Effect.sync(() => logoFor(domain)) }),
        ),
      ),
    ),
  );

const saveDraftRpc = WsRpcGroup.requests.get(WS_METHODS.mailboxSaveDraft)!;
const saveDraftWire = Schema.toCodecJson(Rpc.exitSchema(saveDraftRpc));
const oldSaveDraftRpc = Rpc.make(WS_METHODS.mailboxSaveDraft, {});
const oldSaveDraftWire = Schema.toCodecJson(Rpc.exitSchema(oldSaveDraftRpc));

const beforePresence = Schema.Struct({ id: Schema.String, active: Schema.Boolean });
const beforeList = Schema.Struct({
  hasApnsKey: Schema.Boolean,
  devices: Schema.Array(
    Schema.Struct({
      ...beforePresence.fields,
      name: Schema.String,
      enabled: Schema.Boolean,
      kind: Schema.Literal("desktop"),
    }),
  ),
});
const decodePresence = Schema.decodeEffect(MailDesktopPresence);
const decodeOldPresence = Schema.decodeEffect(beforePresence);
const decodeNotifications = Schema.decodeEffect(MailNotifications);
const decodeOldList = Schema.decodeEffect(beforeList);

it.layer(layerMachine)("mailboxHandlers", (it) => {
  it.effect("accepts presence and device lists across the addition of desktop receipts", () =>
    Effect.gen(function* () {
      const previous = { id: otherMailId, active: true };
      const previousList = {
        hasApnsKey: false,
        devices: [{ ...previous, kind: "desktop" as const, name: "Office", enabled: true }],
      };
      const presence = {
        ...previous,
        shown: [1],
        unable: [2],
        alertsBlocked: true,
        focused: true,
      };
      const list = {
        ...previousList,
        devices: previousList.devices.map((device) => ({
          ...device,
          connected: true,
          alertsBlocked: true,
        })),
        desktopNotices: [{ deviceId: previous.id, mailId, eventId: 1 }],
      };
      assert.deepStrictEqual(yield* decodePresence(previous), previous);
      assert.deepStrictEqual(yield* decodePresence(presence), presence);
      assert.deepStrictEqual(yield* decodeOldPresence(presence), previous);
      assert.deepStrictEqual(yield* decodeNotifications(previousList), previousList);
      assert.deepStrictEqual(yield* decodeNotifications(list), list);
      assert.deepStrictEqual(yield* decodeOldList(list), previousList);
    }),
  );

  it.effect(
    "uses only the socket session and its permissions to register and release a desktop",
    () =>
      Effect.gen(function* () {
        const { mailbox } = yield* startMailbox;
        const input = { id: otherMailId, name: "Office", kind: "desktop" as const, active: true };
        const sockets = new Set<symbol>();
        const permissions: boolean[] = [];
        const observed: Mailbox.Mailbox["Service"] = {
          ...mailbox,
          devices: {
            ...mailbox.devices,
            register: (id, _, connection) =>
              Effect.sync(() => {
                assert.strictEqual(id, "session-1");
                assert.isDefined(connection?.socket);
                sockets.add(connection!.socket!);
                permissions.push(!!connection?.canManage);
              }),
            presence: (id, _, socket) =>
              Effect.sync(() => {
                assert.strictEqual(id, "session-1");
                assert.isTrue(sockets.has(socket!));
              }),
            disconnect: (socket) =>
              Effect.sync(() => {
                assert.isTrue(sockets.delete(socket));
              }),
          },
        };
        for (const scopes of [[], [AuthSettingsWriteScope]] as const) {
          yield* Effect.gen(function* () {
            const handlers = yield* handlersOf(observed, undefined, scopes);
            yield* handlers[WS_METHODS.mailboxRegisterDevice](input);
            yield* handlers[WS_METHODS.mailboxDesktopPresence](input);
            assert.strictEqual(sockets.size, 1);
          }).pipe(Effect.scoped);
          assert.strictEqual(sockets.size, 0);
        }
        assert.deepStrictEqual(permissions, [false, true]);
      }),
  );

  it.effect("mailbox.saveDraft answers a page from before its result with nothing", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const { mailbox, arrivals } = yield* startMailbox;
      const id = mailIdOf("drafted");
      yield* arrivals.deliver({ envelope: envelopeOf(id), key, arrivedOver: overLink });
      yield* untilMailIs(mailbox, "open", id);
      const saveDraft = (yield* handlersOf(mailbox))[WS_METHODS.mailboxSaveDraft];
      const send = (result: MailSaveDraftResult | undefined) =>
        Schema.encodeEffect(saveDraftWire)(Exit.succeed(result));

      const input = { mailId: id, newest: 1, reply: words("from a page of last week") };
      const toOldPage = yield* send(yield* saveDraft(input));
      const readByOld = yield* Schema.decodeEffect(oldSaveDraftWire)(toOldPage);
      assert.deepStrictEqual(readByOld, Exit.void);

      const { draft } = yield* mailbox.get({ mailId: id });
      const toNewPage = yield* send(yield* saveDraft({ ...input, basedOn: null }));
      const readByNew = yield* Schema.decodeEffect(saveDraftWire)(toNewPage);
      assert.deepStrictEqual(readByNew, Exit.succeed({ outcome: "newer_draft", draft }));
    }),
  );

  it.effect(
    "mailbox.logo fetches only domains named by the mail's questions and hides missing mails",
    () =>
      Effect.gen(function* () {
        yield* setTime("10:00:00");
        const { mailbox, arrivals } = yield* startMailbox;
        yield* arrivals.deliver({
          envelope: envelopeOf(mailId, {
            questions: [
              {
                id: "cert",
                header: "Cert",
                question: "Renew dev TLS cert?",
                icon: { logo: "cloudflare.com" },
                options: [{ label: "Yes" }, { label: "No" }],
              },
            ],
          }),
          key,
          arrivedOver: overLink,
        });
        yield* arrivals.deliver({
          envelope: envelopeOf(otherMailId, {
            questions: [
              {
                id: "issue",
                header: "Issue",
                question: "Close the issue?",
                icon: { logo: "linear.app" },
                options: [{ label: "Yes" }, { label: "No" }],
              },
            ],
          }),
          key,
          arrivedOver: overLink,
        });
        yield* untilMailIs(mailbox, "open", mailId);
        yield* untilMailIs(mailbox, "open", otherMailId);
        yield* arrivals.writeBack({
          mailId,
          key,
          message: {
            id: messageIdOf("second"),
            at: at("10:05:00"),
            body: "Second ask.",
            questions: [
              {
                id: "dns",
                header: "DNS",
                question: "Update DNS?",
                icon: { logo: "stripe.com" },
                options: [{ label: "Yes" }, { label: "No" }],
              },
            ],
          },
          files: [],
        });

        const fetched: Array<string> = [];
        const handlers = yield* handlersOf(mailbox, (domain) => {
          fetched.push(domain);
          return domain.toLowerCase() === "cloudflare.com"
            ? "data:image/png;base64,AA=="
            : undefined;
        });

        const logo = handlers[WS_METHODS.mailboxLogo];
        assert.deepStrictEqual(yield* logo({ mailId, domain: "Cloudflare.com" }), {
          icon: "data:image/png;base64,AA==",
        });
        assert.deepStrictEqual(yield* logo({ mailId, domain: "stripe.com" }), { icon: null });
        assert.deepStrictEqual(yield* logo({ mailId, domain: "evil.example" }), { icon: null });
        assert.deepStrictEqual(yield* logo({ mailId, domain: "linear.app" }), { icon: null });
        assert.deepStrictEqual(yield* logo({ mailId: missingMailId, domain: "cloudflare.com" }), {
          icon: null,
        });
        assert.deepStrictEqual(yield* logo({ mailId: otherMailId, domain: "linear.app" }), {
          icon: null,
        });
        assert.deepStrictEqual(fetched, ["Cloudflare.com", "stripe.com", "linear.app"]);
      }),
  );
});
