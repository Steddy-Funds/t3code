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
  readonly read: () => Readonly<Record<string, Kept>>;
  readonly write: (key: string, value: Kept | null) => void;
  readonly flush: () => Promise<void>;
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
): KeptPerMail<Kept> {
  const All = Schema.fromJsonString(Schema.Record(Schema.String, kept));
  const decode = Schema.decodeUnknownOption(All);
  const encode = Schema.encodeOption(All);

  let data: Record<string, Kept> = {};
  const touched = new Set<string>();
  let state: "idle" | "loading" | "loaded" | "failed" = "idle";
  let dirty = false;
  let loading: Promise<void> | null = null;
  let persisting: Promise<void> = Promise.resolve();

  const persist = (snapshot: Readonly<Record<string, Kept>>) => {
    const isEmpty = Object.keys(snapshot).length === 0;
    const encoded = isEmpty ? Option.some(null) : encode(snapshot);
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
        if (raw !== null) {
          const stored = Option.getOrElse(decode(raw), () => ({}) as Record<string, Kept>);
          const merged: Record<string, Kept> = {};
          for (const [key, value] of Object.entries(stored)) {
            if (!touched.has(key)) merged[key] = value;
          }
          data = { ...merged, ...data };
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
        persist(data);
        return;
      }
      dirty = true;
      if (state === "idle") void ready();
    },
    flush: async () => {
      await loading;
      await persisting.catch(() => undefined);
    },
  };
}
