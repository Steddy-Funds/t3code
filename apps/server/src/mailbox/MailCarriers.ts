import type { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as MailArrivals from "./MailArrivals.ts";
import { type MailCarrier, MailboxAwayError, MailRefusedError } from "./mailCarrier.ts";
import { linkCarriers } from "./mailLinkCarrier.ts";
import { type MailArrivalError, refusalOf } from "./mailRefusal.ts";
import * as UserWords from "./UserWords.ts";

export class MailCarriers extends Context.Service<
  MailCarriers,
  {
    readonly here: EnvironmentId;
    readonly to: (mailbox: EnvironmentId) => MailCarrier;
    readonly nameOf: (mailbox: EnvironmentId) => Effect.Effect<string>;
  }
>()("t3/mailbox/MailCarriers") {}

const make = Effect.gen(function* () {
  const arrivals = yield* MailArrivals.MailArrivals;
  const userWords = yield* UserWords.UserWords;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const { environmentId: here, label: machine } = yield* environment.getDescriptor;
  const overLink = yield* linkCarriers;

  const asCarried = <A, E extends MailArrivalError>(arriving: Effect.Effect<A, E>) =>
    arriving.pipe(
      Effect.mapError((error: MailArrivalError) =>
        error._tag === "MailboxStorageError"
          ? new MailboxAwayError({ mailbox: here, reason: "unreachable", cause: error })
          : new MailRefusedError(refusalOf(error)),
      ),
    );

  const local: MailCarrier = {
    deliver: (request) =>
      arrivals
        .deliver({ ...request, arrivedOver: { via: "this_machine", machine } })
        .pipe(asCarried),
    writeBack: (request) => arrivals.writeBack(request).pipe(asCarried),
    sendFile: (file) =>
      arrivals.adoptFile(file).pipe(
        Effect.tapError((error) => Effect.logWarning("a mail's file wasn't kept", { error })),
        Effect.mapError((error) => new MailRefusedError(refusalOf(error))),
        Effect.filterOrFail(
          (progress) => progress !== null,
          () => new MailRefusedError({ refused: "file_not_found" }),
        ),
      ),
    fetchFile: Effect.fn("MailCarriers.fetchFile")(function* ({ path, ...file }) {
      const found = yield* arrivals.userFile(file).pipe(asCarried);
      if (found === null) return yield* new MailRefusedError({ refused: "file_not_found" });
      yield* fileSystem
        .copyFile(found.path, path)
        .pipe(
          Effect.mapError(
            (cause) => new MailboxAwayError({ mailbox: here, reason: "unreachable", cause }),
          ),
        );
    }),
    answers: (request) => arrivals.answers(request).pipe(asCarried),
    withdraw: (request) =>
      arrivals.withdraw(request).pipe(
        asCarried,
        Effect.map((outcome) => ({ outcome })),
      ),
    userWords: (request) => userWords.find(request).pipe(asCarried),
  };

  return MailCarriers.of({
    here,
    to: (mailbox) => (mailbox === here ? local : overLink(mailbox)),
    nameOf: Effect.fn("MailCarriers.nameOf")(function* (mailbox) {
      if (mailbox === here) return machine;
      const link = yield* links.get(mailbox).pipe(Effect.orElseSucceed(() => Option.none()));
      return Option.match(link, { onNone: () => mailbox, onSome: ({ label }) => label });
    }),
  });
});

export const layer = Layer.effect(MailCarriers, make);
