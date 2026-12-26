import { assert, it } from "@effect/vitest";
import { AuthSessionId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
} from "../mailbox/Mailbox.testkit.ts";
import * as MailPush from "../mailbox/MailPush.ts";
import { mailboxHandlers } from "./mailbox.ts";

const missingMailId = mailIdOf("missing");
const otherMailId = mailIdOf("other");

it.layer(layerMachine)("mailboxHandlers", (it) => {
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
        const handlers = yield* mailboxHandlers({
          sessionId: AuthSessionId.make("session-1"),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(Mailbox.Mailbox, mailbox),
              MailPush.layer,
              Layer.succeed(
                LogoIcons.LogoIcons,
                LogoIcons.LogoIcons.of({
                  logoFor: (domain) =>
                    Effect.sync(() => {
                      fetched.push(domain);
                      return domain.toLowerCase() === "cloudflare.com"
                        ? "data:image/png;base64,AA=="
                        : undefined;
                    }),
                }),
              ),
            ),
          ),
        );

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
