import { type M, msg } from "gt-react";

import { presentGlint } from "../../lib/glint";
import { toastManager } from "../ui/toast";

/** `/color`: opens Glint's color die. Resolves to the hex to insert, or null once it was copied. */
export async function pickComposerColor(anchor: Element, m: M): Promise<string | null> {
  const outcome = await presentGlint("color", anchor, {});
  if (outcome.type === "cancelled") return null;
  if (outcome.type === "unavailable") {
    toastManager.add({ type: "warning", title: m(msg("The native color picker is unavailable")) });
    return null;
  }
  const { hex, action } = outcome.value;
  if (action !== "copy") return hex;
  void navigator.clipboard.writeText(hex);
  toastManager.add({ type: "success", title: m(msg`Copied ${{ hex }}`) });
  return null;
}
