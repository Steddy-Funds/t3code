import {
  MailAnswersRequest,
  MailAnswersResponse,
  MailDeliverRequest,
  MailDeliverResponse,
  MailDoneRequest,
  MailDoneResponse,
  MailFileHash,
  MailFileProgress,
  MailFileQuery,
  MailKey,
  MailReplyFileQuery,
  type MailRouteRefusal,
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
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { assetFileResponse } from "../http.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { LINK_CLIENT_NAME_PREFIX } from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MailArrivals from "./MailArrivals.ts";
import {
  type MailArrivalError,
  type MailRefusal,
  REFUSAL_STATUS,
  refusalOf,
} from "./mailRefusal.ts";
import * as UserWords from "./UserWords.ts";

const MAIL_MAX_BODY_BYTES = 16 * 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" };

export const mailLinkRefusal = ({
  peerLink,
  access,
}: Pick<EnvironmentAuth.McpClientSession, "peerLink" | "access">):
  | MailRouteRefusal["refused"]
  | null => {
  if (!peerLink) return "not_a_link";
  return access === "read-only" ? "link_read_only" : null;
};

const denied = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

const refuse = (refusal: MailRefusal) =>
  HttpServerResponse.jsonUnsafe(refusal, {
    status: REFUSAL_STATUS[refusal.refused],
    headers: NO_STORE,
  });

const invalid = () => refuse({ refused: "invalid_mail" });

const admitLink = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) {
    return yield* Effect.fail(denied(403, "origin_not_allowed"));
  }
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const session = yield* auth
    .authenticateMcpClient(request)
    .pipe(Effect.mapError(() => denied(401, "unauthorized")));
  const refused = mailLinkRefusal(session);
  if (refused !== null) return yield* Effect.fail(refuse({ refused }));
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
    return yield* Effect.fail(denied(403, "linked_environments_off"));
  }
  return session;
});

const admitted = <E, R>(
  answer: (
    session: EnvironmentAuth.McpClientSession,
  ) => Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E | HttpServerResponse.HttpServerResponse,
    R
  >,
) =>
  admitLink.pipe(
    Effect.flatMap((session) =>
      answer(session).pipe(
        Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed),
        Effect.map((response) =>
          session.linkExpiresAt === undefined
            ? response
            : HttpServerResponse.setHeader(
                response,
                McpInvocationContext.LINK_EXPIRES_AT_HEADER,
                DateTime.formatIso(session.linkExpiresAt),
              ),
        ),
      ),
    ),
    Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed),
  );

const refused = <A, E extends MailArrivalError, R>(arriving: Effect.Effect<A, E, R>) =>
  arriving.pipe(Effect.mapError((error) => refuse(refusalOf(error))));

const postRoute = <
  Request extends Schema.Codec<unknown, unknown>,
  Response extends Schema.Codec<unknown, unknown>,
  Services,
>(
  route: `/${string}`,
  request: Request,
  response: Response,
  answer: (
    input: Request["Type"],
    session: EnvironmentAuth.McpClientSession,
  ) => Effect.Effect<Response["Type"], MailArrivalError, Services>,
) => {
  const decode = Schema.decodeUnknownEffect(request);
  const encode = Schema.encodeEffect(response);
  return HttpRouter.add(
    "POST",
    route,
    admitted((session) =>
      Effect.gen(function* () {
        const { json } = yield* HttpServerRequest.HttpServerRequest;
        const input = yield* json.pipe(
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.bytes(MAIL_MAX_BODY_BYTES),
          ),
          Effect.flatMap(decode),
          Effect.mapError(invalid),
        );
        const output = yield* refused(answer(input, session));
        return HttpServerResponse.jsonUnsafe(yield* encode(output), { headers: NO_STORE });
      }),
    ),
  );
};

const decodeKey = Schema.decodeUnknownEffect(MailKey);
const decodeHash = Schema.decodeUnknownEffect(MailFileHash);

const fileRequest = Effect.fnUntraced(function* <Query>(
  decodeQuery: (query: unknown) => Effect.Effect<Query, Schema.SchemaError>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { params, searchParams } = yield* HttpRouter.RouteContext.pipe(
    Effect.zipWith(HttpServerRequest.ParsedSearchParams, ({ params }, searchParams) => ({
      params,
      searchParams,
    })),
  );
  return yield* Effect.all({
    sha256: decodeHash(params.sha256),
    key: decodeKey(request.headers[PEER_LINK_MAIL_KEY_HEADER]),
    query: decodeQuery(searchParams),
  }).pipe(
    Effect.mapError(invalid),
    Effect.map(({ sha256, key, query }) => ({ request, sha256, key, ...query })),
  );
});

const decodeSentFile = Schema.decodeUnknownEffect(MailFileQuery);
const decodeWantedFile = Schema.decodeUnknownEffect(MailReplyFileQuery);
const encodeProgress = Schema.encodeEffect(MailFileProgress);

const receiveFileRoute = HttpRouter.add(
  "PUT",
  PEER_LINK_MAIL_FILE_ROUTE,
  admitted(() =>
    Effect.gen(function* () {
      const arrivals = yield* MailArrivals.MailArrivals;
      const { request, ...file } = yield* fileRequest(decodeSentFile);
      const progress = yield* arrivals
        .receiveFile({ ...file, body: request.stream })
        .pipe(refused, Effect.ensuring(request.stream.pipe(Stream.runDrain, Effect.ignore)));
      if (progress === null) return refuse({ refused: "file_not_found" });
      return HttpServerResponse.jsonUnsafe(yield* encodeProgress(progress), { headers: NO_STORE });
    }),
  ),
);

const userFileRoute = HttpRouter.add(
  "GET",
  PEER_LINK_MAIL_FILE_ROUTE,
  admitted(() =>
    Effect.gen(function* () {
      const arrivals = yield* MailArrivals.MailArrivals;
      const { request, ...file } = yield* fileRequest(decodeWantedFile);
      const found = yield* arrivals.userFile(file).pipe(refused);
      if (found === null) return refuse({ refused: "file_not_found" });
      return yield* assetFileResponse(
        { path: found.path, download: true, mimeType: "application/octet-stream" },
        request.headers.range,
      ).pipe(
        Effect.map(HttpServerResponse.setHeaders(NO_STORE)),
        Effect.mapError(() => refuse({ refused: "not_available" })),
      );
    }),
  ),
);

const linkNameOf = ({ label }: EnvironmentAuth.McpClientSession) =>
  label.startsWith(LINK_CLIENT_NAME_PREFIX) ? label.slice(LINK_CLIENT_NAME_PREFIX.length) : label;

export const layer = Layer.mergeAll(
  postRoute(PEER_LINK_MAIL_ROUTE, MailDeliverRequest, MailDeliverResponse, (mail, session) =>
    MailArrivals.MailArrivals.use((arrivals) =>
      arrivals.deliver({
        ...mail,
        sessionId: session.sessionId,
        arrivedOver: { via: "link", linkName: linkNameOf(session) },
      }),
    ),
  ),
  postRoute(PEER_LINK_MAIL_MESSAGES_ROUTE, MailWriteBackRequest, MailWriteBackResponse, (message) =>
    MailArrivals.MailArrivals.use((arrivals) => arrivals.writeBack(message)),
  ),
  postRoute(
    PEER_LINK_MAIL_SCHEDULED_REPLIES_ROUTE,
    MailWriteBackRequest,
    MailWriteBackResponse,
    (message) => MailArrivals.MailArrivals.use((arrivals) => arrivals.writeBack(message)),
  ),
  postRoute(PEER_LINK_MAIL_ANSWERS_ROUTE, MailAnswersRequest, MailAnswersResponse, (asked) =>
    MailArrivals.MailArrivals.use((arrivals) => arrivals.answers(asked)),
  ),
  postRoute(PEER_LINK_MAIL_WITHDRAW_ROUTE, MailWithdrawRequest, MailWithdrawResponse, (mail) =>
    MailArrivals.MailArrivals.use((arrivals) => arrivals.withdraw(mail)),
  ),
  postRoute(PEER_LINK_MAIL_DONE_ROUTE, MailDoneRequest, MailDoneResponse, (mail) =>
    MailArrivals.MailArrivals.use((arrivals) => arrivals.done(mail)),
  ),
  postRoute(PEER_LINK_MAIL_USER_WORDS_ROUTE, MailUserWordsRequest, MailUserWordsResponse, (asked) =>
    UserWords.UserWords.use((userWords) => userWords.find(asked)),
  ),
  receiveFileRoute,
  userFileRoute,
);
