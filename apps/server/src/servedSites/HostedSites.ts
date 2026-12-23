/** Pages and pods that live outside this server, as the hosted command lists them. */
import {
  HostedSite,
  type HostedSiteTakeDownInput,
  ServedSiteError,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as RcRef from "effect/RcRef";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as HostedCommand from "./HostedCommand.ts";
import { slugSiteName } from "./rules.ts";

const LIST_INTERVAL = Duration.seconds(30);
const LIST_TIMEOUT = Duration.seconds(30);
/** How long an agent's list waits for a slow command before it gets the last list read. */
const LIST_WAIT = Duration.seconds(10);
const PUBLISH_TIMEOUT = Duration.minutes(5);
const REMOVE_TIMEOUT = Duration.seconds(60);

export const HOSTED_NOT_CONFIGURED =
  "publishing a folder is not configured on this server (servedSites.hostedCommand)";

export interface HostedPublishInput {
  readonly threadId: ThreadId;
  readonly projectCwd: string;
  /** Absolute, or relative to `projectCwd`. */
  readonly folder: string;
  /** The thread has no full access, so `folder` has to be inside `projectCwd`. */
  readonly onlyInProject: boolean;
  readonly name?: string | undefined;
}

/**
 * An agent asks with its own thread's rights: that thread's pages, and those of a thread above or
 * under it. The user, clicking in a client, may take down any page.
 */
export interface HostedTakeDownInput extends HostedSiteTakeDownInput {
  readonly by: "agent" | "user";
}

export class HostedSites extends Context.Service<
  HostedSites,
  {
    /**
     * The last list read, then every change; null before the first list and while hosted pages are
     * off. The command runs only while someone is subscribed.
     */
    readonly changes: Stream.Stream<ReadonlyArray<HostedSite> | null>;
    /** The list as of now, or the last one read when the command fails. Empty when off. */
    readonly list: Effect.Effect<ReadonlyArray<HostedSite>>;
    /** Publishes a folder for an agent, or updates a page its thread has the rights to. */
    readonly publish: (input: HostedPublishInput) => Effect.Effect<HostedSite, ServedSiteError>;
    readonly takeDown: (input: HostedTakeDownInput) => Effect.Effect<HostedSite, ServedSiteError>;
  }
>()("t3/servedSites/HostedSites") {}

const invalid = (detail: string) => new ServedSiteError({ reason: "invalid", detail });

const isHttpsUrl = (url: string) => URL.canParse(url) && new URL(url).protocol === "https:";
const decodeSite = Schema.decodeUnknownOption(HostedSite);

/** An entry this version cannot show, such as one no thread owns, does not hide the others. */
const shownSites = (answer: ReadonlyArray<unknown>): ReadonlyArray<HostedSite> =>
  answer.flatMap((entry) =>
    Option.toArray(decodeSite(entry)).filter((site) => isHttpsUrl(site.url)),
  );

const isNamed = (entry: unknown, name: string) =>
  Predicate.hasProperty(entry, "name") && entry.name === name;

const make = Effect.gen(function* () {
  const command = yield* HostedCommand.HostedCommand;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const sites = yield* SubscriptionRef.make<ReadonlyArray<HostedSite> | null>(null);
  const listing = yield* Semaphore.make(1);
  const names = yield* KeyedLock.make<string>();

  const show = (next: ReadonlyArray<HostedSite> | null) =>
    SubscriptionRef.get(sites).pipe(
      Effect.flatMap((current) =>
        Equal.equals(current, next) ? Effect.void : SubscriptionRef.set(sites, next),
      ),
    );

  // One list at a time, so an older answer never replaces a newer one.
  const read = Effect.fn("HostedSites.read")(function* (prefix: HostedCommand.HostedPrefix) {
    return yield* listing.withPermits(1)(
      command
        .call(Schema.Array(Schema.Unknown), { prefix, args: ["list"], timeout: LIST_TIMEOUT })
        .pipe(Effect.tap((answer) => show(shownSites(answer)))),
    );
  });

  // A command that stays broken is polled every 30 s, so only a new failure is logged.
  let lastFailure: string | null = null;
  const refresh = (prefix: HostedCommand.HostedPrefix) =>
    read(prefix).pipe(
      Effect.matchEffect({
        onSuccess: () => Effect.sync(() => void (lastFailure = null)),
        onFailure: ({ detail }) =>
          Effect.suspend(() => {
            if (detail === lastFailure) return Effect.void;
            lastFailure = detail;
            return Effect.logWarning("hosted sites were not listed", { detail });
          }),
      }),
    );

  const poll = command.prefixes.pipe(
    Stream.switchMap((prefix) =>
      Stream.fromEffect(
        prefix.length === 0
          ? show(null)
          : refresh(prefix).pipe(Effect.repeat(Schedule.spaced(LIST_INTERVAL)), Effect.asVoid),
      ),
    ),
    Stream.runDrain,
  );
  const poller = yield* RcRef.make({ acquire: Effect.forkScoped(poll) });

  // A publish or a removal outlives the request that started it, as a served site's does.
  const detached = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.forkIn(effect, scope).pipe(Effect.flatMap(Fiber.join));

  const configured = command.prefix.pipe(
    Effect.filterOrFail(
      (prefix) => prefix.length > 0,
      () => invalid(HOSTED_NOT_CONFIGURED),
    ),
  );

  /** Whether `threadId` works, at any depth, for `ancestorId`. Forks and side chats do not. */
  const isUnder = Effect.fnUntraced(function* (threadId: ThreadId, ancestorId: ThreadId) {
    const seen = new Set<ThreadId>();
    let current = threadId;
    while (!seen.has(current)) {
      seen.add(current);
      const thread = yield* threads.getThreadShell(current);
      if (thread === null || thread.deletedAt !== null) return false;
      if (current === ancestorId) return true;
      const { parentThreadId, relationshipToParent } = thread.lineage;
      if (relationshipToParent !== "subagent" || parentThreadId === null) return false;
      current = parentThreadId;
    }
    return false;
  });

  // The command judges this too, but an older one goes by the server alone.
  const agentMayChange = (site: HostedSite, threadId: ThreadId) =>
    site.threadId === threadId
      ? Effect.succeed(true)
      : Effect.all([isUnder(site.threadId, threadId), isUnder(threadId, site.threadId)]).pipe(
          Effect.map(([under, above]) => under || above),
          Effect.tapError((cause) => Effect.logWarning("a page's thread was not read", { cause })),
          Effect.mapError(
            () =>
              new ServedSiteError({
                reason: "failed",
                detail: `Could not check whose page ${site.name} is.`,
              }),
          ),
        );

  /** The folder to publish. In a thread without full access, no link or `..` leads out of the project. */
  const publishedFolder = Effect.fnUntraced(function* (input: HostedPublishInput) {
    const folder = path.resolve(input.projectCwd, input.folder);
    if (!input.onlyInProject) return folder;
    const [realFolder, realProject] = yield* Effect.all([
      fileSystem.realPath(folder),
      fileSystem.realPath(input.projectCwd),
    ]).pipe(Effect.mapError(() => invalid(`There is no folder ${input.folder}.`)));
    if (!isWithinRoot(path, realFolder, realProject)) {
      return yield* invalid(
        `${input.folder} is outside this thread's project folder. Copy it in first. Only a full-access thread publishes from the rest of its git checkout.`,
      );
    }
    return realFolder;
  });

  const publishNow = Effect.fn("HostedSites.publish")(function* (input: HostedPublishInput) {
    const prefix = yield* configured;
    const folder = yield* publishedFolder(input);
    const name = slugSiteName(input.name ?? path.basename(folder));
    return yield* names.withLock(
      name,
      Effect.gen(function* () {
        const listed = (yield* read(prefix)).find((entry) => isNamed(entry, name));
        // The command would update another thread's page in place.
        if (listed !== undefined) {
          const [existing] = shownSites([listed]);
          if (existing === undefined || !(yield* agentMayChange(existing, input.threadId))) {
            return yield* invalid(`${name} is another thread's page. Pick another \`name\`.`);
          }
        }
        const site = yield* command.call(HostedSite, {
          prefix,
          args: ["publish", name, folder],
          timeout: PUBLISH_TIMEOUT,
          threadId: input.threadId,
          projectCwd: input.projectCwd,
        });
        yield* refresh(prefix);
        return site;
      }),
    );
  });

  const takeDownNow = Effect.fn("HostedSites.takeDown")(function* (input: HostedTakeDownInput) {
    const prefix = yield* configured;
    return yield* names.withLock(
      input.name,
      Effect.gen(function* () {
        const site = shownSites(yield* read(prefix)).find((each) => each.name === input.name);
        if (
          site === undefined ||
          (input.by === "agent" && !(yield* agentMayChange(site, input.threadId)))
        ) {
          return yield* new ServedSiteError({
            reason: "not-found",
            detail:
              input.by === "agent"
                ? `This thread has no page ${input.name}.`
                : `There is no page ${input.name}.`,
          });
        }
        if (site.kind !== "page") {
          return yield* invalid(`${site.name} is a pod, not a page. It ends with the pod.`);
        }
        yield* command.call(Schema.Struct({ removed: Schema.Boolean }), {
          prefix,
          args: ["remove", site.name],
          timeout: REMOVE_TIMEOUT,
          threadId: input.threadId,
          byUser: input.by === "user",
        });
        yield* refresh(prefix);
        return { ...site, status: "gone" as const };
      }),
    );
  });

  return HostedSites.of({
    changes: Stream.unwrap(RcRef.get(poller).pipe(Effect.as(SubscriptionRef.changes(sites)))),
    list: Effect.gen(function* () {
      const prefix = yield* command.prefix;
      if (prefix.length === 0) return [];
      yield* refresh(prefix).pipe(Effect.timeoutOption(LIST_WAIT));
      return (yield* SubscriptionRef.get(sites)) ?? [];
    }).pipe(Effect.withSpan("HostedSites.list")),
    publish: Effect.fn("HostedSites.publishDetached")((input) => detached(publishNow(input))),
    takeDown: Effect.fn("HostedSites.takeDownDetached")((input) => detached(takeDownNow(input))),
  });
});

export const layerWith = Layer.effect(HostedSites, make);

export const layer = layerWith.pipe(Layer.provide(HostedCommand.layer));
