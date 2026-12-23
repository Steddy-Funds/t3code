import { useAtomValue } from "@effect/atom-react";
import {
  allowsPreviewTunnel,
  type EnvironmentId,
  type PreviewRuntime,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import { isPreviewSupportedInRuntime } from "~/previewStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadSandboxed, useThreadSandboxed } from "~/state/compute";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import {
  readEnvironmentSupportsServerBrowser,
  useEnvironmentSupportsServerBrowser,
} from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";

import { tunnelsEnvironmentLoopback } from "./browserTargetResolver";

/** Whether this desktop loads the environment's localhost itself: it is local, or its tunnel is on. */
const desktopLoadsLoopbackAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const target = get(environmentCatalog.catalogValueAtom).entries.get(environmentId)?.target;
    if (!tunnelsEnvironmentLoopback(target)) return true;
    const config = get(environmentServerConfigsAtom).get(environmentId);
    return config !== undefined && allowsPreviewTunnel(config);
  }).pipe(Atom.withLabel(`preview:desktop-loads-loopback:${environmentId}`)),
);

export function previewRuntimeFor(threadRef: ScopedThreadRef): PreviewRuntime | undefined {
  const { environmentId } = threadRef;
  // A sandbox's page stays in this desktop's own browser, whose tunnel reaches it.
  if (isPreviewSupportedInRuntime() && readThreadSandboxed(threadRef)) return undefined;
  if (!readEnvironmentSupportsServerBrowser(environmentId)) return undefined;
  // Without its tunnel, another environment's tabs stream from it, as on the web.
  if (
    isPreviewSupportedInRuntime() &&
    environmentId !== appAtomRegistry.get(primaryEnvironmentIdAtom) &&
    appAtomRegistry.get(desktopLoadsLoopbackAtom(environmentId))
  ) {
    return undefined;
  }
  return "server";
}

export function alternatePreviewRuntime(
  environmentId: EnvironmentId,
  primaryEnvironmentId: EnvironmentId | null,
  serverBrowser: boolean,
  desktopLoadsLoopback: boolean,
  snapshot: Pick<PreviewSessionSnapshot, "runtime" | "sandboxed"> | null | undefined,
): PreviewRuntime | null {
  if (!snapshot || snapshot.sandboxed || !serverBrowser || !isPreviewSupportedInRuntime())
    return null;
  if (environmentId === primaryEnvironmentId) return null;
  if (snapshot.runtime === "server") return desktopLoadsLoopback ? "desktop" : null;
  return "server";
}

export function useDesktopLoadsLoopback(environmentId: EnvironmentId): boolean {
  return useAtomValue(desktopLoadsLoopbackAtom(environmentId));
}

export function isPreviewAvailableFor(threadRef: ScopedThreadRef): boolean {
  return (
    isPreviewSupportedInRuntime() || readEnvironmentSupportsServerBrowser(threadRef.environmentId)
  );
}

export function usePreviewAvailable(threadRef: ScopedThreadRef | null): boolean {
  const serverBrowser = useEnvironmentSupportsServerBrowser(threadRef?.environmentId ?? null);
  return isPreviewSupportedInRuntime() || serverBrowser;
}

/**
 * Whether the thread's browser can load files of the environment's machine. For a thread in a
 * sandbox, the environment's own browser reaches nothing on that machine.
 */
export function isFilePreviewAvailableFor(threadRef: ScopedThreadRef): boolean {
  return (
    isPreviewSupportedInRuntime() ||
    (isPreviewAvailableFor(threadRef) && !readThreadSandboxed(threadRef))
  );
}

export function useFilePreviewAvailable(threadRef: ScopedThreadRef | null): boolean {
  const available = usePreviewAvailable(threadRef);
  const sandboxed = useThreadSandboxed(threadRef);
  return isPreviewSupportedInRuntime() || (available && !sandboxed);
}

export function rendersServerTabNatively(
  environmentId: EnvironmentId,
  primaryEnvironmentId: EnvironmentId | null,
  snapshot: Pick<PreviewSessionSnapshot, "runtime" | "headless"> | null | undefined,
): boolean {
  return (
    isElectron &&
    snapshot?.runtime === "server" &&
    !snapshot.headless &&
    primaryEnvironmentId !== null &&
    environmentId === primaryEnvironmentId
  );
}

export function useRendersServerTabNatively(
  environmentId: EnvironmentId,
  snapshot: Pick<PreviewSessionSnapshot, "runtime" | "headless"> | null | undefined,
): boolean {
  return rendersServerTabNatively(environmentId, useAtomValue(primaryEnvironmentIdAtom), snapshot);
}
