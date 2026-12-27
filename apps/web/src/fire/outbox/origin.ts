import type { ThreadId } from "@t3tools/contracts";
import { randomUUID } from "~/lib/utils";

const ORIGIN_KEY = "t3:fire:origin-threads";
const TAB_KEY = "t3:fire:tab-id";

type Origin = { readonly at: number; readonly tabId?: string };

function readOrigin(value: unknown): Origin | undefined {
  if (typeof value === "number") return { at: value };
  if (!value || typeof value !== "object" || !("at" in value) || typeof value.at !== "number")
    return undefined;
  if (!("tabId" in value)) return { at: value.at };
  return typeof value.tabId === "string" ? { at: value.at, tabId: value.tabId } : undefined;
}

function localThreads() {
  const threads = new Map<string, Origin>();
  try {
    const value: unknown = JSON.parse(localStorage.getItem(ORIGIN_KEY) ?? "{}");
    if (value && typeof value === "object") {
      const since = Date.now() - 24 * 60 * 60_000;
      for (const [id, item] of Object.entries(value)) {
        const origin = readOrigin(item);
        if (origin && origin.at > since) threads.set(id, origin);
      }
    }
  } catch {
    return threads;
  }
  return threads;
}

function save(threads: ReadonlyMap<string, Origin>) {
  try {
    localStorage.setItem(ORIGIN_KEY, JSON.stringify(Object.fromEntries(threads)));
  } catch {
    return;
  }
}

function readExistingTabId(): string | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(TAB_KEY) : null;
  } catch {
    return null;
  }
}

function readTabId() {
  const id = randomUUID();
  try {
    const current = sessionStorage.getItem(TAB_KEY);
    const opener: Window | null = typeof window !== "undefined" ? window.opener : null;
    if (current && (!opener || opener.sessionStorage.getItem(TAB_KEY) !== current)) return current;
    sessionStorage.setItem(TAB_KEY, id);
  } catch {
    return id;
  }
  return id;
}

let tabId: string | undefined;
let listeningPagehide = false;
function currentTabId() {
  if (tabId) return tabId;
  const id = readTabId();
  tabId = id;
  if (!listeningPagehide && typeof window !== "undefined") {
    listeningPagehide = true;
    window.addEventListener("pagehide", () => {
      const threads = localThreads();
      let owned = false;
      for (const [key, origin] of threads) {
        if (origin.tabId !== id) continue;
        threads.set(key, { at: origin.at });
        owned = true;
      }
      if (owned) save(threads);
    });
  }
  return id;
}

export function isLocallyFiredThread(threadId: ThreadId) {
  const origin = localThreads().get(threadId);
  if (!origin) return false;
  if (origin.tabId === undefined) return true;
  const current = readExistingTabId() ?? tabId;
  return current !== undefined && current !== null && origin.tabId === current;
}

export function markLocallyFiredThread(threadId: ThreadId, firedAt: string) {
  const threads = localThreads();
  threads.set(threadId, { at: Date.parse(firedAt), tabId: currentTabId() });
  save(threads);
}
