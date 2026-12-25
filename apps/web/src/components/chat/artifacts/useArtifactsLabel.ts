import type { ThreadArtifactsOverview } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";

export function useArtifactsLabel() {
  const gt = useGT();
  return ({ record, notes: { length: notes } }: ThreadArtifactsOverview) => {
    if (notes === 0) return gt`Artifacts · record`;
    return record === null
      ? gt`Artifacts · ${plural({ notes }, { one: part`${{ notes }} note`, other: part`${{ notes }} notes` })}`
      : gt`Artifacts · record, ${plural({ notes }, { one: part`${{ notes }} note`, other: part`${{ notes }} notes` })}`;
  };
}
