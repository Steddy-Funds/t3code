import type { EnvironmentId, MailId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { writeFileAtomically } from "../../lib/atomic-file";

export interface MailRef {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
}

export const mailKey = ({ environmentId, mailId }: MailRef): string =>
  JSON.stringify([environmentId, mailId]);

export function mailRefFromKey(key: string): MailRef | null {
  try {
    const parsed = JSON.parse(key) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return { environmentId: parsed[0] as EnvironmentId, mailId: parsed[1] as MailId };
    }
    return null;
  } catch {
    return null;
  }
}

export interface MailStorageBacking {
  readonly read: () => Promise<string | null>;
  readonly write: (text: string | null) => Promise<void>;
}

export interface KeptPerMail<Kept> {
  readonly ready: () => Promise<void>;
  readonly isLoaded: () => boolean;
  readonly onLoaded: (listener: (stored: Readonly<Record<string, Kept>>) => void) => () => void;
  readonly read: () => Readonly<Record<string, Kept>>;
  readonly write: (key: string, value: Kept | null) => void;
  readonly flush: () => Promise<void>;
}

export interface KeptPerMailOptions<Kept> {
  readonly merge?: (stored: Kept, current: Kept) => Kept;
}

export function documentMailBacking(fileName: string): MailStorageBacking {
  const open = async () => {
    const { File, Paths } = await import("expo-file-system");
    return new File(Paths.document, fileName);
  };
  return {
    async read() {
      const file = await open();
      return file.exists ? await file.text() : null;
    },
    async write(text) {
      try {
        const file = await open();
        if (text === null) {
          if (file.exists) file.delete();
          return;
        }
        await writeFileAtomically(file, text);
      } catch {
        return;
      }
    },
  };
}

export function createKeptPerMail<Kept, Encoded>(
  backing: MailStorageBacking,
  kept: Schema.Codec<Kept, Encoded>,
  options?: KeptPerMailOptions<Kept>,
): KeptPerMail<Kept> {
  const decodeEntry = Schema.decodeUnknownOption(kept);
  const encodeEntry = Schema.encodeOption(kept);

  const lastValidEncoded = new Map<string, Encoded>();

  const decodeAll = (raw: string): Record<string, Kept> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const entries: Array<readonly [string, Kept]> = [];
    for (const [key, value] of Object.entries(parsed)) {
      const decoded = decodeEntry(value);
      if (Option.isSome(decoded)) {
        entries.push([key, decoded.value]);
        const reencoded = encodeEntry(decoded.value);
        if (Option.isSome(reencoded)) lastValidEncoded.set(key, reencoded.value);
      }
    }
    return Object.fromEntries(entries);
  };

  const encodeAll = (snapshot: Readonly<Record<string, Kept>>): Option.Option<string | null> => {
    const entries = Object.entries(snapshot);
    if (entries.length === 0) return Option.some(null);
    const encodedEntries: Array<readonly [string, Encoded]> = [];
    for (const [key, value] of entries) {
      const encoded = encodeEntry(value);
      let wrote = false;
      if (Option.isSome(encoded)) {
        try {
          JSON.stringify(encoded.value);
          lastValidEncoded.set(key, encoded.value);
          encodedEntries.push([key, encoded.value]);
          wrote = true;
        } catch {
          wrote = false;
        }
      }
      if (!wrote) {
        const fallback = lastValidEncoded.get(key);
        if (fallback !== undefined) encodedEntries.push([key, fallback]);
      }
    }
    if (encodedEntries.length === 0) return Option.none();
    return Option.some(JSON.stringify(Object.fromEntries(encodedEntries)));
  };

  let data: Record<string, Kept> = {};
  const touched = new Set<string>();
  const loadListeners = new Set<(stored: Readonly<Record<string, Kept>>) => void>();
  let state: "idle" | "loading" | "loaded" | "failed" = "idle";
  let dirty = false;
  let loading: Promise<void> | null = null;
  let persisting: Promise<void> = Promise.resolve();

  const persist = (snapshot: Readonly<Record<string, Kept>>) => {
    const encoded = encodeAll(snapshot);
    if (Option.isNone(encoded)) return;
    const payload = encoded.value;
    persisting = persisting
      .catch(() => undefined)
      .then(() => backing.write(payload))
      .catch(() => undefined);
  };

  const ready = (): Promise<void> => {
    if (state === "loaded") return Promise.resolve();
    if (loading !== null) return loading;
    state = "loading";
    loading = backing
      .read()
      .then((raw) => {
        const stored = raw === null ? {} : decodeAll(raw);
        if (raw !== null) {
          const nextEntries: Array<readonly [string, Kept]> = [];
          const handled = new Set<string>();
          for (const [key, value] of Object.entries(stored)) {
            if (!touched.has(key)) {
              nextEntries.push([key, value]);
              handled.add(key);
            } else if (key in data && options?.merge !== undefined) {
              nextEntries.push([key, options.merge(value, data[key]!)]);
              handled.add(key);
              dirty = true;
            }
          }
          for (const [key, value] of Object.entries(data)) {
            if (!handled.has(key)) nextEntries.push([key, value]);
          }
          data = Object.fromEntries(nextEntries);
        }
        for (const listener of Array.from(loadListeners)) listener(stored);
        for (const key of Array.from(lastValidEncoded.keys())) {
          if (!(key in data)) lastValidEncoded.delete(key);
        }
        state = "loaded";
        if (dirty) {
          dirty = false;
          persist(data);
        }
      })
      .catch(() => {
        state = "failed";
      })
      .finally(() => {
        loading = null;
      });
    return loading;
  };

  return {
    ready,
    isLoaded: () => state === "loaded",
    onLoaded(listener) {
      loadListeners.add(listener);
      return () => {
        loadListeners.delete(listener);
      };
    },
    read: () => data,
    write(key, value) {
      touched.add(key);
      const before = data[key];
      if (state === "loaded" && value === null && before === undefined) return;
      const next: Record<string, Kept> = {};
      for (const [entryKey, entryValue] of Object.entries(data)) {
        if (entryKey !== key) next[entryKey] = entryValue;
      }
      if (value !== null) next[key] = value;
      data = next;
      if (state === "loaded") {
        if (value === null) lastValidEncoded.delete(key);
        persist(data);
        return;
      }
      dirty = true;
      if (state === "idle" || state === "failed") void ready();
    },
    flush: async () => {
      await loading;
      await persisting.catch(() => undefined);
    },
  };
}
