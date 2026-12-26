const DROPPED = new Set([
  "applet",
  "audio",
  "base",
  "bgsound",
  "embed",
  "fencedframe",
  "frame",
  "frameset",
  "iframe",
  "link",
  "noscript",
  "object",
  "param",
  "plaintext",
  "portal",
  "script",
  "source",
  "template",
  "track",
  "video",
]);
const DROPPED_ATTRIBUTES = new Set([
  "action",
  "autofocus",
  "background",
  "codebase",
  "data",
  "download",
  "formaction",
  "imagesrcset",
  "is",
  "longdesc",
  "manifest",
  "nonce",
  "ping",
  "poster",
  "sizes",
  "srcdoc",
  "srcset",
  "target",
]);
const ADDRESS = /(?:^|:)(?:href|src)$/;
const LINK = /^(?:a|area)$/;
const DROPS_FIRST_LINE_BREAK = /^(?:pre|listing|textarea)$/;
const NOWHERE = "#t3-still";
const THEME_ID = "t3-theme";
const MAX_PASSES = 4;

const getter = (type, name) => {
  const { get } = Object.getOwnPropertyDescriptor(type.prototype, name);
  return (target) => get.call(target);
};
const method = (type, name) => {
  const call = type.prototype[name];
  return (target, ...values) => call.apply(target, values);
};
const nameOf = getter(Element, "localName");
const shadowRootOf = getter(Element, "shadowRoot");
const doctypeOf = getter(Document, "doctype");
const attributeNames = method(Element, "getAttributeNames");
const attributeOf = method(Element, "getAttribute");
const setAttribute = method(Element, "setAttribute");
const dropAttribute = method(Element, "removeAttribute");
const removeElement = method(Element, "remove");
const removeText = method(CharacterData, "remove");
const prepend = method(Element, "prepend");
const replaceChildren = method(Element, "replaceChildren");
const firstChildOf = getter(Node, "firstChild");
const textOf = getter(CharacterData, "data");
const cloneNode = method(Node, "cloneNode");
const htmlIn = method(Element, "getHTML");
const outerHtmlOf = getter(Element, "outerHTML");

function nodesIn(root, elements, shadowRoots) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ALL);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof Element) {
      elements.push(node);
      const shadowRoot = shadowRootOf(node);
      if (shadowRoot !== null) {
        shadowRoots.push(shadowRoot);
        nodesIn(shadowRoot, elements, shadowRoots);
      }
    } else if (node instanceof Comment || node instanceof ProcessingInstruction) {
      elements.push(node);
    }
  }
}

function isDropped(element, name) {
  if (name === "meta") return attributeOf(element, "name")?.toLowerCase() !== "color-scheme";
  if (name === "animate" || name === "set") {
    return /href/i.test(attributeOf(element, "attributeName") ?? "");
  }
  return DROPPED.has(name);
}

function cleanAttributes(element, elementName, reference) {
  for (const name of attributeNames(element)) {
    const plain = name.toLowerCase();
    if (/^on/.test(plain) || plain === "http-equiv" || DROPPED_ATTRIBUTES.has(plain)) {
      dropAttribute(element, name);
    } else if (ADDRESS.test(plain)) {
      const address = attributeOf(element, name);
      if (LINK.test(elementName)) setAttribute(element, name, NOWHERE);
      else if (!/^(?:#|data:image\/)/i.test(address) && !address.startsWith(reference)) {
        dropAttribute(element, name);
      }
    }
  }
}

function keepFirstLineBreak(element) {
  const first = firstChildOf(element);
  if (first instanceof Text && textOf(first).startsWith("\n")) prepend(element, "\n");
}

function cleanOnce(markup, reference, policy) {
  const parsed = Document.parseHTMLUnsafe(markup);
  const nodes = [];
  const shadowRoots = [];
  nodesIn(parsed, nodes, shadowRoots);
  let head;
  let root;
  let theme;
  for (const node of nodes) {
    if (!(node instanceof Element)) {
      removeText(node);
      continue;
    }
    const name = nameOf(node);
    root ??= node;
    if (isDropped(node, name)) {
      removeElement(node);
      continue;
    }
    cleanAttributes(node, name, reference);
    if (DROPS_FIRST_LINE_BREAK.test(name)) keepFirstLineBreak(node);
    if (name === "head") head ??= node;
    if (name === "style" && attributeOf(node, "id") === THEME_ID) theme ??= node;
  }
  if (theme !== undefined) replaceChildren(theme, `${reference}theme-`);
  const rule = document.createElement("meta");
  rule.setAttribute("http-equiv", "Content-Security-Policy");
  rule.setAttribute("content", policy);
  prepend(head, rule);
  const tag = outerHtmlOf(cloneNode(root, false)).replace(/<\/html>$/i, "");
  const doctype = doctypeOf(parsed) ? "<!doctype html>" : "";
  return `${doctype}${tag}${htmlIn(root, { shadowRoots })}</html>`;
}

function clean(markup, reference, policy) {
  let cleaned = cleanOnce(markup, reference, policy);
  for (let pass = 1; pass < MAX_PASSES; pass++) {
    const again = cleanOnce(cleaned, reference, policy);
    if (again === cleaned) return cleaned;
    cleaned = again;
  }
  return null;
}

Object.defineProperty(globalThis, "t3CleanStill", { value: clean });
