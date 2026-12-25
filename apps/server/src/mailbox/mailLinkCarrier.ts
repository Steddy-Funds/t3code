import {
  type EnvironmentId,
  MailAnswersRequest,
  MailAnswersResponse,
  MailDeliverRequest,
  MailDeliverResponse,
  MailFileProgress,
  type MailKey,
  MailRouteRefusal,
  type MailStuck,
  MailWithdrawRequest,
  MailWithdrawResponse,
  MailWriteBackRequest,
  MailWriteBackResponse,
  PEER_LINK_MAIL_ANSWERS_ROUTE,
  PEER_LINK_MAIL_FILE_ROUTE,
  PEER_LINK_MAIL_KEY_HEADER,
  PEER_LINK_MAIL_MESSAGES_ROUTE,
  PEER_LINK_MAIL_ROUTE,
  PEER_LINK_MAIL_WITHDRAW_ROUTE,
  type PeerLinkError,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { type MailCarrier, MailboxAwayError, MailRefusedError } from "./mailCarrier.ts";

const FILE_CHUNK_BYTES = 8 * 1024 * 1024;
const FILE_TIMEOUT = Duration.minutes(5);
const REQUEST_TIMEOUT = Duration.seconds(30);

const decodeRefusal = Schema.decodeUnknownOption(MailRouteRefusal);

const reasonOf = ({ reason }: PeerLinkError): MailStuck["reason"] => {
  switch (reason) {
    case "unknown_link":
    case "disabled":
      return "link_missing";
    case "expired":
    case "pairing_rejected":
      return "link_refused";
    case "incompatible":
      return "mailbox_too_old";
    default:
      return "unreachable";
  }
};

export const mailFileRouteOf = (sha256: string) =>
  PEER_LINK_MAIL_FILE_ROUTE.replace(":sha256", sha256);

export const linkCarriers = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;

  return (mailbox: EnvironmentId): MailCarrier => {
    const away = (reason: MailStuck["reason"], cause?: unknown) =>
      new MailboxAwayError({ mailbox, reason, ...(cause === undefined ? {} : { cause }) });

    const ask = Effect.fn("mailLinkCarrier.ask")(function* <Response>(
      request: HttpClientRequest.HttpClientRequest,
      decode: (body: unknown) => Effect.Effect<Response, Schema.SchemaError>,
      timeout: Duration.Duration,
    ) {
      if (links.disabled !== undefined) return yield* away("link_missing");
      const { url, token, capabilities } = yield* links
        .resolve(mailbox)
        .pipe(Effect.mapError((error) => away(reasonOf(error), error)));
      if (capabilities.mailbox !== true) return yield* away("mailbox_too_old");
      const { status, headers, body } = yield* httpClient
        .execute(
          request.pipe(HttpClientRequest.prependUrl(url), HttpClientRequest.bearerToken(token)),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.json.pipe(
              Effect.option,
              Effect.map((body) => ({ status: response.status, headers: response.headers, body })),
            ),
          ),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.timeout(timeout),
          Effect.mapError((cause) => away("unreachable", cause)),
          Effect.tapError(() => links.recordOutcome(mailbox, { error: "It did not answer." })),
        );
      yield* links.recordOutcome(mailbox, { error: null });
      const renewed = Option.flatMap(
        Option.fromNullishOr(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
        DateTime.make,
      );
      if (Option.isSome(renewed)) yield* links.recordExpiry(mailbox, renewed.value);
      if (status === 200 && Option.isSome(body)) {
        return yield* decode(body.value).pipe(Effect.mapError(() => away("mailbox_too_old")));
      }
      const refusal = Option.flatMap(body, decodeRefusal);
      if (Option.isSome(refusal)) {
        const { refused } = refusal.value;
        if (refused === "link_read_only") return yield* away("link_read_only");
        if (refused === "not_a_link") return yield* away("link_refused");
        if (refused === "not_available") return yield* away("unreachable");
        return yield* new MailRefusedError(refusal.value);
      }
      if (status === 401 || status === 403) return yield* away("link_refused");
      return yield* away(status === 404 ? "mailbox_too_old" : "unreachable");
    });

    const post =
      <Request extends Schema.Codec<unknown, unknown>, Response>(
        route: string,
        encode: Request,
        decode: (body: unknown) => Effect.Effect<Response, Schema.SchemaError>,
      ) =>
      (input: Request["Type"], timeout = REQUEST_TIMEOUT) =>
        HttpClientRequest.post(route).pipe(
          HttpClientRequest.schemaBodyJson(encode)(input),
          Effect.tapError(({ _tag }) =>
            Effect.logWarning("a mail can't be put in a request", _tag),
          ),
          Effect.mapError(() => new MailRefusedError({ refused: "invalid_mail" })),
          Effect.flatMap((request) => ask(request, decode, timeout)),
        );

    const answers = post(
      PEER_LINK_MAIL_ANSWERS_ROUTE,
      MailAnswersRequest,
      Schema.decodeUnknownEffect(MailAnswersResponse),
    );

    return {
      deliver: post(
        PEER_LINK_MAIL_ROUTE,
        MailDeliverRequest,
        Schema.decodeUnknownEffect(MailDeliverResponse),
      ),
      writeBack: post(
        PEER_LINK_MAIL_MESSAGES_ROUTE,
        MailWriteBackRequest,
        Schema.decodeUnknownEffect(MailWriteBackResponse),
      ),
      answers: (input) =>
        answers(input, Duration.sum(REQUEST_TIMEOUT, Duration.seconds(input.waitSeconds))),
      withdraw: post(
        PEER_LINK_MAIL_WITHDRAW_ROUTE,
        MailWithdrawRequest,
        Schema.decodeUnknownEffect(MailWithdrawResponse),
      ),
      sendFile: Effect.fn("mailLinkCarrier.sendFile")(function* ({
        mailId,
        key,
        sha256,
        path,
        offset,
      }) {
        const chunk = yield* fileSystem
          .stream(path, { offset, bytesToRead: FILE_CHUNK_BYTES })
          .pipe(
            Stream.runCollect,
            Effect.tapError((error) => Effect.logWarning("a mail's file can't be read", { error })),
            Effect.mapError(() => new MailRefusedError({ refused: "file_not_found" })),
          );
        return yield* ask(
          HttpClientRequest.put(mailFileRouteOf(sha256)).pipe(
            HttpClientRequest.setUrlParams({ mailId, offset }),
            withKey(key),
            HttpClientRequest.bodyUint8Array(Buffer.concat(chunk)),
          ),
          Schema.decodeUnknownEffect(MailFileProgress),
          FILE_TIMEOUT,
        );
      }),
    };
  };
});

const withKey = (key: MailKey) =>
  HttpClientRequest.setHeader(PEER_LINK_MAIL_KEY_HEADER, Redacted.value(key));
