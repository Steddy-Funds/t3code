import type { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { ComposerContextRecord, OrchestrationMessageContext } from "@t3tools/contracts";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";

export type FiredMessage = NonNullable<ReturnType<typeof resolveUserMessagePresentation>["fired"]>;

export interface FiredViewChipData {
  readonly label: string;
  readonly payload?: unknown;
  readonly content?: string | undefined;
}

export function firedMessageWords(text: string): string {
  const words = replaceComposerContextReferences(text, (ref) =>
    ref.kind === "view" || ref.kind === "image" ? "" : ref.source,
  );
  if (words === text) return text;
  const endOfHeader = words.indexOf("\n");
  return endOfHeader >= 0 && !words.slice(0, endOfHeader).trim()
    ? words.slice(endOfHeader + 1)
    : words.trim();
}

export function firedMessageContext(
  context: OrchestrationMessageContext | undefined,
): OrchestrationMessageContext | undefined {
  if (!context) return undefined;
  return {
    ...context,
    records: context.records.filter((record) => record.kind !== "quote" && record.kind !== "view"),
  };
}

export function resolveFiredView(
  records: readonly ComposerContextRecord[] | undefined,
  summaries: readonly (FiredViewChipData & { readonly kind: string })[] | undefined,
): FiredViewChipData | undefined {
  const record = records?.find((item) => item.kind === "view" && "payload" in item);
  if (record?.kind === "view" && "payload" in record) return record;
  return summaries?.find((item) => item.kind === "view");
}

export function firedScreenshotsLeftOut(
  fired: Pick<FiredMessage, "screenshots" | "leftOut">,
  pictureCount: number,
): { readonly leftOut: number; readonly total: number } {
  const leftOut = fired.screenshots
    ? Math.max(0, fired.screenshots.of - fired.screenshots.passed)
    : (fired.leftOut?.length ?? 0);
  const total = fired.screenshots?.of ?? pictureCount + leftOut;
  return { leftOut, total };
}
