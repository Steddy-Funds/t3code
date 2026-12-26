import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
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
) =>
  mailboxHandlers({ sessionId: AuthSessionId.make("session-1") }).pipe(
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

it.layer(layerMachine)("mailboxHandlers", (it) => {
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
