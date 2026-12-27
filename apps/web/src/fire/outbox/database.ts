import type {
  DesktopSnapShotId,
  EnvironmentId,
  FireInput,
  SignedOnlyRejection,
  SnapShotSource,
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
  readonly viewLeftOut?: ReadonlyArray<string>;
  readonly pictures: ReadonlyArray<FireEntryPicture>;
  readonly state:
    | "draft"
    | "capturing"
    | "transcribing"
    | "untranscribed"
    | "waiting"
    | "not_signed"
    | "sending";
}

export interface FirePendingRecording {
  readonly id: string;
  readonly at: number;
  readonly grantId: string;
  readonly blob: Blob;
  readonly durationMs: number;
}

export interface FireRecord {
  readonly entry: FireEntry;
  readonly version: number;
  readonly order?: number | undefined;
  readonly editing?: boolean | undefined;
  readonly wire?: FireInput | undefined;
  readonly unsigned?: boolean | undefined;
  readonly needsSignature?: boolean | string | undefined;
  readonly recording?:
    | {
        readonly id: string;
        readonly at: number;
        readonly grantId: string;
        readonly inserted?: string;
      }
    | undefined;
  readonly pendingRecordings?: ReadonlyArray<FirePendingRecording> | undefined;
  readonly previousRecordings?: ReadonlyArray<Blob> | undefined;
}

export const FIRE_DATABASE = "t3-fire-outbox";

function openDatabase(name: string) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("entries", { keyPath: "entry.id" });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

type Change = (current: FireRecord | undefined, nextOrder: number) => FireRecord | undefined;

export function fireDatabase(name: string, publish: (rows: readonly FireRecord[]) => void) {
  let connection: Promise<IDBDatabase> | undefined;
  const connect = () =>
    (connection ??= openDatabase(name).catch((error: unknown) => {
      connection = undefined;
      throw error;
    }));
  let channel: BroadcastChannel | undefined;
  const records = new Map<string, FireRecord>();

  function updateSnapshot(id: string, record: FireRecord | undefined) {
    if (record) records.set(id, record);
    else records.delete(id);
    publish(Array.from(records.values()));
  }

  async function refresh(id?: string) {
    const db = await connect();
    return new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("entries");
      const request = transaction.objectStore("entries").getAll(id);
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => {
        const rows: FireRecord[] = request.result;
        if (id !== undefined) updateSnapshot(id, rows[0]);
        else {
          records.clear();
          for (const row of rows) records.set(row.entry.id, row);
          publish(rows);
        }
        resolve();
      };
    });
  }

  async function change(
    id: string,
    mutate: Change,
    enqueue = false,
    beforePublish?: (next: FireRecord | undefined) => void,
  ) {
    const db = await connect();
    return new Promise<FireRecord | undefined>((resolve, reject) => {
      const transaction = db.transaction("entries", "readwrite", { durability: "strict" });
      const store = transaction.objectStore("entries");
      const request = store.getAll(enqueue ? undefined : id);
      let next: FireRecord | undefined;
      let changed = false;
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => {
        if (changed) {
          beforePublish?.(next);
          updateSnapshot(id, next);
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
          channel?.postMessage(id);
        }
        resolve(next);
      };
      request.onsuccess = () => {
        try {
          const rows: FireRecord[] = request.result;
          const current = rows.find((row) => row.entry.id === id);
          const order = enqueue ? rows.reduce((n, row) => Math.max(n, row.order ?? 0), 0) + 1 : 0;
          next = mutate(current, order);
          if (current === next) return;
          changed = true;
          if (next) {
            next = { ...next, version: (current?.version ?? 0) + 1 };
            store.put(next);
          } else store.delete(id);
        } catch (error) {
          reject(error);
          transaction.abort();
        }
      };
    });
  }

  async function clearEnvironment(environmentId: EnvironmentId) {
    const db = await connect();
    return new Promise<readonly DesktopSnapShotId[]>((resolve, reject) => {
      const transaction = db.transaction("entries", "readwrite", { durability: "strict" });
      const store = transaction.objectStore("entries");
      const request = store.getAll();
      const removedIds: string[] = [];
      const captures: DesktopSnapShotId[] = [];
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => {
        if (removedIds.length) {
          for (const id of removedIds) records.delete(id);
          publish(Array.from(records.values()));
          for (const id of removedIds) {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
            channel?.postMessage(id);
          }
        }
        resolve(captures);
      };
      request.onsuccess = () => {
        try {
          const rows: FireRecord[] = request.result;
          for (const row of rows) {
            if (row.entry.environmentId !== environmentId) continue;
            removedIds.push(row.entry.id);
            for (const picture of row.entry.pictures) {
              if (picture.captureId) captures.push(picture.captureId);
            }
            store.delete(row.entry.id);
          }
        } catch (error) {
          reject(error);
          transaction.abort();
        }
      };
    });
  }

  return {
    change,
    clearEnvironment,
    refresh,
    listen(onError: (error: unknown) => void) {
      if (typeof BroadcastChannel === "undefined") return () => {};
      const bus = new BroadcastChannel(name);
      channel = bus;
      bus.onmessage = (event: MessageEvent<string>) => void refresh(event.data).catch(onError);
      return () => {
        bus.close();
        if (channel === bus) channel = undefined;
      };
    },
    async close() {
      (await connection)?.close();
      connection = undefined;
    },
  };
}
