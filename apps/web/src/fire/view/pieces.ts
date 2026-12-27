import {
  type FireInput,
  type FireView,
  readView,
  type ViewContextRecord,
} from "@t3tools/contracts";

export function fireView(input: FireInput): ViewContextRecord | undefined {
  return input.context?.records.find(
    (record): record is ViewContextRecord => record.kind === "view",
  );
}

export function otherThreads(view: FireView) {
  return (
    view.threadsInView?.filter(
      (place) =>
        place.where !== "side" &&
        (place.environmentId !== view.thread?.environmentId ||
          place.threadId !== view.thread.threadId),
    ) ?? []
  );
}

export function viewPieces(view: FireView) {
  const pieces: string[] = [];
  if (view.mail) pieces.push("mail");
  if (view.thread) pieces.push("thread", "scroll");
  if (view.side) pieces.push("side");
  if (otherThreads(view).length) pieces.push("threadsInView");
  if (view.terminal) pieces.push("terminal");
  if (view.lastLink) pieces.push("lastLink");
  if (view.inFront !== undefined || view.page || view.focus) pieces.push("app");
  return pieces;
}

export function viewForSend(record: ViewContextRecord, leftOut: readonly string[] = []) {
  if (!leftOut.length) return record;
  const view = readView(record.payload);
  const omit = new Set(leftOut);
  if (viewPieces(view).every((piece) => omit.has(piece))) return undefined;
  const payload: Record<string, unknown> = {
    ...(typeof record.payload === "object" && record.payload !== null ? record.payload : {}),
    leftOut,
  };
  const hideThread = omit.has("thread") || (omit.has("side") && view.side?.focused);
  if (hideThread || omit.has("scroll")) delete payload.thread;
  if (omit.has("mail")) delete payload.mail;
  if (omit.has("side")) delete payload.side;
  if (omit.has("terminal")) delete payload.terminal;
  if (omit.has("lastLink")) delete payload.lastLink;
  else if (view.lastLink && (hideThread || omit.has("threadsInView") || omit.has("side"))) {
    const { in: _origin, ...link } = view.lastLink;
    payload.lastLink = link;
  }
  if (omit.has("app")) {
    for (const field of ["inFront", "page", "focus", "client"]) delete payload[field];
  } else if (view.focus && (omit.has(view.focus) || (view.focus === "timeline" && hideThread))) {
    delete payload.focus;
  }
  if (view.threadsInView) {
    payload.threadsInView = view.threadsInView.filter((place) => {
      if (place.where === "side" && omit.has("side")) return false;
      if (
        place.environmentId === view.thread?.environmentId &&
        place.threadId === view.thread.threadId
      )
        return !hideThread;
      return place.where === "side" || !omit.has("threadsInView");
    });
  }
  const label =
    (omit.has("mail") && view.mail) || (hideThread && view.thread) ? "T3 Code" : record.label;
  return { ...record, label, payload };
}
