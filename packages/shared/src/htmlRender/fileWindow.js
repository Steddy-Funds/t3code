import { FILE_WINDOW_METHOD } from "./protocol.ts";

const ANSWER_TIMEOUT_MS = 1_000;

export function askBeforeFileWindow() {
  const host = window.parent;
  const { click } = HTMLElement.prototype;
  const { showPicker } = HTMLInputElement.prototype;
  if (!showPicker) return;
  let asking = false;

  const mustAsk = (element) =>
    element instanceof HTMLInputElement &&
    element.type === "file" &&
    navigator.userActivation?.isActive !== false;

  const openOnceAnswered = (input) => {
    if (asking) return;
    asking = true;
    const { port1, port2 } = new MessageChannel();
    const open = () => {
      clearTimeout(timer);
      port1.close();
      asking = false;
      showPicker.call(input);
    };
    const timer = setTimeout(open, ANSWER_TIMEOUT_MS);
    port1.onmessage = open;
    host.postMessage({ jsonrpc: "2.0", method: FILE_WINDOW_METHOD }, "*", [port2]);
  };

  const onClick = (event) => {
    const input = event.composedPath()[0];
    if (event.defaultPrevented || !mustAsk(input)) return;
    event.preventDefault();
    openOnceAnswered(input);
  };
  window.addEventListener("click", onClick);
  window.addEventListener(
    "click",
    (event) => {
      const path = event.composedPath();
      if (!mustAsk(path[0])) return;
      const onStopped = (stopped) => {
        if (stopped === event && event.cancelBubble) onClick(event);
      };
      for (const node of path) node.addEventListener("click", onStopped);
      setTimeout(() => {
        for (const node of path) node.removeEventListener("click", onStopped);
      });
    },
    true,
  );
  HTMLElement.prototype.click = function () {
    const isReached = this.isConnected || !mustAsk(this);
    if (!isReached) this.addEventListener("click", onClick);
    click.call(this);
    if (!isReached) this.removeEventListener("click", onClick);
  };
  HTMLInputElement.prototype.showPicker = function () {
    if (mustAsk(this)) openOnceAnswered(this);
    else showPicker.call(this);
  };
}
