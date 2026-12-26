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

Object.defineProperty(globalThis, "t3Still", { value: { settled } });
