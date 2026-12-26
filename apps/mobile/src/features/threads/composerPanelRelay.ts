import {
  composerPanelRelayDocument as buildComposerPanelRelayDocument,
  readHtmlRenderComposerFillResult,
} from "@t3tools/shared/htmlRender";
import type { ThemeAppearance } from "@t3tools/shared/themePalettes";
import * as Predicate from "effect/Predicate";

export type ComposerPanelRelayEvent =
  | { readonly kind: "error" }
  | { readonly kind: "fill"; readonly text: string }
  | { readonly kind: "refused" };

export function composerPanelRelayDocument(
  src: string,
  secret: string,
  title?: string,
  appearance?: ThemeAppearance,
  maxFillChars?: number,
) {
  return buildComposerPanelRelayDocument(src, {
    secret,
    ...(title !== undefined ? { title } : {}),
    ...(appearance !== undefined ? { appearance } : {}),
    ...(maxFillChars !== undefined ? { maxFillChars } : {}),
  });
}

export function readComposerPanelRelay(
  data: string,
  secret: string,
): ComposerPanelRelayEvent | undefined {
  let envelope: unknown;
  try {
    envelope = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(envelope) || envelope.secret !== secret) return undefined;
  if (envelope.message === null) return { kind: "error" };
  const result = readHtmlRenderComposerFillResult(envelope.message);
  if (result === undefined) return undefined;
  return result.status === "accepted" ? { kind: "fill", text: result.text } : { kind: "refused" };
}

export function canLoadComposerPanel(url: string, src: string) {
  return url === "about:blank" || url.split("#", 1)[0] === src.split("#", 1)[0];
}
