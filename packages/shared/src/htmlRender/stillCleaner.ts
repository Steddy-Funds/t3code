import { prototypeGetter } from "./prototypeGetter.ts";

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
const MAX_ATTRIBUTES = 1_000;

export function stillCleaner() {
  const nameOf = prototypeGetter<Element, string>(Element, "localName");
  const shadowRootOf = prototypeGetter<Element, ShadowRoot | null>(Element, "shadowRoot");
  const doctypeOf = prototypeGetter<Document, DocumentType | null>(Document, "doctype");
  const rootOf = prototypeGetter<Document, HTMLElement>(Document, "documentElement");
  const outerHtmlOf = prototypeGetter<Element, string>(Element, "outerHTML");
  const firstChildOf = prototypeGetter<Node, ChildNode | null>(Node, "firstChild");
  const textOf = prototypeGetter<CharacterData, string>(CharacterData, "data");
  const { getAttributeNames, getAttribute, setAttribute, removeAttribute, remove, prepend } =
    Element.prototype;
  const { replaceChildren, getHTML } = Element.prototype;
  const { cloneNode } = Node.prototype;
  const removeText = CharacterData.prototype.remove;

  function nodesIn(
    root: Node,
    elements: Array<Element | CharacterData>,
    shadowRoots: Array<ShadowRoot>,
  ) {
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

  function isDropped(element: Element, name: string) {
    if (name === "meta") {
      return getAttribute.call(element, "name")?.toLowerCase() !== "color-scheme";
    }
    if (name === "animate" || name === "set") {
      return /href/i.test(getAttribute.call(element, "attributeName") ?? "");
    }
    return DROPPED.has(name);
  }

  function cleanAttributes(element: Element, elementName: string, reference: string | null) {
    for (const name of getAttributeNames.call(element)) {
      const plain = name.toLowerCase();
      const isIgnored = elementName === "head" || /^on/.test(plain);
      if (isIgnored || plain === "http-equiv" || DROPPED_ATTRIBUTES.has(plain)) {
        removeAttribute.call(element, name);
      } else if (ADDRESS.test(plain)) {
        const address = getAttribute.call(element, name) ?? "";
        const isReference = reference !== null && address.startsWith(reference);
        if (LINK.test(elementName)) setAttribute.call(element, name, NOWHERE);
        else if (!/^(?:#|data:image\/)/i.test(address) && !isReference) {
          removeAttribute.call(element, name);
        }
      }
    }
  }

  function keepFirstLineBreak(element: Element) {
    const first = firstChildOf(element);
    if (first instanceof Text && textOf(first).startsWith("\n")) prepend.call(element, "\n");
  }

  function cleanOnce(markup: string, reference: string | null, policy: string): string | null {
    const parsed = Document.parseHTMLUnsafe(markup);
    const nodes: Array<Element | CharacterData> = [];
    const shadowRoots: Array<ShadowRoot> = [];
    nodesIn(parsed, nodes, shadowRoots);
    const root = rootOf(parsed);
    let theme: Element | undefined;
    for (const node of nodes) {
      if (!(node instanceof Element)) {
        removeText.call(node);
        continue;
      }
      const name = nameOf(node);
      if (isDropped(node, name)) {
        remove.call(node);
        continue;
      }
      if (getAttributeNames.call(node).length > MAX_ATTRIBUTES) return null;
      cleanAttributes(node, name, reference);
      if (DROPS_FIRST_LINE_BREAK.test(name)) keepFirstLineBreak(node);
      if (name === "style" && getAttribute.call(node, "id") === THEME_ID) theme ??= node;
    }
    if (theme !== undefined && reference !== null) {
      replaceChildren.call(theme, `${reference}theme-`);
    }
    const rule = document.createElement("meta");
    rule.setAttribute("http-equiv", "Content-Security-Policy");
    rule.setAttribute("content", policy);
    const tag = outerHtmlOf(cloneNode.call(root, false) as Element).replace(/<\/html>$/i, "");
    const doctype = doctypeOf(parsed) ? "<!doctype html>" : "";
    return `${doctype}${outerHtmlOf(rule)}${tag}${getHTML.call(root, { shadowRoots })}</html>`;
  }

  return (markup: string, policy: string, reference: string | null = null): string | null => {
    let cleaned = cleanOnce(markup, reference, policy);
    for (let pass = 1; pass < MAX_PASSES && cleaned !== null; pass++) {
      const again = cleanOnce(cleaned, reference, policy);
      if (again === cleaned) return cleaned;
      cleaned = again;
    }
    return null;
  };
}
