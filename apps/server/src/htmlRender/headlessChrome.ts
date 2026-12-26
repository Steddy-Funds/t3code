import {
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_STILL_CLEAN_SCRIPT,
  HTML_RENDER_STILL_HOOKS_SCRIPT,
  HTML_RENDER_STILL_LAYOUTS,
  HTML_RENDER_STILL_POLICY,
  HTML_RENDER_STILL_SCRIPT,
  HTML_RENDER_STILL_THEME_PART,
  htmlRenderStillDocument,
  htmlRenderThemeFragment,
  type HtmlRenderStill,
  type HtmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import type { ThemeAppearance } from "@t3tools/shared/themePalettes";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { publicProxy } from "./publicProxy.ts";

export class HtmlRenderBrowserError extends Schema.TaggedError<HtmlRenderBrowserError>()(
  "HtmlRenderBrowserError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    output: Schema.optional(Schema.String),
    exitCode: Schema.optional(Schema.Number),
    signal: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const exit =
      this.exitCode !== undefined
        ? ` (exit code ${this.exitCode})`
        : this.signal !== undefined
          ? ` (signal ${this.signal})`
          : "";
    return `Headless Chrome could not render the page: ${this.reason}${exit}.`;
  }
}

export class HtmlRenderStillError extends Schema.TaggedError<HtmlRenderStillError>()(
  "HtmlRenderStillError",
  { reason: Schema.Literals(["too large", "not a page", "not clean"]) },
) {
  override get message(): string {
    return `This page can have no still copy: ${this.reason}.`;
  }
}

type BrowserFailure = HtmlRenderBrowserError;

export interface ConsoleMessage {
  readonly level: "log" | "info" | "warning" | "error";
  readonly text: string;
}

const MAX_CONSOLE_MESSAGES = 20;
const MAX_CONSOLE_TEXT_CHARS = 500;
const VIEWPORT_HEIGHT = 800;
const MAX_CAPTURE_HEIGHT = 4_000;
const CAPTURE_TIMEOUT = "20 seconds";
// Chrome blocks file access; images arrive inlined. Browser-only .localhost permits secure contexts and HTTP resources.
// publicProxy blocks local networks; pinning the main frame and forbidding popups keeps captures on the page.
const PAGE_ORIGIN = "http://t3-page.localhost";
const PAGE_URL = `${PAGE_ORIGIN}/page.html`;
const PAGE_NAME = "page.html";
const MEASURE_CONCURRENCY = 3;
const MAX_STILL_FILE_CHARS = 12 * 1024 * 1024;
const MAX_STILL_FONTS = 12;

const textEncoder = new TextEncoder();

// Pages reach 25 MiB; use Node's encoder.
const pageBody = (html: string) =>
  Buffer.from(Buffer.from(html, "utf8").toString("base64"), "latin1");

const CdpMessage = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Number),
    method: Schema.optional(Schema.String),
    sessionId: Schema.optional(Schema.String),
    params: Schema.optional(Schema.Unknown),
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Struct({ message: Schema.String })),
  }),
);
const decodeCdpMessage = Schema.decodeUnknownOption(CdpMessage);
const encodeCdpCommand = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const RemoteObject = Schema.Struct({
  type: Schema.String,
  value: Schema.optional(Schema.Unknown),
  description: Schema.optional(Schema.String),
});
const decodeConsoleApiCalled = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String, args: Schema.Array(RemoteObject) }),
);
const decodeExceptionThrown = Schema.decodeUnknownOption(
  Schema.Struct({
    exceptionDetails: Schema.Struct({
      text: Schema.String,
      exception: Schema.optional(RemoteObject),
    }),
  }),
);
const decodeRequestPaused = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: Schema.String,
    request: Schema.Struct({ url: Schema.String }),
    frameId: Schema.optional(Schema.String),
    resourceType: Schema.optional(Schema.String),
  }),
);
const decodeLogEntryAdded = Schema.decodeUnknownOption(
  Schema.Struct({
    entry: Schema.Struct({
      level: Schema.String,
      text: Schema.String,
      url: Schema.optional(Schema.String),
    }),
  }),
);

const clipConsoleText = (text: string) => {
  if (text.length <= MAX_CONSOLE_TEXT_CHARS) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(MAX_CONSOLE_TEXT_CHARS - 1);
  const end =
    last >= 0xd800 && last <= 0xdbff ? MAX_CONSOLE_TEXT_CHARS - 1 : MAX_CONSOLE_TEXT_CHARS;
  return `${text.slice(0, end)}…`;
};

const remoteObjectText = (value: typeof RemoteObject.Type) =>
  typeof value.value === "string"
    ? value.value
    : (value.description ?? (value.value === undefined ? value.type : String(value.value)));

const CONSOLE_LEVELS: Readonly<Record<string, ConsoleMessage["level"]>> = {
  log: "log",
  debug: "log",
  dir: "log",
  dirxml: "log",
  table: "log",
  trace: "log",
  info: "info",
  warning: "warning",
  error: "error",
  assert: "error",
};

const consoleMessageFromEvent = (method: string, params: unknown): ConsoleMessage | undefined => {
  if (method === "Runtime.consoleAPICalled") {
    const event = Option.getOrUndefined(decodeConsoleApiCalled(params));
    const level = event === undefined ? undefined : CONSOLE_LEVELS[event.type];
    return event && level ? { level, text: event.args.map(remoteObjectText).join(" ") } : undefined;
  }
  if (method === "Runtime.exceptionThrown") {
    const details = Option.getOrUndefined(decodeExceptionThrown(params))?.exceptionDetails;
    return details
      ? { level: "error", text: details.exception?.description ?? details.text }
      : undefined;
  }
  if (method === "Log.entryAdded") {
    const entry = Option.getOrUndefined(decodeLogEntryAdded(params))?.entry;
    return entry && (entry.level === "error" || entry.level === "warning")
      ? { level: entry.level, text: entry.url ? `${entry.text} ${entry.url}` : entry.text }
      : undefined;
  }
  return undefined;
};

// Wait for fonts and two paint frames to capture late layout.
const SETTLE_EXPRESSION =
  "document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))";
// scrollHeight is at least viewport height; use the root box for shorter pages.
const MEASURE_EXPRESSION =
  "(() => { const root = document.documentElement; return root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height; })()";

const Ignored = Schema.Unknown;
const Navigation = Schema.Struct({ errorText: Schema.optional(Schema.String) });
const ResourceTree = Schema.Struct({
  frameTree: Schema.Struct({
    resources: Schema.Array(
      Schema.Struct({ url: Schema.String, type: Schema.String, mimeType: Schema.String }),
    ),
  }),
});
const ResourceContent = Schema.Struct({ content: Schema.String, base64Encoded: Schema.Boolean });
const Box = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});

// Effect's spawner names the signal that ended a child only in its error message.
const EXIT_SIGNAL = /signal: '(SIG[A-Z0-9]+)'/;

interface PageEvents {
  readonly mainFrameId: string;
  readonly policy: string | undefined;
  body: Uint8Array | undefined;
  loaded: Deferred.Deferred<void, BrowserFailure> | undefined;
  readonly consoleMessages: Array<ConsoleMessage>;
  omittedConsoleMessages: number;
}

// CDP pipe uses fd 3 in, fd 4 out and NUL-delimited JSON.
const launchBrowser = Effect.fnUntraced(function* (input: {
  readonly executable: string;
  readonly noSandbox: boolean;
  readonly profileDirectory: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const proxy = yield* publicProxy.pipe(
    Effect.mapError(
      (cause) => new HtmlRenderBrowserError({ reason: "the preview proxy could not start", cause }),
    ),
  );
  const outgoing = yield* Queue.unbounded<Uint8Array>();
  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        input.executable,
        [
          "--headless=new",
          "--remote-debugging-pipe",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-gpu",
          "--hide-scrollbars",
          "--mute-audio",
          "--block-new-web-contents",
          `--proxy-server=socks5://127.0.0.1:${proxy.port}`,
          // Loopback would otherwise skip the proxy.
          "--proxy-bypass-list=<-loopback>",
          // WebRTC would otherwise send UDP, which no proxy carries.
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          ...(input.noSandbox ? ["--no-sandbox"] : []),
          `--user-data-dir=${input.profileDirectory}`,
          "about:blank",
        ],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          forceKillAfter: "2 seconds",
          additionalFds: {
            fd3: { type: "input", stream: Stream.fromQueue(outgoing) },
            fd4: { type: "output" },
          },
        },
      ),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new HtmlRenderBrowserError({ reason: "the browser could not be started", cause }),
      ),
      // Node throws some spawn errors synchronously, such as `spawn UNKNOWN`
      // when policy blocks the executable; `mapError` cannot catch those.
      Effect.catchDefect((cause) =>
        Effect.fail(
          new HtmlRenderBrowserError({ reason: "the browser could not be started", cause }),
        ),
      ),
    );

  let stderrTail = "";
  const stderrReader = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((text) =>
      Effect.sync(() => {
        stderrTail = (stderrTail + text).slice(-2_048);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const pending = new Map<
    number,
    { readonly method: string; readonly reply: Deferred.Deferred<unknown, BrowserFailure> }
  >();
  const pages = new Map<string, PageEvents>();
  let disconnected: BrowserFailure | undefined;
  let nextId = 0;

  const post = (method: string, params: Record<string, unknown>, sessionId?: string) =>
    Queue.offer(
      outgoing,
      new TextEncoder().encode(
        `${encodeCdpCommand({ id: ++nextId, method, params, sessionId })}\0`,
      ),
    ).pipe(Effect.asVoid);

  // Queue shared body bytes between JSON halves to avoid copies across capture widths.
  const fulfillPage = (
    sessionId: string,
    requestId: string,
    { body, policy }: { readonly body: Uint8Array; readonly policy: string | undefined },
  ) => {
    const headers = [
      { name: "Content-Type", value: "text/html; charset=utf-8" },
      ...(policy === undefined ? [] : [{ name: "Content-Security-Policy", value: policy }]),
    ];
    return Queue.offerAll(outgoing, [
      textEncoder.encode(
        `{"id":${++nextId},"sessionId":${JSON.stringify(sessionId)},"method":"Fetch.fulfillRequest","params":{"requestId":${JSON.stringify(requestId)},"responseCode":200,"responseHeaders":${JSON.stringify(headers)},"body":"`,
      ),
      body,
      textEncoder.encode('"}}\0'),
    ]).pipe(Effect.asVoid);
  };

  // Incoming messages share the session span; frame acknowledgements are frequent.
  const receive = Effect.fnUntraced(function* (raw: string) {
    const message = Option.getOrUndefined(decodeCdpMessage(raw));
    if (message?.id !== undefined) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (!waiter) return yield* Effect.void;
      return yield* message.error
        ? Deferred.fail(
            waiter.reply,
            new HtmlRenderBrowserError({
              reason: `${waiter.method} failed`,
              cause: message.error.message,
            }),
          )
        : Deferred.succeed(waiter.reply, message.result);
    }
    const sessionId = message?.sessionId;
    const page = sessionId === undefined ? undefined : pages.get(sessionId);
    if (sessionId === undefined || !page || !message?.method) return yield* Effect.void;
    if (message.method === "Page.loadEventFired") {
      return yield* page.loaded ? Deferred.succeed(page.loaded, undefined) : Effect.void;
    }
    if (message.method === "Fetch.requestPaused") {
      const paused = Option.getOrUndefined(decodeRequestPaused(message.params));
      if (!paused) return yield* Effect.void;
      const body = page.body;
      const url = paused.request.url.split("#", 1)[0]!;
      if (url === PAGE_URL && body !== undefined) {
        return yield* fulfillPage(sessionId, paused.requestId, { body, policy: page.policy });
      }
      // Subframes may show other sites covered by Local Network Access; the main frame stays on T3's page.
      const otherSiteFrame =
        paused.resourceType === "Document" &&
        paused.frameId !== page.mainFrameId &&
        !url.startsWith(`${PAGE_ORIGIN}/`);
      return yield* otherSiteFrame
        ? post("Fetch.continueRequest", { requestId: paused.requestId }, sessionId)
        : post(
            "Fetch.failRequest",
            { requestId: paused.requestId, errorReason: "AccessDenied" },
            sessionId,
          );
    }
    const consoleMessage = consoleMessageFromEvent(message.method, message.params);
    if (!consoleMessage) return yield* Effect.void;
    if (page.consoleMessages.length >= MAX_CONSOLE_MESSAGES) {
      page.omittedConsoleMessages += 1;
      return yield* Effect.void;
    }
    page.consoleMessages.push({
      level: consoleMessage.level,
      text: clipConsoleText(consoleMessage.text.replaceAll(PAGE_URL, PAGE_NAME)),
    });
    return yield* Effect.void;
  });

  // Startup aborts close the pipe; let stderr drain to recover the reason.
  const disconnect = Effect.gen(function* () {
    yield* Fiber.await(stderrReader).pipe(Effect.timeout("1 second"), Effect.ignore);
    const exit = yield* child.exitCode.pipe(
      Effect.map((code): { exitCode?: number; signal?: string; cause?: unknown } => ({
        exitCode: code,
      })),
      Effect.catch((error) => {
        const signal = EXIT_SIGNAL.exec(String(error.cause))?.[1];
        return Effect.succeed(signal === undefined ? { cause: error } : { signal, cause: error });
      }),
      Effect.timeoutOption("1 second"),
    );
    const error = new HtmlRenderBrowserError({
      reason: "the browser exited unexpectedly",
      output: stderrTail,
      ...Option.getOrElse(exit, () => ({})),
    });
    disconnected = error;
    const waiters = [...pending.values()];
    pending.clear();
    yield* Effect.forEach(waiters, ({ reply }) => Deferred.fail(reply, error), { discard: true });
    yield* Effect.forEach(
      pages.values(),
      (page) => (page.loaded ? Deferred.fail(page.loaded, error) : Effect.void),
      { discard: true },
    );
  });

  // Chunks may split messages; screenshot replies span many chunks.
  let partial: Array<string> = [];
  yield* child.getOutputFd(4).pipe(
    Stream.decodeText(),
    Stream.runForEach((text) => {
      const complete: Array<string> = [];
      let start = 0;
      for (let end = text.indexOf("\0"); end !== -1; end = text.indexOf("\0", start)) {
        partial.push(text.slice(start, end));
        complete.push(partial.join(""));
        partial = [];
        start = end + 1;
      }
      if (start < text.length) partial.push(text.slice(start));
      return Effect.forEach(complete, receive, { discard: true });
    }),
    Effect.ignore,
    Effect.andThen(disconnect),
    Effect.forkScoped,
  );

  // Signals can miss a confined browser (AppArmor in LXC), so ask it to quit first.
  // Runs before the spawn's release, which still signals a browser that stays up.
  yield* Effect.addFinalizer(() =>
    disconnected
      ? Effect.void
      : post("Browser.close", {}).pipe(
          Effect.andThen(child.exitCode),
          Effect.timeout("2 seconds"),
          Effect.ignore,
        ),
  );

  const send = Effect.fn("headlessChrome.send")(function* <A>(
    method: string,
    params: Record<string, unknown>,
    result: Schema.Decoder<A>,
    sessionId?: string,
  ) {
    if (disconnected) return yield* disconnected;
    const id = ++nextId;
    const reply = yield* Deferred.make<unknown, BrowserFailure>();
    pending.set(id, { method, reply });
    const message = encodeCdpCommand({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    yield* Queue.offer(outgoing, new TextEncoder().encode(`${message}\0`));
    return yield* Deferred.await(reply).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(result)),
      Effect.mapError((error) =>
        error._tag === "HtmlRenderBrowserError"
          ? error
          : new HtmlRenderBrowserError({
              reason: `${method} returned an unexpected result`,
              cause: error,
            }),
      ),
    );
  });

  // Chrome's default context can stall Fetch interception during navigation.
  const { browserContextId } = yield* send(
    "Target.createBrowserContext",
    {},
    Schema.Struct({ browserContextId: Schema.String }),
  );

  const openPage = Effect.fnUntraced(function* (
    width: number,
    appearance: ThemeAppearance,
    still?: "draw" | "clean",
    policy?: string,
  ) {
    const { targetId } = yield* send(
      "Target.createTarget",
      { url: "about:blank", browserContextId },
      Schema.Struct({ targetId: Schema.String }),
    );
    const { sessionId } = yield* send(
      "Target.attachToTarget",
      { targetId, flatten: true },
      Schema.Struct({ sessionId: Schema.String }),
    );
    const events: PageEvents = {
      // A page target's id is its main frame's id.
      mainFrameId: targetId,
      policy: still === "clean" ? HTML_RENDER_STILL_POLICY : policy,
      body: undefined,
      loaded: undefined,
      consoleMessages: [],
      omittedConsoleMessages: 0,
    };
    pages.set(sessionId, events);
    yield* send("Page.enable", {}, Ignored, sessionId);
    yield* send("Runtime.enable", {}, Ignored, sessionId);
    yield* send("Log.enable", {}, Ignored, sessionId);
    yield* send(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: appearance }] },
      Ignored,
      sessionId,
    );
    // Previews have no use for WebRTC, whose ICE servers can make the browser
    // resolve names outside the proxy. Runs before page scripts in every frame.
    yield* send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;${still === "draw" ? HTML_RENDER_STILL_HOOKS_SCRIPT : ""}`,
        runImmediately: true,
      },
      Ignored,
      sessionId,
    );
    // Intercept T3's page and all document navigations to keep the main frame on it.
    yield* send(
      "Fetch.enable",
      {
        patterns: [
          { urlPattern: `${PAGE_ORIGIN}/*` },
          { urlPattern: "*", resourceType: "Document" },
        ],
      },
      Ignored,
      sessionId,
    );
    const resize = (width: number, height: number) =>
      send(
        "Emulation.setDeviceMetricsOverride",
        { width, height, deviceScaleFactor: still === "draw" ? STILL_SCALE : 1, mobile: false },
        Ignored,
        sessionId,
      );
    yield* resize(width, VIEWPORT_HEIGHT);

    const evaluate = <A>(expression: string, value: Schema.Decoder<A>, contextId?: number) =>
      send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true, contextId },
        Schema.Struct({ result: Schema.Struct({ value }) }),
        sessionId,
      ).pipe(Effect.map(({ result }) => result.value));

    const run = (expression: string, contextId?: number) =>
      send("Runtime.evaluate", { expression, awaitPromise: true, contextId }, Ignored, sessionId);

    const measure = Effect.gen(function* () {
      yield* run(SETTLE_EXPRESSION);
      return Math.max(0, Math.ceil(yield* evaluate(MEASURE_EXPRESSION, Schema.Finite)));
    });

    const load = Effect.fnUntraced(function* (body: Uint8Array, urlFragment: string) {
      const loaded = yield* Deferred.make<void, BrowserFailure>();
      events.body = body;
      events.loaded = loaded;
      const navigation = yield* send(
        "Page.navigate",
        { url: `${PAGE_URL}${urlFragment}` },
        Navigation,
        sessionId,
      );
      if (navigation.errorText) {
        return yield* new HtmlRenderBrowserError({ reason: "the page could not be opened" });
      }
      yield* Deferred.await(loaded);
      return yield* measure;
    });

    const screenshot = (box: typeof Box.Type) =>
      send(
        "Page.captureScreenshot",
        { format: "png", captureBeyondViewport: true, clip: { ...box, scale: 1 } },
        Schema.Struct({ data: Schema.String }),
        sessionId,
      ).pipe(Effect.map(({ data }) => data));

    const isolate = Effect.gen(function* () {
      const { executionContextId } = yield* send(
        "Page.createIsolatedWorld",
        { frameId: targetId, worldName: "t3-still" },
        Schema.Struct({ executionContextId: Schema.Int }),
        sessionId,
      );
      yield* run(HTML_RENDER_STILL_SCRIPT, executionContextId);
      return <A>(expression: string, value: Schema.Decoder<A>) =>
        evaluate(expression, value, executionContextId);
    });

    const loadedFiles = Effect.gen(function* () {
      const tree = yield* send("Page.getResourceTree", {}, ResourceTree, sessionId);
      const sheets: Record<string, string> = {};
      const files: Record<string, string> = {};
      const fonts: Array<string> = [];
      let room = MAX_STILL_FILE_CHARS;
      for (const { mimeType, type, url } of tree.frameTree.resources) {
        if (!/^https?:/.test(url)) continue;
        if (type === "Font" && fonts.length < MAX_STILL_FONTS) fonts.push(url);
        if (type !== "Stylesheet" && type !== "Image") continue;
        const found = yield* send(
          "Page.getResourceContent",
          { frameId: targetId, url },
          ResourceContent,
          sessionId,
        ).pipe(Effect.option);
        if (Option.isNone(found) || found.value.content.length > room) continue;
        const { base64Encoded, content } = found.value;
        room -= content.length;
        if (type === "Stylesheet") {
          sheets[url] = base64Encoded ? Buffer.from(content, "base64").toString("utf8") : content;
        } else if (/^[\w.+/-]+$/.test(mimeType)) {
          const data = base64Encoded ? content : Buffer.from(content, "utf8").toString("base64");
          files[url] = `data:${mimeType};base64,${data}`;
        }
      }
      return { sheets, files, fonts };
    });

    const consoleMessages = (): ReadonlyArray<ConsoleMessage> =>
      events.omittedConsoleMessages === 0
        ? [...events.consoleMessages]
        : [
            ...events.consoleMessages,
            {
              level: "warning",
              text: `${events.omittedConsoleMessages} more console messages were omitted.`,
            },
          ];

    const close = send("Target.closeTarget", { targetId }, Ignored).pipe(
      Effect.ensuring(Effect.sync(() => pages.delete(sessionId))),
      Effect.ignore,
    );

    return {
      load,
      resize,
      measure,
      run,
      evaluate,
      isolate,
      loadedFiles,
      screenshot,
      consoleMessages,
      close,
    };
  });

  // Each capture opens one page per browser, so this note belongs to that page alone.
  const fakeIpNote = (): ReadonlyArray<ConsoleMessage> =>
    [...proxy.fakeIpHosts].map(([host, address]) => ({
      level: "warning",
      text: clipConsoleText(
        `DNS returned blocked 198.18.0.0/15 addresses, which may come from Clash or Mihomo fake-IP DNS. Inline the resource, add its host to fake-ip-filter, or switch DNS to redir-host. Affected host: ${host} (${address})`,
      ),
    }));

  return { openPage, fakeIpNote };
});

const scratchDirectory = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix: "t3-html-preview-" }),
    (directory) => fileSystem.remove(directory, { recursive: true }).pipe(Effect.ignore),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new HtmlRenderBrowserError({ reason: "a temporary directory could not be created", cause }),
    ),
  );
});

export const captureHtmlScreenshot = Effect.fn("headlessChrome.captureHtmlScreenshot")(
  function* (input: {
    readonly executable: string;
    readonly noSandbox: boolean;
    readonly html: string;
    readonly width: number;
    readonly urlFragment: string;
    readonly appearance: ThemeAppearance;
  }) {
    const path = yield* Path.Path;
    const directory = yield* scratchDirectory;
    const browser = yield* launchBrowser({
      executable: input.executable,
      noSandbox: input.noSandbox,
      profileDirectory: path.join(directory, "profile"),
    });
    const page = yield* browser.openPage(input.width, input.appearance);
    const contentHeight = yield* page.load(pageBody(input.html), input.urlFragment);
    const capturedHeight = Math.max(1, Math.min(contentHeight, MAX_CAPTURE_HEIGHT));
    const png = yield* page.screenshot({ x: 0, y: 0, width: input.width, height: capturedHeight });
    return {
      png,
      contentHeight,
      capturedHeight,
      consoleMessages: [...page.consoleMessages(), ...browser.fakeIpNote()],
    };
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: CAPTURE_TIMEOUT,
    orElse: () =>
      Effect.fail(
        new HtmlRenderBrowserError({
          reason: `the page did not finish loading within ${CAPTURE_TIMEOUT}`,
        }),
      ),
  }),
);

/** Fresh load per width, since pages may lay out only at load. */
export const measureHtmlHeights = Effect.fn("headlessChrome.measureHtmlHeights")(function* (input: {
  readonly executable: string;
  readonly noSandbox: boolean;
  readonly html: string;
  readonly widths: ReadonlyArray<number>;
  readonly urlFragment: string;
}) {
  const path = yield* Path.Path;
  const directory = yield* scratchDirectory;
  const browser = yield* launchBrowser({
    executable: input.executable,
    noSandbox: input.noSandbox,
    profileDirectory: path.join(directory, "profile"),
  });
  const body = pageBody(input.html);
  return yield* Effect.forEach(
    input.widths,
    (width) =>
      browser.openPage(width, "dark").pipe(
        Effect.flatMap((page) =>
          page.load(body, input.urlFragment).pipe(Effect.ensuring(page.close)),
        ),
        Effect.map((height) => [width, height] as const),
      ),
    { concurrency: MEASURE_CONCURRENCY },
  );
}, Effect.scoped);

const STILL_TIMEOUT = "90 seconds";
const STILL_LOAD_TIMEOUT = "8 seconds";
const STILL_SETTLE_TIMEOUT = "6 seconds";
const MAX_STILL_CHARS = 16 * 1024 * 1024;
const MAX_STILL_PICTURES = 24;
const MAX_STILL_PICTURE_PIXELS = 8_000_000;
const MAX_STILL_PICTURE_CHARS = 8 * 1024 * 1024;
const STILL_SCALE = 2;
const PICTURE_DATA = ";base64,";
const PICTURE_TYPE = /data:(?:image|font|application)\/[\w.+-]{1,80}$/;
const MIN_KEPT_PICTURE_CHARS = 1024;
const WIDER_TEXT_EXPRESSION = "document.documentElement.style.letterSpacing = '0.012em'";
const NORMAL_TEXT_EXPRESSION = "document.documentElement.style.letterSpacing = ''";

function replacePictures(markup: string, replacement: (picture: string) => string) {
  const parts: Array<string> = [];
  const dataEnd = /[^A-Za-z0-9+/=]/g;
  let kept = 0;
  let found = markup.indexOf(PICTURE_DATA);
  while (found !== -1) {
    dataEnd.lastIndex = found + PICTURE_DATA.length;
    const end = dataEnd.exec(markup)?.index ?? markup.length;
    const type = PICTURE_TYPE.exec(markup.slice(Math.max(kept, found - 100), found))?.[0];
    if (type !== undefined && end - found >= MIN_KEPT_PICTURE_CHARS) {
      const start = found - type.length;
      parts.push(markup.slice(kept, start), replacement(markup.slice(start, end)));
      kept = end;
    }
    found = markup.indexOf(PICTURE_DATA, end);
  }
  return [...parts, markup.slice(kept)].join("");
}

export interface DrawnStill extends HtmlRenderStill {
  readonly copies: ReadonlyArray<ReadonlyArray<string | number>>;
  readonly pictures: ReadonlyArray<string>;
}

const RANDOM_EXPRESSION = "crypto.getRandomValues(new Uint32Array(4)).join('')";
const stillThemeText = (theme: HtmlRenderTheme) => JSON.stringify(theme);
const calling = (name: string, ...values: ReadonlyArray<unknown>) =>
  `${name}(${values.map((value) => JSON.stringify(value)).join(", ")})`;
const upTo = (length: number, expression: string) =>
  `((value) => value !== null && value.length > ${length} ? null : value)(${expression})`;

function sizeWithSharedPictures(copies: ReadonlyArray<string>) {
  const pictures = new Set<string>();
  const markup = [...new Set(copies)].map((copy) =>
    replacePictures(copy, (picture) => {
      pictures.add(picture);
      return "";
    }),
  );
  return [...markup, ...pictures].reduce((sum, part) => sum + part.length, 0);
}

export const drawStill = Effect.fn("headlessChrome.drawStill")(
  function* (input: {
    readonly executable: string;
    readonly noSandbox: boolean;
    readonly html: string;
    readonly policy: string | undefined;
    readonly widths: ReadonlyArray<number>;
    readonly themes: Readonly<Record<ThemeAppearance, HtmlRenderTheme>>;
  }) {
    const path = yield* Path.Path;
    const directory = yield* scratchDirectory;
    const browser = yield* launchBrowser({
      executable: input.executable,
      noSandbox: input.noSandbox,
      profileDirectory: path.join(directory, "profile"),
    });
    const body = pageBody(input.html);

    const draw = Effect.fnUntraced(function* (appearance: ThemeAppearance, width: number) {
      const page = yield* browser.openPage(width, appearance, "draw", input.policy);
      return yield* Effect.gen(function* () {
        const loaded = yield* page
          .load(body, htmlRenderThemeFragment(input.themes[appearance]))
          .pipe(Effect.timeoutOption(STILL_LOAD_TIMEOUT));
        const height = Option.getOrElse(loaded, () => 0);
        yield* page.resize(
          width,
          Math.min(HTML_RENDER_MAX_FIT_HEIGHT, Math.max(VIEWPORT_HEIGHT, height)),
        );
        yield* page.run("t3Still.settled()").pipe(Effect.timeoutOption(STILL_SETTLE_TIMEOUT));
        const files = yield* page.loadedFiles;
        const evaluateApart = yield* page.isolate;
        const boxes = yield* evaluateApart(calling("t3Still.freeze", files), Schema.Array(Box));
        let pixels = 0;
        const pictures = yield* Effect.forEach(boxes.slice(0, MAX_STILL_PICTURES), (box) => {
          const x = Math.max(0, box.x);
          const y = Math.max(0, box.y);
          const shown = {
            x,
            y,
            width: Math.min(width, box.x + box.width) - x,
            height: Math.min(HTML_RENDER_MAX_FIT_HEIGHT, box.y + box.height) - y,
          };
          if (shown.width <= 0 || shown.height <= 0) return Effect.succeed(null);
          pixels += shown.width * shown.height * STILL_SCALE ** 2;
          if (pixels > MAX_STILL_PICTURE_PIXELS) return Effect.succeed(null);
          return page
            .screenshot(shown)
            .pipe(Effect.map((data) => (data.length > MAX_STILL_PICTURE_CHARS ? null : data)));
        });
        const copy = yield* evaluateApart(
          upTo(MAX_STILL_CHARS, calling("t3Still.copy", pictures)),
          Schema.NullOr(Schema.String),
        );
        return copy ?? (yield* new HtmlRenderStillError({ reason: "too large" }));
      }).pipe(Effect.ensuring(page.close));
    });

    const pictures = new Map<string, number>();
    const withoutPictures = (copy: string, reference: string) =>
      replacePictures(copy, (picture) => {
        const index = pictures.get(picture) ?? pictures.size;
        pictures.set(picture, index);
        return `${reference}${index}-`;
      });
    const partsOf = (markup: string, reference: string) =>
      markup
        .split(new RegExp(`${reference}(theme|\\d+)-`))
        .map((part, index) =>
          index % 2 === 0 ? part : part === "theme" ? HTML_RENDER_STILL_THEME_PART : Number(part),
        );

    const clean = Effect.fnUntraced(function* (drawn: ReadonlyArray<string>) {
      const page = yield* browser.openPage(input.widths[0]!, "dark", "clean");
      return yield* Effect.gen(function* () {
        yield* page.load(pageBody("<!doctype html>"), "");
        yield* page.run(HTML_RENDER_STILL_CLEAN_SCRIPT);
        const reference = `t3-still-${yield* page.evaluate(RANDOM_EXPRESSION, Schema.String)}-`;
        return yield* Effect.forEach(drawn, (copy) =>
          page
            .evaluate(
              calling(
                "t3CleanStill",
                withoutPictures(copy, reference),
                reference,
                HTML_RENDER_STILL_POLICY,
              ),
              Schema.NullOr(Schema.String),
            )
            .pipe(
              Effect.flatMap((markup) =>
                markup === null
                  ? Effect.fail(new HtmlRenderStillError({ reason: "not clean" }))
                  : Effect.succeed(partsOf(markup, reference)),
              ),
            ),
        );
      }).pipe(Effect.ensuring(page.close));
    });

    const measure = Effect.fnUntraced(function* (copy: ReadonlyArray<string | number>) {
      const page = yield* browser.openPage(input.widths[0]!, "dark", "clean");
      return yield* Effect.gen(function* () {
        const theme = stillThemeText(input.themes.dark);
        const shown = htmlRenderStillDocument(copy, [...pictures.keys()], theme);
        yield* page.load(pageBody(shown), "");
        const heights: Array<readonly [number, number]> = [];
        for (const width of input.widths) {
          yield* page.resize(width, VIEWPORT_HEIGHT);
          const height = yield* page.measure;
          yield* page.run(WIDER_TEXT_EXPRESSION);
          heights.push([width, Math.max(1, height, yield* page.measure)]);
          yield* page.run(NORMAL_TEXT_EXPRESSION);
        }
        return heights;
      }).pipe(Effect.ensuring(page.close));
    });

    const drawAll = (layouts: typeof HTML_RENDER_STILL_LAYOUTS) =>
      Effect.forEach(
        layouts,
        ([appearance, width]) =>
          draw(appearance, width).pipe(Effect.map((copy) => ({ appearance, width, copy }))),
        { concurrency: MEASURE_CONCURRENCY },
      );
    const first = yield* drawAll(HTML_RENDER_STILL_LAYOUTS.slice(0, 2));
    if (sizeWithSharedPictures(first.map(({ copy }) => copy)) > MAX_STILL_CHARS) {
      return yield* new HtmlRenderStillError({ reason: "too large" });
    }
    const all =
      first[0]!.copy === first[1]!.copy
        ? first
        : [...first, ...(yield* drawAll(HTML_RENDER_STILL_LAYOUTS.slice(2)))];

    const different = [...new Set(all.map(({ copy }) => copy))];
    const copies = yield* clean(different);
    const size =
      copies.flat().reduce<number>((sum, part) => sum + String(part).length, 0) +
      [...pictures.keys()].reduce((sum, picture) => sum + picture.length, 0);
    if (size > MAX_STILL_CHARS) return yield* new HtmlRenderStillError({ reason: "too large" });
    const heights = yield* Effect.forEach(copies, measure, { concurrency: MEASURE_CONCURRENCY });
    const drawn = all.map(
      ({ appearance, width, copy }) => [appearance, width, different.indexOf(copy)] as const,
    );
    return { drawn, heights, copies, pictures: [...pictures.keys()] } satisfies DrawnStill;
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: STILL_TIMEOUT,
    orElse: () =>
      Effect.fail(
        new HtmlRenderBrowserError({
          reason: `its still copy was not drawn within ${STILL_TIMEOUT}`,
        }),
      ),
  }),
);
