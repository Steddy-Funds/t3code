import { FILE_PREVIEW_SCROLL_SCRIPT } from "@t3tools/shared/htmlRender";

import { randomUUID } from "./utils";

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const OPEN_METHOD = "t3/file-still/open";
const LEFT_METHOD = "t3/file-still/left";
const ACTIVE_ELEMENTS =
  "script, noscript, template, base, meta[http-equiv], object, embed, applet, portal, fencedframe, animate, animateTransform, animateMotion, set";
const ACTIVE_ATTRIBUTES: ReadonlySet<string> = new Set(["autofocus", "autoplay", "accesskey"]);
const LINK_ELEMENTS: ReadonlySet<string> = new Set(["a", "area"]);
const LINK_ATTRIBUTES: ReadonlySet<string> = new Set(["href", "xlink:href", "ping"]);
const MATHML_NAMESPACE = "http://www.w3.org/1998/Math/MathML";
const LINK_STYLE =
  ":where(a[data-t3-link]) { color: LinkText; text-decoration: underline; cursor: pointer }";
const VISIBLE_ELEMENTS = "img, svg, picture, video, table, hr, input, textarea, select, button";
const MAX_STYLESHEET_BYTES = 1024 * 1024;
const ASSET_FOLDER = /^\/api\/assets\/[^/]+\//;
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"'()]+))\s*\)/gi;
const ABSOLUTE_ADDRESS = /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i;
const CSS_DELIMITERS = /["'()\\*]/g;

const TAP_MAX_MS = 500;
const TAP_MAX_PX = 10;
const SCROLL_RUNS_ON_MS = 150;

const REPORT_TO_PARENT = `{
  const page = location.href;
  const report = (method) => parent.postMessage({ jsonrpc: "2.0", method, params: { page } }, "*");
  const open = (event) => {
    if (event.isTrusted) report("${OPEN_METHOD}");
  };
  const selection = () => String(getSelection());
  let selectedAtPress = "";
  let touch;
  let touchIsHandled = false;
  let scrolledAt = -Infinity;
  addEventListener("scroll", (event) => { scrolledAt = event.timeStamp; }, true);
  addEventListener("pointerdown", (event) => {
    const isTouch = event.pointerType === "touch" && event.isPrimary;
    touchIsHandled = isTouch && event.timeStamp - scrolledAt < ${SCROLL_RUNS_ON_MS};
    touch = isTouch && !touchIsHandled ? event : undefined;
    selectedAtPress = selection();
  }, true);
  addEventListener("pointercancel", () => { touch = undefined; }, true);
  addEventListener("pointerup", (event) => {
    if (touch?.pointerId !== event.pointerId) return;
    const distance = Math.hypot(event.clientX - touch.clientX, event.clientY - touch.clientY);
    if (event.timeStamp - touch.timeStamp > ${TAP_MAX_MS} || distance > ${TAP_MAX_PX}) return;
    touchIsHandled = true;
    open(event);
  }, true);
  addEventListener("click", (event) => {
    event.preventDefault();
    const hasSelectedText = selection() !== "" && selection() !== selectedAtPress;
    if (!touchIsHandled && !hasSelectedText) open(event);
  }, true);
  addEventListener("pagehide", () => report("${LEFT_METHOD}"));
}`;

export function readFileStillReport(data: unknown, src: string): "open" | "left" | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { method, params } = data as { readonly method?: unknown; readonly params?: unknown };
  if (typeof params !== "object" || params === null) return undefined;
  if (Reflect.get(params, "page") !== src) return undefined;
  return method === OPEN_METHOD ? "open" : method === LEFT_METHOD ? "left" : undefined;
}

function removeActiveParts(document: Document) {
  const active = document.querySelectorAll(ACTIVE_ELEMENTS);
  for (const element of active) element.remove();
  let removed = active.length;
  for (const element of document.querySelectorAll("*")) {
    const isFrame = element.localName === "iframe" || element.localName === "frame";
    const isLink =
      LINK_ELEMENTS.has(element.localName) || element.namespaceURI === MATHML_NAMESPACE;
    for (const name of element.getAttributeNames()) {
      const isActive =
        /^on/i.test(name) ||
        ACTIVE_ATTRIBUTES.has(name.toLowerCase()) ||
        (isFrame && (name === "src" || name === "srcdoc")) ||
        (isLink && LINK_ATTRIBUTES.has(name.toLowerCase()));
      if (!isActive) continue;
      if (isLink && name === "href") element.setAttribute("data-t3-link", "");
      element.removeAttribute(name);
      removed++;
    }
  }
  return removed;
}

function showsSomething({ body }: Document) {
  if (body.querySelector(VISIBLE_ELEMENTS) !== null) return true;
  const words = body.cloneNode(true) as HTMLElement;
  for (const style of words.querySelectorAll("style")) style.remove();
  return words.textContent.trim() !== "";
}

function assetFolder(address: string) {
  const { origin, pathname } = new URL(address);
  const folder = ASSET_FOLDER.exec(pathname)?.[0];
  return folder === undefined ? null : `${origin}${folder}`;
}

async function readUpTo(response: Response, limit: number) {
  if (response.body === null) return null;
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel();
    return null;
  }
  const parts: Array<BlobPart> = [];
  let size = 0;
  for (const reader = response.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(parts).text();
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
}

function withAbsoluteAddresses(css: string, base: string) {
  return css.replace(
    CSS_URL,
    (
      whole,
      inDouble: string | undefined,
      inSingle: string | undefined,
      bare: string | undefined,
    ) => {
      const path = inDouble ?? inSingle ?? bare ?? "";
      const url = ABSOLUTE_ADDRESS.test(path) ? null : URL.parse(path, base);
      if (path === "" || url === null) return whole;
      const quote = inDouble !== undefined ? '"' : inSingle !== undefined ? "'" : "";
      const address = url.href.replace(
        CSS_DELIMITERS,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      return `url(${quote}${address}${quote})`;
    },
  );
}

async function inlineStylesheets(
  document: Document,
  address: string,
  folder: string | null,
  signal: AbortSignal,
) {
  const readSheet = async (link: HTMLLinkElement) => {
    const url = URL.parse(link.getAttribute("href") ?? "", address)?.href;
    if (!link.relList.contains("stylesheet") || folder === null || !url?.startsWith(folder)) {
      return null;
    }
    const response = await fetch(url, { signal, credentials: "omit", redirect: "error" });
    const isStylesheet = /^text\/css\b/i.test(response.headers.get("content-type") ?? "");
    if (!response.ok || !isStylesheet) return null;
    const css = await readUpTo(response, MAX_STYLESHEET_BYTES);
    return css === null ? null : withAbsoluteAddresses(css, url);
  };
  await Promise.all(
    [...document.querySelectorAll("link")].map(async (link) => {
      const css = await readSheet(link).catch(() => null);
      if (css === null) return link.remove();
      const style = document.createElement("style");
      if (link.media !== "") style.media = link.media;
      style.textContent = css;
      link.replaceWith(style);
    }),
  );
}

function addFirst(document: Document, tag: string, attributes: Record<string, string>, text = "") {
  const element = document.createElement(tag);
  element.textContent = text;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  document.head.prepend(element);
}

export async function drawFileStill(src: string, signal: AbortSignal): Promise<Blob | null> {
  const address = new URL(src, window.location.href).href;
  const response = await fetch(address, { signal, credentials: "omit" });
  if (!response.ok) return null;
  const file = await readUpTo(response, MAX_FILE_BYTES);
  if (file === null) return null;
  const parse = (text: string) => new DOMParser().parseFromString(text, "text/html");
  const document = parse(file);
  removeActiveParts(document);
  if (!showsSomething(document)) return null;
  const folder = assetFolder(address);
  await inlineStylesheets(document, address, folder, signal);
  if (removeActiveParts(parse(document.documentElement.outerHTML)) > 0) return null;
  const nonce = randomUUID();
  if (!address.startsWith("blob:")) addFirst(document, "base", { href: address });
  addFirst(document, "style", {}, LINK_STYLE);
  addFirst(document, "script", { nonce }, REPORT_TO_PARENT);
  addFirst(document, "meta", {
    "http-equiv": "Content-Security-Policy",
    content: [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'unsafe-inline' ${folder ?? ""}`,
      ...["img-src", "font-src", "media-src"].map((kind) => `${kind} data: ${folder ?? ""}`),
      "form-action 'none'",
    ].join("; "),
  });
  addFirst(document, "meta", { charset: "utf-8" });
  const scrollScript = FILE_PREVIEW_SCROLL_SCRIPT.replace("<script>", `<script nonce="${nonce}">`);
  const doctype = document.compatMode === "BackCompat" ? "" : "<!doctype html>";
  return new Blob([doctype, document.documentElement.outerHTML, scrollScript], {
    type: "text/html",
  });
}
