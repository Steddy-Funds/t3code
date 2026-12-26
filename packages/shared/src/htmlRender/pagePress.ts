import { prototypeGetter } from "./prototypeGetter.ts";

const NOT_IN_A_STILL_COPY = new Set([
  "script",
  "style",
  "template",
  "noscript",
  "textarea",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
]);
const CONTROL = "a[href], button, input, select, textarea, summary, label, [tabindex]";
const DISABLED = ":disabled, [aria-disabled=true]";
const PICTURE = "img, svg";
const LABELS = ["title", "alt", "placeholder", "type"];
const SHOWS_STATE = /^(?:class|style|(?:aria|data)-.*)$/;
const KEEPS_ITS_VALUE_TO_ITSELF = ["password", "file", "hidden"];
const FIELD = "input, textarea, option";
const HTML = "http://www.w3.org/1999/xhtml";
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_NODE = 9;

type Root = Document | ShadowRoot;

const withoutSpaces = (text: string) => text.replace(/\s+/g, "");

function fingerprint(text: string) {
  let first = 5381;
  let second = 52711;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first = Math.imul(first, 33) ^ code;
    second = Math.imul(second, 31) ^ code;
  }
  return [text.length, first, second];
}

export function pagePress() {
  const typeOf = prototypeGetter<Node, number>(Node, "nodeType");
  const parentOf = prototypeGetter<Node, Node | null>(Node, "parentNode");
  const firstChildOf = prototypeGetter<Node, Node | null>(Node, "firstChild");
  const nextSiblingOf = prototypeGetter<Node, Node | null>(Node, "nextSibling");
  const nameOf = prototypeGetter<Element, string>(Element, "localName");
  const namespaceOf = prototypeGetter<Element, string | null>(Element, "namespaceURI");
  const markupOf = prototypeGetter<Element, string>(Element, "innerHTML");
  const shadowRootOf = prototypeGetter<Element, ShadowRoot | null>(Element, "shadowRoot");
  const slotOf = prototypeGetter<Element, HTMLSlotElement | null>(Element, "assignedSlot");
  const hostOf = prototypeGetter<ShadowRoot, Element>(ShadowRoot, "host");
  const dataOf = prototypeGetter<CharacterData, string>(CharacterData, "data");
  const valueOf = prototypeGetter<HTMLInputElement, string>(HTMLInputElement, "value");
  const writtenIn = prototypeGetter<HTMLTextAreaElement, string>(HTMLTextAreaElement, "value");
  const labelledBy = prototypeGetter<HTMLLabelElement, HTMLElement | null>(
    HTMLLabelElement,
    "control",
  );
  const { getRootNode } = Node.prototype;
  const { getAttribute, getAttributeNames, matches } = Element.prototype;

  const isElement = (node: Node): node is Element => typeOf(node) === ELEMENT_NODE;
  const isDocument = (root: Node): root is Document => typeOf(root) === DOCUMENT_NODE;
  const rootOf = (element: Element) => getRootNode.call(element) as Root;
  const isIn = (element: Element, selector: string) => matches.call(element, selector);

  function allIn(scope: Root | Element, selector: string): Array<Element> {
    const { querySelectorAll } = isElement(scope)
      ? Element.prototype
      : isDocument(scope)
        ? Document.prototype
        : DocumentFragment.prototype;
    return Array.from(querySelectorAll.call(scope, selector));
  }

  function borderAbove(element: Element): Element | null {
    const root = rootOf(element);
    return isDocument(root) ? null : hostOf(root);
  }

  function parentAcross(element: Element): Element | null {
    const slot = slotOf(element);
    if (slot !== null) return slot;
    const parent = parentOf(element);
    return parent !== null && isElement(parent) ? parent : borderAbove(element);
  }

  function closestAcross(element: Element, selector: string): Element | null {
    for (let at: Element | null = element; at !== null; at = parentAcross(at)) {
      if (isIn(at, selector)) return at;
    }
    return null;
  }

  function elementAt(page: Document, x: number, y: number): Element | null {
    let found = Document.prototype.elementFromPoint.call(page, x, y);
    for (let root = found && shadowRootOf(found); root; root = found && shadowRootOf(found)) {
      const inside = ShadowRoot.prototype.elementsFromPoint
        .call(root, x, y)
        .find((element) => rootOf(element) === root);
      if (inside === undefined) return found;
      found = inside;
    }
    return found;
  }

  function filledIn(element: Element): string {
    if (namespaceOf(element) !== HTML) return "";
    const isOn = isIn(element, ":checked");
    switch (nameOf(element)) {
      case "input": {
        const type = getAttribute.call(element, "type")?.toLowerCase() ?? "";
        if (KEEPS_ITS_VALUE_TO_ITSELF.includes(type)) return "";
        return JSON.stringify([isOn, valueOf(element as HTMLInputElement)]);
      }
      case "textarea":
        return JSON.stringify(writtenIn(element as HTMLTextAreaElement));
      case "option":
        return JSON.stringify(isOn);
      default:
        return "";
    }
  }

  function filledInAt(control: Element) {
    const labelled =
      nameOf(control) === "label" && namespaceOf(control) === HTML
        ? labelledBy(control as HTMLLabelElement)
        : null;
    return [control, ...allIn(control, FIELD), ...(labelled === null ? [] : [labelled])].map(
      filledIn,
    );
  }

  const isDisabled = (element: Element) => closestAcross(element, DISABLED) !== null;

  function placeOf(page: Document, pressed: Element, countsAllFields: boolean): string {
    const texts = new Map<Node, string>();

    function textOf(node: Node): string {
      const known = texts.get(node);
      if (known !== undefined) return known;
      let text = countsAllFields && isElement(node) ? filledIn(node) : "";
      if (typeOf(node) === TEXT_NODE) text = withoutSpaces(dataOf(node as Text));
      else if (!isElement(node) || !NOT_IN_A_STILL_COPY.has(nameOf(node))) {
        const shadowRoot = isElement(node) ? shadowRootOf(node) : null;
        if (shadowRoot !== null) text += textOf(shadowRoot);
        for (let child = firstChildOf(node); child !== null; child = nextSiblingOf(child)) {
          text += textOf(child);
        }
      }
      texts.set(node, text);
      return text;
    }

    function stateOf(element: Element) {
      const parent = parentAcross(element);
      const names = getAttributeNames.call(element).filter((name) => SHOWS_STATE.test(name));
      return [
        parent && getAttribute.call(parent, "class"),
        [...names].sort().map((name) => [name, getAttribute.call(element, name)]),
      ];
    }

    function looksOf(element: Element): string {
      const name = nameOf(element);
      return JSON.stringify([
        name,
        textOf(element),
        name === "input" ? null : getAttribute.call(element, "value"),
        isIn(element, DISABLED),
        LABELS.map((name) => getAttribute.call(element, name)),
      ]);
    }

    function whichOf(element: Element) {
      const looks = looksOf(element);
      const alike = allIn(rootOf(element), nameOf(element)).filter(
        (other) => looksOf(other) === looks,
      );
      return [looks, alike.indexOf(element), stateOf(element)];
    }

    function pathTo(element: Element) {
      const path = [];
      for (let at: Element | null = element; at !== null; at = borderAbove(at)) {
        path.push(whichOf(at));
      }
      return path;
    }

    function picturesIn(element: Element): Array<Element> {
      const shadowRoot = shadowRootOf(element);
      return [
        ...(isIn(element, PICTURE) ? [element] : []),
        ...allIn(element, PICTURE),
        ...(shadowRoot === null ? [] : allIn(shadowRoot, PICTURE)),
      ];
    }

    function shownBy(picture: Element): string {
      if (nameOf(picture) !== "img") return withoutSpaces(markupOf(picture));
      const src = getAttribute.call(picture, "src") ?? "";
      return /^data:image\//.test(src) ? src : "";
    }

    function nearestPictures(element: Element) {
      for (let at: Element | null = element; at !== null; at = parentAcross(at)) {
        const pictures = picturesIn(at);
        if (pictures.length === 0) continue;
        return pictures.map((picture) => fingerprint(shownBy(picture)));
      }
      return [];
    }

    const control = closestAcross(pressed, CONTROL);
    return JSON.stringify([
      textOf(page),
      pathTo(pressed),
      control === null ? null : [pathTo(control), filledInAt(control)],
      nearestPictures(control ?? pressed),
    ]);
  }

  const pressedPlace = (page: Document, pressed: Element) => ({
    place: placeOf(page, pressed, true),
    placeApartFromPicks: placeOf(page, pressed, false),
  });

  return { closestAcross, elementAt, isDisabled, pressedPlace };
}
