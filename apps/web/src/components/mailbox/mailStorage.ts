import type { EnvironmentId, MailId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveStorage } from "~/lib/storage";

export interface MailRef {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
}

export const mailKey = ({ environmentId, mailId }: MailRef) =>
  JSON.stringify([environmentId, mailId]);

const storage = resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);

export function keptPerMail<Kept, Encoded>(name: string, kept: Schema.Codec<Kept, Encoded>) {
  const All = Schema.fromJsonString(Schema.Record(Schema.String, kept));
  const decode = Schema.decodeUnknownOption(All);
  const encode = Schema.encodeOption(All);
  const read = (): Readonly<Record<string, Kept>> =>
    Option.getOrElse(decode(storage.getItem(name)), () => ({}));
  return {
    read,
    write(key: string, value: Kept | null) {
      const { [key]: before, ...others } = read();
      if (value === null && before === undefined) return;
      const next = value === null ? others : { ...others, [key]: value };
      if (Object.keys(next).length === 0) {
        storage.removeItem(name);
        return;
      }
      Option.map(encode(next), (text) => storage.setItem(name, text));
    },
  };
}
