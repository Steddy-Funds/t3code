const popoutPosters = new WeakMap<Window, (target: Window, message: unknown) => void>();

/**
 * Preview pages take scroll restores and HTML render shortcuts only from their parent (see
 * FILE_PREVIEW_SCROLL_SCRIPT, which older servers also inject, and the HTML render bootstrap), and a
 * message's source is the window whose code sent it. A pop-out runs no code of its own, so it gets a
 * one-line script that posts for this page.
 */
export function postMessageFrom(view: Window, target: Window, message: unknown) {
  let post = view === window ? undefined : popoutPosters.get(view);
  if (view !== window && post === undefined) {
    const script = view.document.createElement("script");
    script.textContent = "window.t3PostMessage=function(t,m){t.postMessage(m,'*')}";
    view.document.head.append(script);
    script.remove();
    const posted: unknown = Reflect.get(view, "t3PostMessage");
    if (typeof posted === "function") {
      post = (to, data) => Reflect.apply(posted, undefined, [to, data]);
      popoutPosters.set(view, post);
    }
  }
  if (post === undefined) target.postMessage(message, "*");
  else post(target, message);
}
