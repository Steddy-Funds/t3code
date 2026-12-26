import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  COMPOSER_PANEL_POLICY,
  HTML_RENDER_MEASURE_FONTS,
  HTML_RENDER_MEASURE_WIDTHS,
  HTML_RENDER_STILL_PARAM,
  HTML_RENDER_STILL_POLICY,
  HTML_RENDER_STILL_THEME_PARAM,
  htmlRenderStillDocument,
  htmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import {
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
} from "@t3tools/shared/themePalettes";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpServerResponse } from "effect/http";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import { stillCopyPath } from "../attachmentPaths.ts";
import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import * as HeadlessChrome from "./headlessChrome.ts";

const Layouts = Schema.Struct({
  drawn: Schema.Array(
    Schema.Tuple([Schema.Literals(["dark", "light"]), Schema.Finite, Schema.Int]),
  ),
  heights: Schema.Array(Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite]))),
});
const Copies = Schema.Struct({
  copies: Schema.Array(Schema.Array(Schema.Union([Schema.String, Schema.Int]))),
  pictures: Schema.Array(Schema.String),
});
const LayoutsLine = Schema.fromJsonString(Layouts);
const CopiesLine = Schema.fromJsonString(Copies);
const decodeLayouts = Schema.decodeUnknownEffect(LayoutsLine);
const encodeLayouts = Schema.encodeEffect(LayoutsLine);
const decodeCopies = Schema.decodeUnknownEffect(CopiesLine);
const encodeCopies = Schema.encodeEffect(CopiesLine);
const decodeToolCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ toolName: Schema.String, output: Schema.optional(Schema.Unknown) }),
  ),
);
const hasNoStill = Schema.is(HeadlessChrome.HtmlRenderStillError);

const PUBLISHED_PAGE = /-html\.html$/;
const MAX_LAYOUTS_BYTES = 64 * 1024;
const MAX_DRAWN_PAGE_BYTES = 32 * 1024 * 1024;
const MAX_KEPT_ANSWERS = 1_000;
const RETRY_AFTER_MS = [30_000, 120_000, 480_000];

export type StillPageOrigin = "thread" | "mail" | "mail-panel";
type Answer = typeof Layouts.Type | "later" | "never";
interface Drawing {
  readonly pagePath: string;
  readonly isPanel: boolean;
  readonly answer: Deferred.Deferred<Answer>;
}
interface Failures {
  readonly count: number;
  readonly retryAt: number;
}
const THEMES = {
  dark: htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark", HTML_RENDER_MEASURE_FONTS),
  light: htmlRenderTheme(T3_CODE_LIGHT_THEME_COLORS, "light", HTML_RENDER_MEASURE_FONTS),
};

function keepNewest<Key, Value>(answers: Map<Key, Value>, key: Key, value: Value) {
  answers.delete(key);
  answers.set(key, value);
  const [oldest] = answers.keys();
  if (answers.size > MAX_KEPT_ANSWERS && oldest !== undefined) answers.delete(oldest);
}

export class StillCopies extends Context.Service<
  StillCopies,
  {
    readonly draw: (pagePath: string, origin?: StillPageOrigin) => Effect.Effect<void>;
    readonly layouts: (pagePath: string, origin?: StillPageOrigin) => Effect.Effect<Answer>;
    readonly copies: (
      pagePath: string,
      origin?: StillPageOrigin,
    ) => Effect.Effect<Option.Option<typeof Copies.Type>>;
  }
>()("t3/htmlRender/StillCopies") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const scope = yield* Effect.scope;
  const oneAtATime = yield* Semaphore.make(1);
  const noSandbox = PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment);
  const drawings = new Map<string, Drawing>();
  const waiting = new Set<Drawing>();
  const lookedAt = new Set<Drawing>();
  const failures = new Map<string, Failures>();
  const published = new Map<string, true>();

  const storedLayouts = (pagePath: string) =>
    fileSystem.stream(stillCopyPath(pagePath), { bytesToRead: MAX_LAYOUTS_BYTES }).pipe(
      Stream.decodeText,
      Stream.mkString,
      Effect.flatMap((start) => decodeLayouts(start.split("\n", 1)[0])),
      Effect.option,
    );

  const copies = (pagePath: string, origin: StillPageOrigin = "thread") =>
    origin !== "thread" || isPageFile(pagePath)
      ? fileSystem.readFileString(stillCopyPath(pagePath)).pipe(
          Effect.flatMap((still) => decodeCopies(still.slice(still.indexOf("\n") + 1))),
          Effect.option,
        )
      : Effect.succeedNone;

  const failed = Effect.fnUntraced(function* (pagePath: string, forGood: boolean) {
    const count = failures.get(pagePath)?.count ?? 0;
    const pause = forGood ? undefined : RETRY_AFTER_MS[count];
    const retryAt = pause === undefined ? Infinity : (yield* Clock.currentTimeMillis) + pause;
    keepNewest(failures, pagePath, { count: count + 1, retryAt });
    return pause === undefined ? ("never" as const) : ("later" as const);
  });

  const drawPage = Effect.fn("StillCopies.drawPage")(
    function* ({ isPanel, pagePath }: Drawing) {
      const executable = yield* previewBrowser.installed;
      if (Option.isNone(executable)) return "never" as const;
      const { size } = yield* fileSystem.stat(pagePath);
      if (Number(size) > MAX_DRAWN_PAGE_BYTES) {
        return yield* new HeadlessChrome.HtmlRenderStillError({ reason: "too large" });
      }
      const html = yield* fileSystem.readFileString(pagePath);
      const still = yield* HeadlessChrome.drawStill({
        executable: executable.value,
        noSandbox,
        html,
        policy: isPanel ? COMPOSER_PANEL_POLICY : undefined,
        widths: HTML_RENDER_MEASURE_WIDTHS,
        themes: THEMES,
      }).pipe(Effect.provideContext(services));
      yield* writeFileStringAtomically({
        filePath: stillCopyPath(pagePath),
        contents: `${yield* encodeLayouts(still)}\n${yield* encodeCopies(still)}`,
      }).pipe(Effect.provideContext(services));
      if (!(yield* fileSystem.exists(pagePath))) {
        yield* fileSystem.remove(stillCopyPath(pagePath), { force: true });
      }
      failures.delete(pagePath);
      return { drawn: still.drawn, heights: still.heights };
    },
    (drawn, { pagePath }) =>
      drawn.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not draw a still copy of an HTML render.", { cause }).pipe(
                Effect.andThen(
                  failed(pagePath, Cause.hasDies(cause) || hasNoStill(Cause.squash(cause))),
                ),
              ),
        ),
      ),
  );

  const drawNext = Effect.suspend(() => {
    const [next] = [...lookedAt, ...waiting];
    if (next === undefined) return Effect.void;
    lookedAt.delete(next);
    waiting.delete(next);
    return drawPage(next).pipe(
      Effect.ensuring(Effect.sync(() => drawings.delete(next.pagePath))),
      Deferred.into(next.answer),
    );
  });

  const queue = Effect.fnUntraced(function* (pagePath: string, isPanel: boolean) {
    const queued = drawings.get(pagePath);
    if (queued !== undefined) return queued;
    const drawing = { pagePath, isPanel, answer: Deferred.makeUnsafe<Answer>() };
    drawings.set(pagePath, drawing);
    waiting.add(drawing);
    yield* drawNext.pipe(oneAtATime.withPermits(1), Effect.forkIn(scope));
    return drawing;
  }, Effect.uninterruptible);

  const answerWhileFailed = Effect.fnUntraced(function* (pagePath: string) {
    const retryAt = failures.get(pagePath)?.retryAt ?? 0;
    if (retryAt === Infinity) return "never" as const;
    return (yield* Clock.currentTimeMillis) < retryAt ? ("later" as const) : undefined;
  });

  const isPageFile = (pagePath: string) =>
    PUBLISHED_PAGE.test(pagePath) && path.dirname(pagePath) === path.resolve(config.attachmentsDir);

  const publishedAs = Effect.fnUntraced(
    function* (pagePath: string) {
      if (published.has(pagePath)) return "page" as const;
      const attachmentId = path.basename(pagePath, ".html");
      const threads = yield* sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads
    `;
      const segment = parseThreadSegmentFromAttachmentId(attachmentId);
      for (const { threadId } of threads) {
        if (segment === null || toSafeThreadAttachmentSegment(threadId) !== segment) continue;
        const calls = yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND type = 'dynamic_tool'
          AND instr(payload_json, ${attachmentId}) > 0
      `;
        const isPage = calls.some(({ payload }) =>
          Option.exists(
            decodeToolCall(payload),
            (call) => htmlRenderFromToolItem(call)?.attachmentId === attachmentId,
          ),
        );
        if (isPage) {
          keepNewest(published, pagePath, true);
          return "page" as const;
        }
        const held = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
          AND json_extract(payload_json, '$.composerPanel.panel.page.attachmentId') = ${attachmentId}
      `;
        if (held.length > 0) return "panel" as const;
      }
      return undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const layouts = Effect.fn("StillCopies.layouts")(function* (
    pagePath: string,
    origin: StillPageOrigin = "thread",
  ) {
    if (origin === "thread" && !isPageFile(pagePath)) return "never";
    const kept = yield* storedLayouts(pagePath);
    if (Option.isSome(kept)) return kept.value;
    const kind =
      origin === "thread"
        ? yield* publishedAs(pagePath)
        : origin === "mail-panel"
          ? "panel"
          : "page";
    if (kind === undefined) return "never";
    const failure = yield* answerWhileFailed(pagePath);
    if (failure !== undefined) return failure;
    const drawing = yield* queue(pagePath, kind === "panel");
    if (waiting.has(drawing)) lookedAt.add(drawing);
    return yield* Deferred.await(drawing.answer);
  });

  const draw = Effect.fn("StillCopies.draw")(function* (
    pagePath: string,
    origin: StillPageOrigin = "thread",
  ) {
    if (origin === "thread") keepNewest(published, pagePath, true);
    if (Option.isSome(yield* storedLayouts(pagePath))) return;
    if ((yield* answerWhileFailed(pagePath)) !== undefined) return;
    yield* queue(pagePath, origin === "mail-panel");
  });

  return StillCopies.of({ draw, layouts, copies });
});

export const layer = Layer.effect(StillCopies, make);

export const layerEmpty = Layer.succeed(
  StillCopies,
  StillCopies.of({
    draw: Effect.fn("StillCopies.draw")(function () {
      return Effect.void;
    }),
    layouts: Effect.fn("StillCopies.layouts")(function () {
      return Effect.succeed("never" as const);
    }),
    copies: Effect.fn("StillCopies.copies")(function () {
      return Effect.succeedNone;
    }),
  }),
);

const STILL_WAIT = "500 millis";
const STILL_HEADERS = {
  "cache-control": "private, max-age=3600",
  "x-content-type-options": "nosniff",
};

export const stillResponse = Effect.fn("StillCopies.stillResponse")(function* (
  pagePath: string,
  params: URLSearchParams,
  origin: StillPageOrigin = "thread",
) {
  const stillCopies = yield* StillCopies;
  const index = params.get(HTML_RENDER_STILL_PARAM);
  const drawn = index ? yield* stillCopies.copies(pagePath, origin) : Option.none();
  if (Option.isSome(drawn)) {
    const { copies, pictures } = drawn.value;
    const copy = copies[Number(index)];
    return copy === undefined
      ? HttpServerResponse.empty({ status: 404, headers: { "cache-control": "no-store" } })
      : HttpServerResponse.text(
          htmlRenderStillDocument(copy, pictures, params.get(HTML_RENDER_STILL_THEME_PARAM)),
          {
            contentType: "text/html; charset=utf-8",
            headers: {
              ...STILL_HEADERS,
              "content-security-policy": `${HTML_RENDER_STILL_POLICY}; sandbox`,
            },
          },
        );
  }
  const layouts = yield* stillCopies
    .layouts(pagePath, origin)
    .pipe(Effect.timeoutOption(STILL_WAIT));
  const answer = Option.getOrElse(layouts, () => "later" as const);
  if (answer === "later" || (index && answer !== "never")) {
    return HttpServerResponse.empty({ status: 202, headers: { "cache-control": "no-store" } });
  }
  if (answer === "never") {
    return HttpServerResponse.empty({ status: 204, headers: { "cache-control": "no-store" } });
  }
  return HttpServerResponse.jsonUnsafe(answer, { headers: STILL_HEADERS });
});
