import type { AppSymbolName } from "./AppSymbol";

export interface MenuPreviewLine {
  readonly symbol: Extract<AppSymbolName, string>;
  readonly text: string;
  readonly note?: string;
  readonly noteIsAlert?: boolean;
}

/** What a long press shows above a menu; absent parts take no room. The iOS menu decodes it. */
export interface MenuPreviewContent {
  readonly title: string;
  readonly lines: ReadonlyArray<MenuPreviewLine>;
  /** `text` is missing while it loads, with its room already reserved. */
  readonly prompt?: { readonly label: string; readonly text?: string };
  readonly footer?: string;
}

export const MENU_PREVIEW_PROMPT_LINES = 4;

export interface MenuPreviewSource {
  /** What is known without asking a server. */
  readonly initial: () => MenuPreviewContent;
  /** Called when the menu opens: fetches the rest and reports each change until disposed. */
  readonly watch: (show: (content: MenuPreviewContent) => void) => () => void;
}
