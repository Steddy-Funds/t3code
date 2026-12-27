import {
  type EnvironmentId,
  MailAnswersRequest,
  MailAnswersResponse,
  MailDeliverRequest,
  MailDeliverResponse,
  MailDoneRequest,
  MailDoneResponse,
  MailFileProgress,
  type MailKey,
  MailRouteRefusal,
  type MailStuck,
  MailUserWordsRequest,
  MailUserWordsResponse,
  MailWithdrawRequest,
  MailWithdrawResponse,
  MailWriteBackRequest,
  MailWriteBackResponse,
  PEER_LINK_MAIL_ANSWERS_ROUTE,
  PEER_LINK_MAIL_DONE_ROUTE,
  PEER_LINK_MAIL_FILE_ROUTE,
  PEER_LINK_MAIL_KEY_HEADER,
  PEER_LINK_MAIL_MESSAGES_ROUTE,
  PEER_LINK_MAIL_SCHEDULED_REPLIES_ROUTE,
  PEER_LINK_MAIL_ROUTE,
  PEER_LINK_MAIL_USER_WORDS_ROUTE,
  PEER_LINK_MAIL_WITHDRAW_ROUTE,
  type PeerLinkError,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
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

    const send = Effect.fn("mailLinkCarrier.send")(function* <Body>(
      request: HttpClientRequest.HttpClientRequest,
      bodyOf: (
        response: HttpClientResponse.HttpClientResponse,
      ) => Effect.Effect<Body, HttpClientError.HttpClientError>,
      timeout: Duration.Duration,
    ) {
      if (links.disabled !== undefined) return yield* away("link_missing");
      const { url, token, capabilities } = yield* links
        .resolve(mailbox)
        .pipe(Effect.mapError((error) => away(reasonOf(error), error)));
      if (capabilities.mailbox !== true) return yield* away("mailbox_too_old");
      const { status, headers, body, refusal } = yield* httpClient
        .execute(
          request.pipe(HttpClientRequest.prependUrl(url), HttpClientRequest.bearerToken(token)),
        )
        .pipe(
          Effect.flatMap(
            Effect.fnUntraced(function* (response) {
              const { status, headers } = response;
              if (status === 200 || status === 206) {
                return { status, headers, body: Option.some(yield* bodyOf(response)) };
              }
              const said = yield* Effect.option(response.json);
              const refusal = Option.flatMap(said, decodeRefusal);
              return { status, headers, body: Option.none<Body>(), refusal };
            }),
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
      if (Option.isSome(body)) return body.value;
      if (refusal !== undefined && Option.isSome(refusal)) {
        const { refused } = refusal.value;
        if (refused === "link_read_only") return yield* away("link_read_only");
        if (refused === "not_a_link") return yield* away("link_refused");
        if (refused === "not_available") return yield* away("unreachable");
        return yield* new MailRefusedError(refusal.value);
      }
      if (status === 401 || status === 403) return yield* away("link_refused");
      return yield* away(status === 404 ? "mailbox_too_old" : "unreachable");
    });

    const ask = Effect.fn("mailLinkCarrier.ask")(function* <Response>(
      request: HttpClientRequest.HttpClientRequest,
      decode: (body: unknown) => Effect.Effect<Response, Schema.SchemaError>,
      timeout: Duration.Duration,
    ) {
      const body = yield* send(request, ({ json }) => Effect.option(json), timeout);
      if (Option.isNone(body)) return yield* away("unreachable");
      return yield* decode(body.value).pipe(Effect.mapError(() => away("mailbox_too_old")));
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
      writeBack: (input) =>
        post(
          input.message.deliverAt === undefined
            ? PEER_LINK_MAIL_MESSAGES_ROUTE
            : PEER_LINK_MAIL_SCHEDULED_REPLIES_ROUTE,
          MailWriteBackRequest,
          Schema.decodeUnknownEffect(MailWriteBackResponse),
        )(input),
      answers: (input) =>
        answers(input, Duration.sum(REQUEST_TIMEOUT, Duration.seconds(input.waitSeconds))),
      withdraw: post(
        PEER_LINK_MAIL_WITHDRAW_ROUTE,
        MailWithdrawRequest,
        Schema.decodeUnknownEffect(MailWithdrawResponse),
      ),
      done: post(
        PEER_LINK_MAIL_DONE_ROUTE,
        MailDoneRequest,
        Schema.decodeUnknownEffect(MailDoneResponse),
      ),
      userWords: post(
        PEER_LINK_MAIL_USER_WORDS_ROUTE,
        MailUserWordsRequest,
        Schema.decodeUnknownEffect(MailUserWordsResponse),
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
      fetchFile: Effect.fn("mailLinkCarrier.fetchFile")(function* ({
        mailId,
        key,
        sha256,
        bytes,
        path,
      }) {
        const onDisk = <A>(work: Effect.Effect<A, PlatformError.PlatformError>) =>
          work.pipe(Effect.mapError((cause) => away("unreachable", cause)));
        let have = yield* fileSystem.stat(path).pipe(
          Effect.map(({ size }) => Number(size)),
          Effect.orElseSucceed(() => 0),
        );
        if (have > bytes) {
          yield* fileSystem.remove(path).pipe(onDisk);
          have = 0;
        }
        if (bytes === 0) yield* fileSystem.writeFile(path, new Uint8Array()).pipe(onDisk);
        while (have < bytes) {
          const last = Math.min(have + FILE_CHUNK_BYTES, bytes) - 1;
          const piece = yield* send(
            HttpClientRequest.get(mailFileRouteOf(sha256)).pipe(
              HttpClientRequest.setUrlParams({ mailId }),
              HttpClientRequest.setHeader("range", `bytes=${have}-${last}`),
              withKey(key),
            ),
            ({ arrayBuffer }) => arrayBuffer,
            FILE_TIMEOUT,
          );
          if (piece.byteLength === 0 || have + piece.byteLength > bytes) {
            return yield* away("unreachable", new Error("The file came in pieces that don't fit."));
          }
          yield* fileSystem.writeFile(path, new Uint8Array(piece), { flag: "a" }).pipe(onDisk);
          have += piece.byteLength;
        }
      }),
    };
  };
});

const withKey = (key: MailKey) =>
  HttpClientRequest.setHeader(PEER_LINK_MAIL_KEY_HEADER, Redacted.value(key));
