import { themeEditorSurfaceCss } from "../lib/diffRendering";
import { usePaintedThemeEditorColors } from "../lib/paintedThemeEditorColors";

/** CSS to append to a code surface's own: empty unless the active theme has editor colours. */
export function useThemeEditorSurfaceCss(): string {
  return themeEditorSurfaceCss(usePaintedThemeEditorColors());
}
