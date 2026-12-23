import { useAtomValue } from "@effect/atom-react";
import type {
  DesktopPreviewBridge,
  DesktopPreviewWebviewConfig,
  EnvironmentId,
  PreviewService,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { previewBridge } from "~/components/preview/previewBridge";
import { environmentCatalog } from "~/connection/catalog";

import { tunnelsEnvironmentLoopback } from "./browserTargetResolver";

const PREVIEW_CONFIG_STALE_TIME_MS = 5 * 60_000;
const PREVIEW_CONFIG_IDLE_TTL_MS = 10 * 60_000;

export class PreviewWebviewBridgeUnavailableError extends Schema.TaggedError<PreviewWebviewBridgeUnavailableError>()(
  "PreviewWebviewBridgeUnavailableError",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `Desktop preview configuration is unavailable for environment "${this.environmentId}".`;
  }
}

export class PreviewWebviewConfigLoadError extends Schema.TaggedError<PreviewWebviewConfigLoadError>()(
  "PreviewWebviewConfigLoadError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to load desktop preview configuration for environment "${this.environmentId}".`;
  }
}

export const PreviewWebviewConfigError = Schema.Union([
  PreviewWebviewBridgeUnavailableError,
  PreviewWebviewConfigLoadError,
]);
export type PreviewWebviewConfigError = typeof PreviewWebviewConfigError.Type;

type PreviewConfigBridge = Pick<DesktopPreviewBridge, "getPreviewConfig">;

const loadPreviewWebviewConfig = (
  environmentId: EnvironmentId,
  profileId: string | undefined,
  tunnelLoopback: boolean,
  service: PreviewService | undefined,
  sandboxed: boolean,
  bridge: PreviewConfigBridge | null = previewBridge,
): Effect.Effect<DesktopPreviewWebviewConfig, PreviewWebviewConfigError> => {
  if (bridge === null) {
    return Effect.fail(new PreviewWebviewBridgeUnavailableError({ environmentId }));
  }

  return Effect.tryPromise({
    try: () =>
      bridge.getPreviewConfig(environmentId, profileId, tunnelLoopback, service, sandboxed),
    catch: (cause) => new PreviewWebviewConfigLoadError({ environmentId, cause }),
  });
};

// Atom.family needs a primitive key.
type ConfigKey = readonly [
  environmentId: EnvironmentId,
  profileId: string | null,
  service: PreviewService | null,
  sandboxed: boolean,
];

const previewWebviewConfigAtom = Atom.family((key: string) => {
  const [environmentId, profileId, service, sandboxed] = JSON.parse(key) as ConfigKey;
  // The catalog knows the target before the environment connects, and a change re-routes the partition.
  return Atom.make((get) =>
    loadPreviewWebviewConfig(
      environmentId,
      profileId ?? undefined,
      // A sandbox's page always goes through its tunnel, also from the machine that runs T3 Code.
      service !== null ||
        tunnelsEnvironmentLoopback(
          get(environmentCatalog.catalogValueAtom).entries.get(environmentId)?.target,
        ),
      service ?? undefined,
      sandboxed,
    ),
  ).pipe(
    Atom.swr({
      staleTime: PREVIEW_CONFIG_STALE_TIME_MS,
      revalidateOnMount: true,
    }),
    Atom.setIdleTTL(PREVIEW_CONFIG_IDLE_TTL_MS),
    Atom.withLabel(`preview:webview-config:${key}`),
  );
});

export function usePreviewWebviewConfig(
  environmentId: EnvironmentId,
  profileId?: string,
  service?: PreviewService,
  sandboxed = false,
): DesktopPreviewWebviewConfig | null {
  const key: ConfigKey = [environmentId, profileId ?? null, service ?? null, sandboxed];
  const result = useAtomValue(previewWebviewConfigAtom(JSON.stringify(key)));
  return AsyncResult.getOrElse(result, () => null);
}
