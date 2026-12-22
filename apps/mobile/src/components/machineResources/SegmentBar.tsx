import Svg from "react-native-svg";

import { ThemedPath } from "./ThemedPath";

const SEGMENTS = 14;
const PITCH = 8;
const segmentsPath = (from: number, to: number) => {
  let path = "";
  for (let index = from; index < to; index++) path += `M${index * PITCH} 0h6v6h-6z`;
  return path;
};

/** How full something is, in segments that stretch over the room it gets. */
export function SegmentBar(props: { readonly percent: number; readonly tripped?: boolean }) {
  const share = Math.min(1, Math.max(0, props.percent / 100));
  const filled = share === 0 ? 0 : Math.max(1, Math.round(share * SEGMENTS));
  return (
    <Svg
      width="100%"
      height={6}
      viewBox={`0 0 ${SEGMENTS * PITCH - 2} 6`}
      preserveAspectRatio="none"
    >
      <ThemedPath
        d={segmentsPath(filled, SEGMENTS)}
        colorClassName="accent-card-alt"
        fill="currentColor"
      />
      <ThemedPath
        d={segmentsPath(0, filled)}
        colorClassName={props.tripped ? "accent-danger-foreground" : "accent-primary"}
        fill="currentColor"
      />
    </Svg>
  );
}
