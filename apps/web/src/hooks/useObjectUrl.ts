import { useEffect, useState } from "react";

export function useObjectUrl(blob: Blob | null): string | null {
  const [made, setMade] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an object URL holds memory outside React until it is revoked
  useEffect(() => {
    if (blob === null) return;
    const url = URL.createObjectURL(blob);
    // oxlint-disable-next-line react/set-state-in-effect -- the address exists only once the effect made it
    setMade(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return blob === null ? null : made;
}
