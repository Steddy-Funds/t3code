import {
  type ComputeSignIn,
  computeOfferedSizes,
  computeProviderChange,
  computeProviderFailureCopy,
  computeSetUpHolds,
} from "@t3tools/client-runtime/state/compute-providers";
import type { ComputeProviderEntry, ComputeProviders, EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";

import { useComputeProviderRequests, useComputeRequest } from "../../state/compute";

export interface ComputeProviderProps {
  readonly environmentId: EnvironmentId;
  readonly compute: ComputeProviders;
  readonly entry: ComputeProviderEntry;
}

/** Changes one provider, a request at a time. */
export function useComputeProviderChange(
  { environmentId, compute, entry }: ComputeProviderProps,
  typedSignIn?: ComputeSignIn["by"],
) {
  const m = useMessages();
  const requests = useComputeProviderRequests(environmentId);
  const signInBy = typedSignIn ?? entry.setup?.account?.by ?? "machine";
  const request = useComputeRequest((failure) =>
    computeProviderFailureCopy(failure, entry.provider, signInBy, compute, m),
  );
  const offered = computeOfferedSizes(entry, compute.setup?.kinds ?? []);
  return {
    ...request,
    pending: request.pending || computeSetUpHolds(entry, environmentId, compute),
    requests,
    offered,
    save: (
      change: Parameters<typeof computeProviderChange>[3],
      onDone?: (saved: ComputeProviders) => void,
    ) => {
      if (entry.setup)
        void request.send(
          requests.saveProvider(computeProviderChange(entry, entry.setup, offered, change)),
          onDone,
        );
    },
  };
}
