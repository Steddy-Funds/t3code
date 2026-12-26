import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { toastManager } from "~/components/ui/toast";

const MIN_LIFE_MS = 5 * 60_000;
const REFRESHED_LIFE_MS = 2 * MIN_LIFE_MS;

export function usePageAddress(environmentId: EnvironmentId, resource: AssetResource) {
  const gt = useGT();
  const [address, setAddress] = useState<{
    readonly src: string;
    readonly expiresAt: number;
  } | null>(null);
  const asset = useLongLivedAssetUrl(environmentId, resource);
  if (asset._tag === "Success" && (address?.expiresAt ?? 0) < asset.expiresAt) {
    setAddress({ src: asset.url, expiresAt: asset.expiresAt });
  }
  const refresh = useAssetUrlRefresh(environmentId, resource);
  const renewSrc = () => refresh().catch(() => null);
  const renew = async () => {
    const src = await renewSrc();
    if (src !== null) setAddress({ src, expiresAt: Date.now() + REFRESHED_LIFE_MS });
    else {
      toastManager.add({
        type: "error",
        title: gt`Page unavailable`,
        description: gt`Reconnect to the environment and try again.`,
      });
    }
    return src !== null;
  };
  return {
    src: address?.src ?? null,
    failed: address === null && asset._tag === "Failure",
    renewSrc,
    renew,
    prepare: () =>
      address !== null && address.expiresAt - Date.now() > MIN_LIFE_MS ? undefined : renew(),
  };
}
