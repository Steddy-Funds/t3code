const MIN_SETTLE_MS = 1_200;
const QUIET_MS = 300;
const MAX_SETTLE_MS = 4_000;

const attachShadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (options) {
  return attachShadow.call(this, { ...options, mode: "open", serializable: true });
};

const pendingTimers = new Map();
const { setTimeout: startTimer, clearTimeout: stopTimer } = globalThis;
globalThis.setTimeout = function (handler, delay, ...rest) {
  if (typeof handler !== "function") return startTimer(handler, delay);
  const run = (...values) => {
    pendingTimers.delete(id);
    handler.apply(globalThis, values);
  };
  const id = startTimer(run, delay, ...rest);
  pendingTimers.set(id, performance.now() + (Number(delay) || 0));
  return id;
};
globalThis.clearTimeout = function (id) {
  pendingTimers.delete(id);
  stopTimer(id);
};

function isBusy(deadline) {
  return (
    [...pendingTimers.values()].some((due) => due < deadline) ||
    document
      .getAnimations()
      .some(
        (animation) =>
          animation.playState === "running" &&
          Number.isFinite(animation.effect?.getComputedTiming().endTime),
      )
  );
}

function settled() {
  return new Promise((resolve) => {
    const start = performance.now();
    let changed = start;
    const observer = new MutationObserver(() => (changed = performance.now()));
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    const timer = setInterval(() => {
      const now = performance.now();
      const quiet =
        now - start >= MIN_SETTLE_MS && now - changed >= QUIET_MS && !isBusy(start + MAX_SETTLE_MS);
      if (!quiet && now - start < MAX_SETTLE_MS) return;
      clearInterval(timer);
      observer.disconnect();
      resolve(true);
    }, 50);
  });
}

function shadowRootsIn(root) {
  return [...root.querySelectorAll("*")].flatMap((element) =>
    element.shadowRoot ? [element.shadowRoot, ...shadowRootsIn(element.shadowRoot)] : [],
  );
}

const cssText = (sheet) => {
  try {
    return [...sheet.cssRules].map((rule) => rule.cssText).join("\n");
  } catch {
    return "";
  }
};

function keepStyles(root) {
  for (const style of root.querySelectorAll("style")) {
    const written = new CSSStyleSheet();
    written.replaceSync(style.textContent);
    if (style.sheet && style.sheet.cssRules.length > written.cssRules.length) {
      style.textContent = cssText(style.sheet);
    }
  }
  for (const sheet of root.adoptedStyleSheets) {
    const style = document.createElement("style");
    style.textContent = cssText(sheet);
    (root.head ?? root).append(style);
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

function removeScripts(root) {
  for (const element of root.querySelectorAll(
    'script, noscript, meta[http-equiv="refresh" i], link[rel~="modulepreload" i]',
  )) {
    element.remove();
  }
  for (const element of root.querySelectorAll("*")) {
    for (const name of element.getAttributeNames()) {
      if (/^on/i.test(name) || name === "autofocus") element.removeAttribute(name);
    }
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

function keepCanvasSize(canvas) {
  const { style } = canvas;
  const styles = canvas.computedStyleMap();
  const isAuto = (property) => String(styles.get(property)) === "auto";
  if (String(styles.get("display")) === "inline") style.display = "inline-block";
  if (isAuto("height")) style.aspectRatio = `${canvas.width} / ${canvas.height}`;
  if (isAuto("width")) {
    style.width = isAuto("height") ? `${canvas.width}px` : getComputedStyle(canvas).width;
  }
}

let photographed = [];

function freeze() {
  for (const animation of document.getAnimations()) {
    if (animation.constructor !== Animation) continue;
    try {
      animation.commitStyles();
    } catch {
      continue;
    }
  }
  const roots = [document, ...shadowRootsIn(document)];
  for (const root of roots) {
    keepStyles(root);
    keepFields(root);
    removeScripts(root);
    for (const canvas of root.querySelectorAll("canvas")) {
      const picture = canvasPicture(canvas);
      keepCanvasSize(canvas);
      if (picture) showPicture(canvas, picture);
      else photographed.push(canvas);
    }
    photographed.push(...root.querySelectorAll("iframe"));
  }
  return photographed.map((element) => {
    const box = element.getBoundingClientRect();
    return { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height };
  });
}

function copy(pictures) {
  photographed.forEach((element, index) => {
    if (element.localName === "iframe") {
      element.removeAttribute("src");
      element.removeAttribute("srcdoc");
    }
    if (pictures[index]) showPicture(element, `data:image/png;base64,${pictures[index]}`);
  });
  const theme = document.getElementById("t3-theme");
  if (theme) theme.textContent = "";
  const root = document.documentElement;
  const tag = root.cloneNode(false).outerHTML.replace(/<\/html>$/i, "");
  const doctype = document.doctype ? "<!doctype html>" : "";
  return `${doctype}${tag}${root.getHTML({ shadowRoots: shadowRootsIn(document) })}</html>`;
}

Object.defineProperty(globalThis, "t3Still", { value: { settled, freeze, copy } });
