import {
  resolveComposerPanel,
  type ComposerPanelProps,
} from "@t3tools/client-runtime/state/composer-panel";
import type { AssetResource } from "@t3tools/contracts";
import {
  applyComposerPanelFill,
  clampComposerPanelHeight,
  remainingComposerPanelFillChars,
  type ComposerPanelFillState,
} from "@t3tools/shared/composerPanel";
import {
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  htmlRenderComposerFillLimitMessage,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
} from "@t3tools/shared/htmlRender";
import { T, Var } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { WebView } from "react-native-webview";

import { AppText } from "../../components/ui/AppText";
import { uuidv4 } from "../../lib/uuid";
import { useAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import { useHtmlRenderTheme } from "./HtmlRenderWebView";
import {
  canLoadComposerPanel,
  composerPanelRelayDocument,
  readComposerPanelRelay,
} from "./composerPanelRelay";

export function useComposerPanelFill(
  resetKey: string | null,
  readDraft: () => string,
  writeDraft: (next: string) => boolean,
  limit?: { readonly draft: string; readonly maxChars: number },
): {
  readonly onFill: (rawFill: string) => void;
  readonly onRefused: () => void;
  readonly refused: boolean;
  readonly maxFillChars: number | undefined;
} {
  const fillStateRef = useRef<{
    key: string | null;
    fill: ComposerPanelFillState | null;
  }>({ key: resetKey, fill: null });
  const [trackedFill, setTrackedFill] = useState<{
    readonly key: string | null;
    readonly fill: ComposerPanelFillState | null;
  }>({ key: resetKey, fill: null });
  const [refusedKey, setRefusedKey] = useState<string | null>(null);
  const activeTracked = trackedFill.key === resetKey ? trackedFill.fill : null;
  const maxFillChars =
    limit !== undefined
      ? remainingComposerPanelFillChars(limit.draft, activeTracked, limit.maxChars)
      : undefined;

  return {
    onFill: (rawFill: string) => {
      const previous = fillStateRef.current.key === resetKey ? fillStateRef.current.fill : null;
      const { text, state } = applyComposerPanelFill(readDraft(), rawFill, previous);
      if (writeDraft(text)) {
        const next = { key: resetKey, fill: state };
        fillStateRef.current = next;
        setTrackedFill(next);
        setRefusedKey(null);
      } else {
        setRefusedKey(resetKey);
      }
    },
    onRefused: () => {
      const previous = fillStateRef.current.key === resetKey ? fillStateRef.current.fill : null;
      if (previous !== null) {
        const current = readDraft();
        const { text, state } = applyComposerPanelFill(current, "", previous);
        if (text === current || writeDraft(text)) {
          const next = { key: resetKey, fill: state };
          fillStateRef.current = next;
          setTrackedFill(next);
        }
      }
      setRefusedKey(resetKey);
    },
    refused: resetKey !== null && refusedKey === resetKey,
    maxFillChars,
  };
}

function ComposerPanelFailure({ title }: { readonly title: string }) {
  return (
    <AppText numberOfLines={1} className="px-2 py-0.5 text-xs text-foreground-muted">
      <T>
        Unable to load <Var>{title}</Var>
      </T>
    </AppText>
  );
}

function PanelPage({
  uri,
  title,
  onFill,
  onRefused,
  onFailure,
  maxFillChars,
}: {
  readonly uri: string;
  readonly title: string;
  readonly onFill: (text: string) => void;
  readonly onRefused?: (() => void) | undefined;
  readonly onFailure: () => void;
  readonly maxFillChars?: number | undefined;
}) {
  const theme = useHtmlRenderTheme();
  const webViewRef = useRef<WebView<object>>(null);
  const [secret] = useState(uuidv4);
  const [source] = useState(() => ({
    html: composerPanelRelayDocument(
      uri + htmlRenderThemeFragment(theme) + HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
      secret,
      title,
      theme.appearance,
      maxFillChars,
    ),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts theme changes into the sandboxed WebView relay
  useEffect(() => {
    webViewRef.current?.injectJavaScript(
      `window.t3PostTheme?.(${JSON.stringify(htmlRenderThemeMessage(theme)).replaceAll("<", "\\u003c")});true;`,
    );
  }, [theme]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts the remaining reply character budget into the sandboxed WebView relay
  useEffect(() => {
    if (maxFillChars === undefined) return;
    webViewRef.current?.injectJavaScript(
      `window.t3PostFillLimit?.(${JSON.stringify(htmlRenderComposerFillLimitMessage(maxFillChars)).replaceAll("<", "\\u003c")});true;`,
    );
  }, [maxFillChars]);
  return (
    <WebView<object>
      ref={webViewRef}
      source={source}
      accessibilityLabel={title}
      originWhitelist={["*"]}
      onShouldStartLoadWithRequest={({ url }) => canLoadComposerPanel(url, uri)}
      setSupportMultipleWindows={false}
      allowFileAccess={false}
      allowsLinkPreview={false}
      allowsInlineMediaPlayback
      contentInsetAdjustmentBehavior="never"
      nestedScrollEnabled
      bounces={false}
      overScrollMode="never"
      style={{ flex: 1, backgroundColor: "transparent" }}
      onError={onFailure}
      onHttpError={onFailure}
      onContentProcessDidTerminate={onFailure}
      onRenderProcessGone={onFailure}
      onMessage={({ nativeEvent }) => {
        const event = readComposerPanelRelay(nativeEvent.data, secret);
        if (event?.kind === "error") onFailure();
        else if (event?.kind === "fill") onFill(event.text);
        else if (event?.kind === "refused") onRefused?.();
      }}
    />
  );
}

function ComposerPanelBody({
  environmentId,
  panel,
  resource,
  onFill,
  onRefused,
  refused,
  maxFillChars,
}: ComposerPanelProps & { readonly resource: AssetResource }) {
  const asset = useAssetUrlState(environmentId, resource);
  const refresh = useRefreshAssetUrl(environmentId, resource);
  const [uri, setUri] = useState<string | null>(null);
  if (uri === null && asset._tag === "Success") setUri(asset.url);
  const [failed, setFailed] = useState(false);
  const [retried, setRetried] = useState(false);
  const refreshing = useRef(false);
  const onFailure = () => {
    if (refreshing.current) return;
    if (retried) {
      setFailed(true);
      return;
    }
    refreshing.current = true;
    void refresh().then((next) => {
      refreshing.current = false;
      if (next === null) setFailed(true);
      else {
        setUri(next);
        setRetried(true);
      }
    });
  };
  const height = Math.min(
    clampComposerPanelHeight(panel.height),
    Math.floor(useWindowDimensions().height * 0.35),
  );
  if (failed || (uri === null && asset._tag === "Failure"))
    return <ComposerPanelFailure title={panel.title} />;
  return (
    <View className="mx-2 -mb-3 overflow-hidden rounded-t-2xl border border-b-0 border-border bg-screen pb-4">
      <View className="flex-row items-center justify-between gap-2 px-2 pt-2">
        <AppText
          numberOfLines={1}
          textRole="caption"
          className="flex-1 font-medium text-foreground-muted"
        >
          <T>
            <Var>{panel.title}</Var> · agent panel
          </T>
        </AppText>
        <AppText numberOfLines={1} textRole="micro" className="text-foreground-muted">
          <T>fills reply</T>
        </AppText>
      </View>
      {refused ? (
        <AppText
          accessibilityLiveRegion="polite"
          textRole="caption"
          className="px-2 pt-1 text-foreground-muted"
        >
          <T>That pick couldn't be added to the reply.</T>
        </AppText>
      ) : null}
      <View style={{ height }}>
        {uri !== null ? (
          <PanelPage
            key={retried ? "retry" : "initial"}
            uri={uri}
            title={panel.title}
            onFill={onFill}
            onRefused={onRefused}
            onFailure={onFailure}
            maxFillChars={maxFillChars}
          />
        ) : null}
      </View>
    </View>
  );
}

export function ComposerPanel(props: ComposerPanelProps) {
  const resolved = resolveComposerPanel(props.panel, props.mail);
  if (resolved.status === "arriving") return null;
  if (resolved.status === "missing") return <ComposerPanelFailure title={props.panel.title} />;
  return (
    <ComposerPanelBody
      key={`${props.environmentId}:${JSON.stringify(resolved.resource)}`}
      {...props}
      resource={resolved.resource}
    />
  );
}
