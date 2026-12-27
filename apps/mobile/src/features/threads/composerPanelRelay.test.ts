import { applyComposerPanelFill } from "@t3tools/shared/composerPanel";
import {
  COMPOSER_FILL_METHOD,
  htmlRenderComposerFillLimitMessage,
} from "@t3tools/shared/htmlRender";
import { expect, it } from "vite-plus/test";

import {
  canLoadComposerPanel,
  composerPanelRelayDocument,
  readComposerPanelRelay,
} from "./composerPanelRelay";

const src = "https://environment.test/api/assets/signed/panel.html";
const secret = "one-panel";
const fill = { jsonrpc: "2.0", method: COMPOSER_FILL_METHOD, params: { text: "Run tonight" } };

it("takes only a focused, activated fill from the panel frame, never an action or nested post", () => {
  const document = composerPanelRelayDocument(src, secret, "Schedule", "dark");
  const script = /<script>([\s\S]*)<\/script>/.exec(document)![1]!;
  const received: string[] = [];
  const postedToFrame: unknown[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const removed = { count: 0 };
  const frame = {
    src: "",
    contentWindow: {
      postMessage: (data: unknown) => postedToFrame.push(data),
    },
    setAttribute: () => {},
    addEventListener: (key: string, listener: (event: unknown) => void) =>
      listeners.set(`frame:${key}`, listener),
    remove: () => {
      removed.count += 1;
    },
  };
  const host = {
    documentElement: { style: { colorScheme: "dark" } },
    createElement: () => frame,
    activeElement: null as typeof frame | null,
    body: { append: () => {} },
    addEventListener: (key: string, listener: (event: unknown) => void) =>
      listeners.set(`doc:${key}`, listener),
  };
  const view: {
    ReactNativeWebView: { postMessage: (data: string) => void };
    addEventListener: (key: string, listener: (event: unknown) => void) => void;
    t3PostTheme?: (message: unknown) => void;
  } = {
    ReactNativeWebView: { postMessage: (data: string) => received.push(data) },
    addEventListener: (key: string, listener: (event: unknown) => void) =>
      listeners.set(key, listener),
  };
  const userActivation = { isActive: false };
  new Function("window", "document", "navigator", script)(view, host, { userActivation });
  expect(document).toContain(
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${src}; child-src ${src}; form-action 'none'; object-src 'none'; base-uri 'none'; webrtc 'block'">`,
  );
  expect(document).toContain('<meta name="color-scheme" content="dark">');
  expect(document).toContain(":root{color-scheme:dark}");
  expect(frame.src).toBe(src);
  const darkTheme = {
    jsonrpc: "2.0",
    method: "ui/notifications/host-context-changed",
    params: { theme: "dark" },
  };
  view.t3PostTheme?.(darkTheme);
  expect(postedToFrame).toHaveLength(0);
  listeners.get("frame:load")?.({});
  expect(postedToFrame).toEqual([darkTheme]);
  const lightTheme = {
    jsonrpc: "2.0",
    method: "ui/notifications/host-context-changed",
    params: { theme: "light" },
  };
  view.t3PostTheme?.(lightTheme);
  expect(postedToFrame).toEqual([darkTheme, lightTheme]);
  expect(host.documentElement.style.colorScheme).toBe("light");
  const post = (data: unknown, source: unknown = frame.contentWindow) =>
    listeners.get("message")!({ source, data });
  post(fill);
  host.activeElement = frame;
  post(fill);
  host.activeElement = null;
  userActivation.isActive = true;
  post(fill);
  host.activeElement = frame;
  post(fill, {});
  post({ ...fill, method: "message.dispatch" });
  post({ ...fill, method: "ui/open-link" });
  post({ ...fill, params: { text: 33 } });
  expect(received).toHaveLength(0);
  post(fill);
  expect(received.map((data) => readComposerPanelRelay(data, secret))).toEqual([
    { kind: "fill", text: "Run tonight" },
  ]);

  listeners.get("doc:securitypolicyviolation")?.({});
  expect(removed.count).toBe(1);
  expect(received.map((data) => readComposerPanelRelay(data, secret))).toEqual([
    { kind: "fill", text: "Run tonight" },
    { kind: "error" },
  ]);
  post(fill);
  expect(received).toHaveLength(2);
});

it("replaces an earlier pick with a mention fill and clears unchanged fills on refusal", () => {
  const relay = (text: string) =>
    readComposerPanelRelay(
      JSON.stringify({
        secret,
        message: { jsonrpc: "2.0", method: COMPOSER_FILL_METHOD, params: { text } },
      }),
      secret,
    );

  const firstEvent = relay("Assign to Kim");
  expect(firstEvent).toEqual({ kind: "fill", text: "Assign to Kim" });
  const first = applyComposerPanelFill("", (firstEvent as { text: string }).text, null);
  expect(first.text).toBe("Assign to Kim");

  const secondEvent = relay("Assign to @sam");
  expect(secondEvent).toEqual({ kind: "fill", text: "Assign to @\u2060sam" });
  const second = applyComposerPanelFill(
    first.text,
    (secondEvent as { text: string }).text,
    first.state,
  );
  expect(second.text).toBe("Assign to @\u2060sam");

  const refusedEvent = relay("[notes.md](dir/notes.md)");
  expect(refusedEvent).toEqual({ kind: "refused" });
  const cleared = applyComposerPanelFill(second.text, "", second.state);
  expect(cleared.text).toBe("");

  const edited = applyComposerPanelFill("Assign to Kim please", "", first.state);
  expect(edited.text).toBe("Assign to Kim please");
});

it("rejects a direct native post, stale relay, malformed payload and non-text action", () => {
  expect(readComposerPanelRelay("{", secret)).toBeUndefined();
  expect(readComposerPanelRelay(JSON.stringify(fill), secret)).toBeUndefined();
  expect(
    readComposerPanelRelay(JSON.stringify({ message: fill, secret: "old" }), secret),
  ).toBeUndefined();
  expect(
    readComposerPanelRelay(
      JSON.stringify({ message: { ...fill, method: "send" }, secret }),
      secret,
    ),
  ).toBeUndefined();
  expect(
    readComposerPanelRelay(
      JSON.stringify({ message: { ...fill, params: { text: "bad\0" } }, secret }),
      secret,
    ),
  ).toEqual({ kind: "refused" });
  expect(readComposerPanelRelay(JSON.stringify({ message: null, secret }), secret)).toEqual({
    kind: "error",
  });
});

it("forwards the initial and updated fill character limits to the panel frame", () => {
  const document = composerPanelRelayDocument(src, secret, "Schedule", "light", 120);
  const script = /<script>([\s\S]*)<\/script>/.exec(document)![1]!;
  const postedToFrame: unknown[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const frame = {
    src: "",
    contentWindow: { postMessage: (data: unknown) => postedToFrame.push(data) },
    setAttribute: () => {},
    addEventListener: (key: string, listener: (event: unknown) => void) =>
      listeners.set(`frame:${key}`, listener),
    remove: () => {},
  };
  const host = {
    documentElement: { style: { colorScheme: "light" } },
    createElement: () => frame,
    activeElement: null,
    body: { append: () => {} },
    addEventListener: () => {},
  };
  const view: {
    ReactNativeWebView: { postMessage: (data: string) => void };
    addEventListener: () => void;
    t3PostFillLimit?: (message: unknown) => void;
  } = {
    ReactNativeWebView: { postMessage: () => {} },
    addEventListener: () => {},
  };
  new Function("window", "document", "navigator", script)(view, host, {
    userActivation: { isActive: false },
  });
  expect(postedToFrame).toHaveLength(0);
  listeners.get("frame:load")?.({});
  expect(postedToFrame).toEqual([htmlRenderComposerFillLimitMessage(120)]);
  view.t3PostFillLimit?.(htmlRenderComposerFillLimitMessage(42));
  expect(postedToFrame).toEqual([
    htmlRenderComposerFillLimitMessage(120),
    htmlRenderComposerFillLimitMessage(42),
  ]);
});

it("keeps the panel on its own page", () => {
  expect(canLoadComposerPanel("about:blank", src)).toBe(true);
  expect(canLoadComposerPanel(`${src}#theme`, src)).toBe(true);
  expect(canLoadComposerPanel(`${src}?download`, src)).toBe(false);
  expect(canLoadComposerPanel("https://example.com/", src)).toBe(false);
  expect(canLoadComposerPanel("mailto:test@example.com", src)).toBe(false);
});
