import type { MenuView } from "@react-native-menu/menu";
import type { ComponentProps, ReactNode } from "react";
import type { AccessibilityProps } from "react-native";

import type { MenuPreviewSource } from "./menuPreview";

export type MenuProps = Omit<
  ComponentProps<typeof MenuView>,
  "children" | "themeVariant" | "previewEnabled" | "previewJson"
> &
  Pick<AccessibilityProps, "accessible" | "accessibilityLabel" | "accessibilityRole"> & {
    readonly children: ReactNode;
    readonly className?: string;
    /** Shown over a menu that opens on long press; called when the press starts. */
    readonly preview?: () => MenuPreviewSource;
  };
