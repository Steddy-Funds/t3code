import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  HTML_RENDER_MEASURE_FONTS,
  HTML_RENDER_MEASURE_WIDTHS,
  HTML_RENDER_STILL_PARAM,
  HTML_RENDER_STILL_THEME_PARAM,
  htmlRenderStillDocument,
  htmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import {
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
} from "@t3tools/shared/themePalettes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpServerResponse } from "effect/http";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { stillCopyPath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import * as HeadlessChrome from "./headlessChrome.ts";

const StoredStill = Schema.fromJsonString(
  Schema.Struct({
    drawn: Schema.Array(
      Schema.Tuple([Schema.Literals(["dark", "light"]), Schema.Finite, Schema.Int]),
    ),
    heights: Schema.Array(Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite]))),
    copies: Schema.Array(Schema.String),
  }),
);
const decodeStill = Schema.decodeUnknownEffect(StoredStill);
const encodeStill = Schema.encodeEffect(StoredStill);

const PUBLISHED_PAGE = /-html\.html$/;
const THEMES = {
  dark: htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark", HTML_RENDER_MEASURE_FONTS),
  light: htmlRenderTheme(T3_CODE_LIGHT_THEME_COLORS, "light", HTML_RENDER_MEASURE_FONTS),
};

export class StillCopies extends Context.Service<
  StillCopies,
  {
    readonly draw: (pagePath: string) => Effect.Effect<void>;
    readonly get: (pagePath: string) => Effect.Effect<Option.Option<HeadlessChrome.DrawnStill>>;
  }
>()("t3/htmlRender/StillCopies") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const scope = yield* Effect.scope;
  const oneAtATime = yield* Semaphore.make(1);
  const noSandbox = PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment);
  const drawing = new Map<string, Fiber.Fiber<Option.Option<HeadlessChrome.DrawnStill>>>();
  const undrawable = new Set<string>();

  const stored = (pagePath: string) =>
    fileSystem
      .readFileString(stillCopyPath(pagePath))
      .pipe(Effect.flatMap(decodeStill), Effect.option);

  const drawPage = Effect.fn("StillCopies.drawPage")(
    function* (pagePath: string) {
      const executable = yield* previewBrowser.installed;
      if (Option.isNone(executable)) return Option.none();
      const html = yield* fileSystem.readFileString(pagePath);
      const still = yield* HeadlessChrome.drawStill({
        executable: executable.value,
        noSandbox,
        html,
        widths: HTML_RENDER_MEASURE_WIDTHS,
        themes: THEMES,
      }).pipe(
        Effect.provideContext(services),
        Effect.tapError(() => Effect.sync(() => undrawable.add(pagePath))),
      );
      yield* writeFileStringAtomically({
        filePath: stillCopyPath(pagePath),
        contents: yield* encodeStill(still),
      }).pipe(Effect.provideContext(services));
      if (!(yield* fileSystem.exists(pagePath))) {
        yield* fileSystem.remove(stillCopyPath(pagePath), { force: true });
      }
      return Option.some(still);
    },
    oneAtATime.withPermits(1),
    Effect.catch((cause) =>
      Effect.logWarning("Could not draw a still copy of an HTML render.", { cause }).pipe(
        Effect.as(Option.none<HeadlessChrome.DrawnStill>()),
      ),
    ),
  );

  const start = Effect.fnUntraced(function* (pagePath: string) {
    const running = drawing.get(pagePath);
    if (running !== undefined) return running;
    const fiber = yield* drawPage(pagePath).pipe(
      Effect.ensuring(Effect.sync(() => drawing.delete(pagePath))),
      Effect.forkIn(scope),
    );
    drawing.set(pagePath, fiber);
    return fiber;
  }, Effect.uninterruptible);

  const isPublishedPage = (pagePath: string) =>
    PUBLISHED_PAGE.test(pagePath) &&
    path.dirname(pagePath) === path.resolve(config.attachmentsDir) &&
    !undrawable.has(pagePath);

  const get = Effect.fn("StillCopies.get")(function* (pagePath: string) {
    if (!isPublishedPage(pagePath)) return Option.none();
    const kept = yield* stored(pagePath);
    return Option.isSome(kept) ? kept : yield* Fiber.join(yield* start(pagePath));
  });

  const draw = Effect.fn("StillCopies.draw")(function* (pagePath: string) {
    yield* start(pagePath);
  });

  return StillCopies.of({ draw, get });
});

export const layer = Layer.effect(StillCopies, make);

const STILL_WAIT = "500 millis";
const STILL_HEADERS = {
  "cache-control": "private, max-age=3600",
  "x-content-type-options": "nosniff",
};

export const stillResponse = Effect.fn("StillCopies.stillResponse")(function* (
  pagePath: string,
  params: URLSearchParams,
) {
  const stillCopies = yield* StillCopies;
  const still = yield* stillCopies.get(pagePath).pipe(Effect.timeoutOption(STILL_WAIT));
  if (Option.isNone(still)) {
    return HttpServerResponse.empty({ status: 202, headers: { "cache-control": "no-store" } });
  }
  if (Option.isNone(still.value)) {
    return HttpServerResponse.empty({ status: 204, headers: { "cache-control": "no-store" } });
  }
  const { copies, drawn, heights } = still.value.value;
  const index = params.get(HTML_RENDER_STILL_PARAM);
  if (!index) return HttpServerResponse.jsonUnsafe({ drawn, heights }, { headers: STILL_HEADERS });
  const copy = copies[Number(index)];
  return copy === undefined
    ? HttpServerResponse.empty({ status: 404, headers: { "cache-control": "no-store" } })
    : HttpServerResponse.text(
        htmlRenderStillDocument(copy, params.get(HTML_RENDER_STILL_THEME_PARAM)),
        {
          contentType: "text/html; charset=utf-8",
          headers: { ...STILL_HEADERS, "content-security-policy": "sandbox; script-src 'none'" },
        },
      );
});
