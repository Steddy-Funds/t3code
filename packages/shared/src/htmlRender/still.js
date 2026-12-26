const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]*))\s*\)/g;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^)'"\s;]+))\s*\)?([^;]*);/g;
const MAX_IMPORT_DEPTH = 5;
const FONT_TIMEOUT_MS = 3_000;
const MAX_FONT_BYTES = 1024 * 1024;
const FRAMES = "iframe, object, embed, video, audio[controls]";
const NOTHING = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E";

function shadowRootsIn(root) {
  return [...root.querySelectorAll("*")].flatMap((element) =>
    element.shadowRoot ? [element.shadowRoot, ...shadowRootsIn(element.shadowRoot)] : [],
  );
}

const absolute = (url, base) => {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
};

const cssText = (sheet) => {
  try {
    return [...sheet.cssRules].map((rule) => rule.cssText).join("\n");
  } catch {
    return "";
  }
};

function wrapImport(text, condition) {
  const layer = /^layer(?:\(([^)]*)\))?/.exec(condition);
  const media = condition.slice(layer?.[0].length ?? 0).trim();
  const layered = layer ? `@layer ${layer[1] ?? ""} {\n${text}\n}` : text;
  if (!media) return layered;
  const supports = /^supports\((.*?)\)$/.exec(media);
  return supports
    ? `@supports (${supports[1]}) {\n${layered}\n}`
    : `@media ${media} {\n${layered}\n}`;
}

function inlineCss(text, base, resources, depth = 0) {
  const imported = text.replace(CSS_IMPORT, (_rule, double, single, bare, condition) => {
    const url = absolute(double ?? single ?? bare, base);
    const sheet = resources.sheets[url];
    if (sheet === undefined || depth === MAX_IMPORT_DEPTH) return "";
    return wrapImport(inlineCss(sheet, url, resources, depth + 1), condition.trim());
  });
  return imported.replace(CSS_URL, (whole, double, single, bare) => {
    const file = resources.files[absolute(double ?? single ?? bare, base)];
    return file === undefined ? whole : `url("${file}")`;
  });
}

const asStyleText = (css) => css.replaceAll("</", "<\\/");

function keepStyles(root, resources) {
  for (const style of root.querySelectorAll("style")) {
    const written = new CSSStyleSheet();
    written.replaceSync(style.textContent);
    const grown = style.sheet && style.sheet.cssRules.length > written.cssRules.length;
    const css = grown ? cssText(style.sheet) : style.textContent;
    style.textContent = asStyleText(inlineCss(css, document.baseURI, resources));
  }
  for (const link of root.querySelectorAll("link[rel~=stylesheet i]")) {
    if (!link.sheet || link.disabled) continue;
    const style = document.createElement("style");
    if (link.media) style.media = link.media;
    const css = resources.sheets[link.href] ?? cssText(link.sheet);
    style.textContent = asStyleText(inlineCss(css, link.href, resources));
    link.replaceWith(style);
  }
  for (const sheet of root.adoptedStyleSheets) {
    const style = document.createElement("style");
    style.textContent = asStyleText(inlineCss(cssText(sheet), document.baseURI, resources));
    (root.head ?? root).append(style);
  }
  for (const element of root.querySelectorAll("[style*='url(']")) {
    const css = element.getAttribute("style");
    element.setAttribute("style", inlineCss(css, document.baseURI, resources));
  }
}

function keepFields(root) {
  for (const field of root.querySelectorAll("input")) {
    if (field.type === "checkbox" || field.type === "radio") {
      field.toggleAttribute("checked", field.checked);
    } else if (field.type !== "password" && field.type !== "file") {
      field.setAttribute("value", field.value);
    }
  }
  for (const field of root.querySelectorAll("textarea")) field.textContent = field.value;
  for (const option of root.querySelectorAll("option")) {
    option.toggleAttribute("selected", option.selected);
  }
}

function showPicture(element, url) {
  const style = element.style;
  style.setProperty("background-image", `url("${url}")`, "important");
  style.setProperty("background-size", "100% 100%", "important");
  style.setProperty("background-repeat", "no-repeat", "important");
  style.setProperty("background-origin", "content-box", "important");
}

function canvasPicture(canvas) {
  try {
    return canvas.getContext("2d") ? canvas.toDataURL() : undefined;
  } catch {
    return undefined;
  }
}

const isAuto = (element, property) =>
  String(element.computedStyleMap().get(property) ?? "auto") === "auto";

function keepCanvasSize(canvas) {
  const { style } = canvas;
  const autoHeight = isAuto(canvas, "height");
  if (getComputedStyle(canvas).display === "inline") style.display = "inline-block";
  if (autoHeight) style.aspectRatio = `${canvas.width} / ${canvas.height}`;
  if (isAuto(canvas, "width")) {
    style.width = autoHeight ? `${canvas.width}px` : getComputedStyle(canvas).width;
  }
}

function keepImage(image, resources) {
  if (!image.complete || image.naturalWidth === 0) return true;
  if (image.currentSrc !== image.src) return false;
  if (image.src.startsWith("data:image/")) return true;
  const file = resources.files[image.src];
  if (file === undefined) return false;
  image.src = file;
  return true;
}

function contentBox(element) {
  const box = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  const inset = (side) =>
    (Number.parseFloat(style[`border${side}Width`]) || 0) +
    (Number.parseFloat(style[`padding${side}`]) || 0);
  return {
    x: box.x + scrollX + inset("Left"),
    y: box.y + scrollY + inset("Top"),
    width: Math.max(0, box.width - inset("Left") - inset("Right")),
    height: Math.max(0, box.height - inset("Top") - inset("Bottom")),
  };
}

const asDataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(reader.result));
    reader.addEventListener("error", () => reject(reader.error));
    reader.readAsDataURL(blob);
  });

async function addFont(files, url) {
  try {
    const signal = AbortSignal.timeout(FONT_TIMEOUT_MS);
    const font = await (await fetch(url, { credentials: "omit", signal })).blob();
    if (font.size <= MAX_FONT_BYTES) files[url] = await asDataUrl(font);
  } catch {
    delete files[url];
  }
}

function keepFirstLineBreaks(root) {
  for (const element of root.querySelectorAll("pre, listing, textarea")) {
    const { firstChild } = element;
    if (firstChild instanceof Text && firstChild.data.startsWith("\n")) element.prepend("\n");
  }
}

let photographed = [];

async function freeze(resources) {
  await Promise.all(resources.fonts.map((url) => addFont(resources.files, url)));
  for (const animation of document.getAnimations()) {
    if (animation.constructor !== Animation) continue;
    try {
      animation.commitStyles();
    } catch {
      continue;
    }
  }
  for (const root of [document, ...shadowRootsIn(document)]) {
    keepStyles(root, resources);
    keepFields(root);
    keepFirstLineBreaks(root);
    for (const canvas of root.querySelectorAll("canvas")) {
      const picture = canvasPicture(canvas);
      keepCanvasSize(canvas);
      if (picture) showPicture(canvas, picture);
      else photographed.push(canvas);
    }
    for (const image of root.querySelectorAll("img")) {
      if (!keepImage(image, resources)) photographed.push(image);
    }
    for (const image of root.querySelectorAll("image")) {
      const file = resources.files[absolute(image.href?.baseVal ?? "", document.baseURI)];
      if (file !== undefined) image.setAttribute("href", file);
    }
    photographed.push(...root.querySelectorAll(FRAMES));
  }
  return photographed.map(contentBox);
}

function keepSize(image, box, picture) {
  if (isAuto(image, "width")) image.style.setProperty("width", `${box.width}px`, "important");
  if (!picture && isAuto(image, "height")) {
    image.style.setProperty("height", `${box.height}px`, "important");
  }
}

function standIn(element) {
  const styles = new Map(
    [...element.computedStyleMap()].map(([name, value]) => [name, value.join(", ")]),
  );
  const box = contentBox(element);
  const image = document.createElement("img");
  for (const name of ["id", "class", "style"]) {
    if (element.hasAttribute(name)) image.setAttribute(name, element.getAttribute(name));
  }
  image.alt = element.title ?? "";
  element.replaceWith(image);
  const own = image.computedStyleMap();
  for (const [name, value] of styles) {
    const same = own.getAll(name).join(", ") === value;
    if (!same && !name.startsWith("--")) image.style.setProperty(name, value, "important");
  }
  if (styles.get("height") === "auto") {
    image.style.setProperty("height", `${box.height}px`, "important");
  }
  if (styles.get("width") === "auto") {
    image.style.setProperty("width", `${box.width}px`, "important");
  }
  return image;
}

function copy(pictures) {
  photographed.forEach((element, index) => {
    const picture = pictures[index] ? `data:image/png;base64,${pictures[index]}` : undefined;
    if (element.localName === "canvas") {
      if (picture) showPicture(element, picture);
      return;
    }
    const box = contentBox(element);
    const image = element.localName === "img" ? element : standIn(element);
    keepSize(image, box, picture);
    image.removeAttribute("srcset");
    image.style.setProperty("object-fit", "fill", "important");
    image.src = picture ?? NOTHING;
  });
  document.getElementById("t3-theme")?.replaceChildren();
  const root = document.documentElement;
  const tag = root.cloneNode(false).outerHTML.replace(/<\/html>$/i, "");
  const doctype = document.doctype ? "<!doctype html>" : "";
  return `${doctype}${tag}${root.getHTML({ shadowRoots: shadowRootsIn(document) })}</html>`;
}

Object.defineProperty(globalThis, "t3Still", { value: { freeze, copy } });
