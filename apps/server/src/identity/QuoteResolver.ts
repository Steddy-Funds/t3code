import {
  type EnvironmentId,
  IdentityError,
  type IdentityGetSignedBlockInput,
  type IdentityGetSignedBlockResult,
  OrchestratorMcpFailure,
  type PeerAttestedQuote,
  type Quote,
  type QuoteContextRecord,
  type QuoteRequest,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface QuoteCallerContext {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly linkOriginSessionId?: string;
}

const notAvailable = (operation: string) =>
  Effect.fail(
    new IdentityError({
      code: "not_available",
      message: `QuoteResolver.${operation} is not available yet.`,
    }),
  );

export class QuoteResolver extends Context.Service<
  QuoteResolver,
  {
    readonly fromRequests: (
      caller: QuoteCallerContext,
      requests: ReadonlyArray<QuoteRequest>,
    ) => Effect.Effect<ReadonlyArray<QuoteContextRecord>, OrchestratorMcpFailure>;
    readonly fromText: (
      text: string,
      caller?: QuoteCallerContext,
    ) => Effect.Effect<
      { readonly text: string; readonly records: ReadonlyArray<QuoteContextRecord> },
      IdentityError
    >;
    readonly fromPeerAttested: (
      attestedBy: EnvironmentId,
      quotes: ReadonlyArray<PeerAttestedQuote>,
    ) => Effect.Effect<ReadonlyArray<QuoteContextRecord>, IdentityError>;
    readonly resolveOne: (
      request: QuoteRequest,
      caller?: QuoteCallerContext,
    ) => Effect.Effect<Quote, IdentityError>;
    readonly renderSignedBlock: (
      input: IdentityGetSignedBlockInput,
    ) => Effect.Effect<IdentityGetSignedBlockResult, IdentityError>;
  }
>()("t3/identity/QuoteResolver") {}

export const layer = Layer.succeed(QuoteResolver, {
  fromRequests: Effect.fn("QuoteResolver.fromRequests")(function* (
    _caller: QuoteCallerContext,
    requests: ReadonlyArray<QuoteRequest>,
  ) {
    if (requests.length === 0) return [];
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Quote resolution is not available yet.",
    });
  }),
  fromText: Effect.fn("QuoteResolver.fromText")((text: string) =>
    Effect.succeed({ text, records: [] }),
  ),
  fromPeerAttested: Effect.fn("QuoteResolver.fromPeerAttested")(() =>
    notAvailable("fromPeerAttested"),
  ),
  resolveOne: Effect.fn("QuoteResolver.resolveOne")(() => notAvailable("resolveOne")),
  renderSignedBlock: Effect.fn("QuoteResolver.renderSignedBlock")(() =>
    notAvailable("renderSignedBlock"),
  ),
});
