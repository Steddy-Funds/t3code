import {
  ForwardCompatibleOptional,
  IsoDateTime,
  type MailClosing,
  MailMessageId,
  MailReturnedWith,
  type MailSaid,
  type MailStatus,
  MailSurface,
  MailWithdrawReason,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export type MailStanding =
  | MailStatus
  | { readonly state: "not_due"; readonly deliverAt: IsoDateTime };

export const afterAgentMessage = <Standing extends MailStanding>(
  standing: Standing,
  {
    questions = [],
    actions = [],
    deliverAt,
  }: Pick<MailSaid, "questions" | "actions"> & {
    readonly deliverAt?: IsoDateTime;
  },
): Standing | { readonly state: "open" } => {
  switch (standing.state) {
    case "not_due":
    case "incoming":
    case "delayed":
    case "open":
      return standing;
    case "held":
    case "closed":
      if (standing.outcome === "answered") return { state: "open" };
      if (standing.outcome !== "done") return standing;
      return deliverAt !== undefined || questions.length > 0 || actions.length > 0
        ? { state: "open" }
        : standing;
  }
};

const NotDue = Schema.Struct({ state: Schema.Literal("not_due"), deliverAt: IsoDateTime });
const Incoming = Schema.Struct({
  state: Schema.Literal("incoming"),
  waitsFor: Schema.Literals(["writer", "screener"]),
  until: Schema.NullOr(IsoDateTime),
});
const Open = Schema.Struct({
  state: Schema.Literal("open"),
  broughtBack: Schema.optionalKey(Schema.Boolean),
  undoDelay: Schema.optionalKey(
    Schema.Struct({
      by: Schema.NullOr(MailMessageId),
      undoUntil: IsoDateTime,
      until: IsoDateTime,
    }),
  ),
});
const Delayed = Schema.Struct({ state: Schema.Literal("delayed"), until: IsoDateTime });
const closedAs = { state: Schema.Literal("closed"), closedAt: IsoDateTime };
const Closed = Schema.Union([
  Schema.Struct({
    ...closedAs,
    outcome: Schema.Literal("answered"),
    closedBy: Schema.optionalKey(Schema.Literal("agent")),
  }),
  Schema.Struct({ ...closedAs, outcome: Schema.Literal("done"), surface: MailSurface }),
  Schema.Struct({
    ...closedAs,
    outcome: Schema.Literal("withdrawn"),
    reason: Schema.optionalKey(MailWithdrawReason),
  }),
  Schema.Struct({
    ...closedAs,
    outcome: Schema.Literal("returned"),
    policyAgentWords: Schema.NonEmptyString,
    returnedWith: ForwardCompatibleOptional(MailReturnedWith),
  }),
]);

export interface HeldStanding {
  readonly state: "held";
  readonly outcome: "answered" | "done";
  readonly by: MailMessageId | null;
  readonly since: IsoDateTime;
  readonly surface: MailSurface;
  readonly undoUntil: IsoDateTime;
  readonly before: StoredStanding;
}

type OpenStanding = typeof Open.Type & {
  readonly undoAnswer?: {
    readonly by: MailMessageId;
    readonly undoUntil: IsoDateTime;
    readonly before: StoredStanding;
  };
};

export type StoredStanding =
  | typeof NotDue.Type
  | typeof Incoming.Type
  | OpenStanding
  | typeof Delayed.Type
  | typeof Closed.Type
  | HeldStanding;

export const afterWriteBack = (
  standing: StoredStanding,
  reply: Parameters<typeof afterAgentMessage>[1],
): StoredStanding => {
  if (standing.state === "open" && standing.undoAnswer !== undefined) return { state: "open" };
  const next = afterAgentMessage(standing, reply);
  if (next.state !== "open" || standing.state !== "held") return next;
  if (standing.before.state === "open" && standing.before.undoDelay?.by === standing.by)
    return standing.before;
  if (standing.before.state !== "delayed") return next;
  const {
    by,
    undoUntil,
    before: { until },
  } = standing;
  return { state: "open", undoDelay: { by, undoUntil, until } };
};

export const StoredStanding: Schema.Codec<StoredStanding, unknown> = Schema.Union([
  NotDue,
  Incoming,
  Schema.Struct({
    ...Open.fields,
    undoAnswer: Schema.optionalKey(
      Schema.Struct({
        by: MailMessageId,
        undoUntil: IsoDateTime,
        before: Schema.suspend((): Schema.Codec<StoredStanding, unknown> => StoredStanding),
      }),
    ),
  }),
  Delayed,
  Closed,
  Schema.Struct({
    state: Schema.Literal("held"),
    outcome: Schema.Literals(["answered", "done"]),
    by: Schema.NullOr(MailMessageId),
    since: IsoDateTime,
    surface: MailSurface,
    undoUntil: IsoDateTime,
    before: Schema.suspend((): Schema.Codec<StoredStanding, unknown> => StoredStanding),
  }),
]);

const heldNoMore = ({ outcome, since, surface }: HeldStanding): typeof Closed.Type =>
  outcome === "done"
    ? { state: "closed", outcome, closedAt: since, surface }
    : { state: "closed", outcome, closedAt: since };

export const settledAt = (standing: StoredStanding, now: IsoDateTime): StoredStanding => {
  switch (standing.state) {
    case "not_due":
      return standing.deliverAt <= now
        ? { state: "incoming", waitsFor: "writer", until: null }
        : standing;
    case "delayed":
      return standing.until <= now ? { state: "open" } : standing;
    case "held": {
      if (standing.undoUntil <= now) return heldNoMore(standing);
      if (standing.before.state === "delayed") return standing;
      const before = settledAt(standing.before, now);
      return before === standing.before ? standing : { ...standing, before };
    }
    case "open": {
      if (standing.undoAnswer !== undefined && standing.undoAnswer.undoUntil <= now) {
        return { state: "open" };
      }
      if (standing.undoDelay === undefined) return standing;
      const { undoDelay, ...open } = standing;
      return undoDelay.undoUntil <= now || undoDelay.until <= now ? open : standing;
    }
    case "incoming":
    case "closed":
      return standing;
  }
};

export const beforeReply = (
  standing: StoredStanding,
  id: MailMessageId,
  now: IsoDateTime,
): StoredStanding => {
  const before = standing.state === "held" && standing.by === id ? standing.before : standing;
  if (before.state !== "open") return before;
  if (before.undoAnswer?.by === id) return settledAt(before.undoAnswer.before, now);
  if (before.undoDelay?.by === id) return { state: "delayed", until: before.undoDelay.until };
  return before;
};

export const wakesAt = (standing: StoredStanding): IsoDateTime | null => {
  switch (standing.state) {
    case "not_due":
      return standing.deliverAt;
    case "incoming":
    case "delayed":
      return standing.until;
    case "held":
      return standing.undoUntil;
    case "open":
      return standing.undoDelay?.undoUntil ?? standing.undoAnswer?.undoUntil ?? null;
    case "closed":
      return null;
  }
};

export const incomingOf = (standing: StoredStanding): typeof Incoming.Type | null => {
  if (standing.state === "held") return incomingOf(standing.before);
  return standing.state === "incoming" ? standing : null;
};

export const withIncoming = (
  standing: StoredStanding,
  next: typeof Incoming.Type | typeof Open.Type,
): StoredStanding => {
  if (standing.state === "held") {
    return { ...standing, before: withIncoming(standing.before, next) };
  }
  return standing.state === "incoming" ? next : standing;
};

export const isUsersTurn = ({ state }: StoredStanding) =>
  state === "incoming" || state === "open" || state === "delayed";

export const backSince = (stored: StoredStanding, standing: StoredStanding): IsoDateTime | null =>
  stored.state === "delayed" && standing.state === "open" ? stored.until : null;

export const mailStatusOf = (standing: StoredStanding): MailStatus | null => {
  switch (standing.state) {
    case "not_due":
      return null;
    case "incoming":
      return { state: "incoming", waitsFor: standing.waitsFor };
    case "open":
      return { state: "open" };
    case "delayed":
      return standing;
    case "held":
      return { state: "held", outcome: standing.outcome, undoUntil: standing.undoUntil };
    case "closed":
      return {
        state: "closed",
        outcome: standing.outcome,
        closedAt: standing.closedAt,
        ...(standing.outcome === "answered" && standing.closedBy === "agent"
          ? { closedBy: "agent" as const }
          : {}),
      };
  }
};

export const mailClosingOf = (standing: StoredStanding): MailClosing | null => {
  if (standing.state !== "closed" || standing.outcome === "answered") return null;
  if (standing.outcome === "returned") {
    const { outcome, closedAt, policyAgentWords } = standing;
    return { outcome, closedAt, policyAgentWords };
  }
  const { state: _, ...closing } = standing;
  return closing;
};

export const returnedWithOf = (standing: StoredStanding): MailReturnedWith | undefined =>
  standing.state === "closed" && standing.outcome === "returned"
    ? standing.returnedWith
    : undefined;

export const closingKnownToSender = (standing: StoredStanding): MailClosing | null =>
  standing.state === "held" ? closingKnownToSender(standing.before) : mailClosingOf(standing);
