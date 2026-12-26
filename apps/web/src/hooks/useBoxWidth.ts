import { useState } from "react";

import { observeResize } from "~/lib/observeResize";

export function useBoxWidth(initial: number) {
  const [width, setWidth] = useState(initial);
  const boxRef = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  return { width, boxRef };
}
