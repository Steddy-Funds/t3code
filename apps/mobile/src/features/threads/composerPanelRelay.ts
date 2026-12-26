import {
  composerPanelRelayDocument as buildComposerPanelRelayDocument,
  readHtmlRenderComposerFill,
} from "@t3tools/shared/htmlRender";
import * as Predicate from "effect/Predicate";

export function composerPanelRelayDocument(src: string, secret: string, title?: string) {
  return buildComposerPanelRelayDocument(src, {
    secret,
    ...(title !== undefined ? { title } : {}),
  });
}

export function readComposerPanelRelay(data: string, secret: string): string | null | undefined {
  let envelope: unknown;
  try {
    envelope = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(envelope) || envelope.secret !== secret) return undefined;
  return envelope.message === null ? null : readHtmlRenderComposerFill(envelope.message);
}

export function canLoadComposerPanel(url: string, src: string) {
  return url === "about:blank" || url.split("#", 1)[0] === src.split("#", 1)[0];
}
