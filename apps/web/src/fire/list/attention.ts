import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { fireAttention } from "@t3tools/client-runtime/fire/presentation";
import type { FireShelfThread } from "@t3tools/client-runtime/state/fire-shelf";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { FireEntry } from "./outboxAdapter";

export type AttentionItem =
  | FireShelfThread
  | { readonly type: "local"; readonly key: string; readonly entry: FireEntry };

export function fireAttentionItems(
  entries: readonly FireEntry[],
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "source">[],
) {
  const waiting: AttentionItem[] = [];
  const stuck: AttentionItem[] = [];
  const received = new Set<string>();
  for (const { environmentId, source } of threads) {
    if (!source.fired || source.deletedAt || source.archivedAt) continue;
    const key = scopedThreadKey({ environmentId, threadId: source.id });
    if (received.has(key)) continue;
    received.add(key);
    const status = fireAttention(source);
    if (status)
      (status === "stuck" ? stuck : waiting).push({
        type: "list-fired-thread",
        key: "fire:" + key,
        source,
        environmentId,
        fired: source.fired,
      });
  }
  for (const entry of entries) {
    if (
      entry.deletedAt ||
      entry.state === "draft" ||
      entry.draft === true ||
      received.has(
        scopedThreadKey({ environmentId: entry.environmentId, threadId: entry.input.threadId }),
      )
    )
      continue;
    const failed =
      entry.state === "not_signed" ||
      entry.state === "untranscribed" ||
      entry.sendError !== undefined ||
      entry.signedOnly !== undefined;
    (failed ? stuck : waiting).push({ type: "local", key: entry.id, entry });
  }
  return { waiting, stuck };
}
