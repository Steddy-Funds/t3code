import { useState } from "react";

import { ExpandedImageDialog } from "./ExpandedImageDialog";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";

export function useExpandedImages() {
  const [preview, expandImages] = useState<ExpandedImagePreview | null>(null);
  return {
    expandImages,
    expandedImages: preview ? (
      <ExpandedImageDialog preview={preview} onClose={() => expandImages(null)} />
    ) : null,
  };
}
