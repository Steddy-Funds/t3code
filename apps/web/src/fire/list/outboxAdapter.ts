import type {
  DesktopSnapShotId,
  EnvironmentId,
  FireInput,
  SignedOnlyRejection,
  SnapShotSource,
  ThreadId,
} from "@t3tools/contracts";

export interface FireEntryPicture {
  readonly id: string;
  readonly blob: Blob;
  readonly name: string;
  readonly mimeType: string;
  readonly width?: number;
  readonly height?: number;
  readonly hidden?: boolean;
  readonly source?: SnapShotSource;
  readonly captureId?: DesktopSnapShotId;
  readonly pendingCapture?: boolean;
}

export interface FireEntry {
  readonly id: string;
  readonly rev: number;
  readonly input: FireInput;
  readonly environmentId: EnvironmentId;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt?: string;
  readonly deletedAt?: string;
  readonly remindedFor?: number;
  readonly keptFor?: number;
  readonly recording?: Blob;
  readonly recordingDurationMs?: number;
  readonly transcriptionError?: string;
  readonly signingError?: string;
  readonly sendError?: string;
  readonly signedOnly?: SignedOnlyRejection;
  readonly viewLeftOut?: readonly string[];
  readonly pictures: readonly FireEntryPicture[];
  readonly state:
    | "draft"
    | "capturing"
    | "transcribing"
    | "untranscribed"
    | "waiting"
    | "not_signed"
    | "sending";
}

type EntryAction = (id: string) => Promise<unknown>;

interface FireOutbox {
  readonly useFireEntries: () => readonly FireEntry[];
  readonly isLocallyFiredThread: (id: ThreadId) => boolean;
  readonly fireEntries: {
    readonly all: () => readonly FireEntry[];
    readonly current: (now: number) => FireEntry | undefined;
    readonly open: EntryAction;
    readonly edit: (id: string, patch: Partial<FireEntry>) => Promise<unknown>;
    readonly shelve: EntryAction;
    readonly remove: EntryAction;
    readonly restore: (id: string) => Promise<FireEntry | undefined>;
    readonly fire: EntryAction;
    readonly retry: EntryAction;
    readonly sendUnsigned: EntryAction;
  };
}

const outbox = import.meta.glob<FireOutbox>("../outbox/index.ts", { eager: true })[
  "../outbox/index.ts"
];
const loadBox = import.meta.glob<{
  openFireBox: (options: { entryId: string }) => unknown;
}>("../box/index.ts")["../box/index.ts"];

const EMPTY: readonly FireEntry[] = [];
export const useFireEntries = outbox?.useFireEntries ?? (() => EMPTY);
export const fireEntries = outbox?.fireEntries;

export async function editWaitingEntry(entryId: string) {
  const box = await loadBox?.();
  return box?.openFireBox({ entryId });
}

export function isLocallyFiredThread(id: ThreadId): boolean {
  if (outbox) return outbox.isLocallyFiredThread(id);
  try {
    const origins: unknown = JSON.parse(localStorage.getItem("t3:fire:origin-threads") ?? "{}");
    if (!origins || typeof origins !== "object") return false;
    const value: unknown = Object.getOwnPropertyDescriptor(origins, id)?.value;
    if (typeof value === "number") return Date.now() - value < 86_400_000;
    if (!value || typeof value !== "object" || !("at" in value)) return false;
    return (
      typeof value.at === "number" &&
      Date.now() - value.at < 86_400_000 &&
      (!("tabId" in value) ||
        (typeof value.tabId === "string" &&
          value.tabId === sessionStorage.getItem("t3:fire:tab-id")))
    );
  } catch {
    return false;
  }
}
