import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  findOverrideForMessage,
  resolveQuoteProofDisplay,
  type MessageStandingDisplay,
} from "@t3tools/client-runtime/signed-message-ui";
import type { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  readView,
  type ComposerContextRecord,
  type EnvironmentId,
  type IdentityRosterSnapshot,
  type MessageRef,
  type OrchestrationMessageContext,
  type ThreadPlace,
} from "@t3tools/contracts";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { T3UIKit } from "app-t3uikit";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import {
  currentFormattingLocale,
  m as mNow,
  type MessageResolver,
  useMessages,
} from "../../i18n/messages.ts";
import { useMachineName } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentOverrides } from "../../state/signedMessages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  openProofDetailsSheet,
  overrideRecordSummary,
  standingColor,
  standingSymbolName,
} from "./MessageStanding.tsx";

export type FiredMessage = NonNullable<ReturnType<typeof resolveUserMessagePresentation>["fired"]>;

export interface FiredViewChipData {
  readonly label: string;
  readonly payload?: unknown;
  readonly content?: string | undefined;
}

export function firedMessageWords(text: string): string {
  const words = replaceComposerContextReferences(text, (ref) =>
    ref.kind === "view" || ref.kind === "image" ? "" : ref.source,
  );
  if (words === text) return text;
  const endOfHeader = words.indexOf("\n");
  return endOfHeader >= 0 && !words.slice(0, endOfHeader).trim()
    ? words.slice(endOfHeader + 1)
    : words.trim();
}

export function firedMessageContext(
  context: OrchestrationMessageContext | undefined,
): OrchestrationMessageContext | undefined {
  if (!context) return undefined;
  return {
    ...context,
    records: context.records.filter((record) => record.kind !== "quote" && record.kind !== "view"),
  };
}

export function resolveFiredView(
  records: readonly ComposerContextRecord[] | undefined,
  summaries: readonly (FiredViewChipData & { readonly kind: string })[] | undefined,
): FiredViewChipData | undefined {
  const record = records?.find((item) => item.kind === "view" && "payload" in item);
  if (record?.kind === "view" && "payload" in record) return record;
  return summaries?.find((item) => item.kind === "view");
}

export function firedViewDetails(view: FiredViewChipData, m: MessageResolver) {
  const details = readView(view.payload);
  const { thread, mail, side, terminal } = details;
  const label = view.label || thread?.title || mail?.title || m(msg("View"));
  const rows = (
    [
      [m(msg("Thread")), thread?.title === label ? undefined : thread?.title],
      [m(msg("In view")), thread?.startsWith],
      [m(msg("Mail")), mail?.title === label ? undefined : mail?.title],
      [m(msg("From")), mail?.from?.title],
      [m(msg("Page")), details.page],
      [m(msg("Side panel")), side?.showing],
      [
        m(msg("Terminal")),
        terminal ? (terminal.focused ? m(msg("In focus")) : m(msg("Open"))) : null,
      ],
      [
        m(msg("Other threads")),
        details.threadsInView
          ?.filter(
            (item) =>
              item.threadId !== thread?.threadId || item.environmentId !== thread.environmentId,
          )
          .map((item) => item.title)
          .join(", "),
      ],
      [m(msg("Last link")), details.lastLink?.url],
      [m(msg("Left out")), details.leftOut?.join(", ")],
    ] as ReadonlyArray<readonly [string, string | null | undefined]>
  ).filter((row): row is readonly [string, string] => Boolean(row[1]));
  return {
    label,
    rows,
    fallback: view.content || m(msg("No view details available")),
  };
}

export function firedScreenshotsLeftOut(
  fired: Pick<FiredMessage, "screenshots" | "leftOut">,
  pictureCount: number,
): { readonly leftOut: number; readonly total: number } {
  const leftOut = fired.screenshots
    ? Math.max(0, fired.screenshots.of - fired.screenshots.passed)
    : (fired.leftOut?.length ?? 0);
  const total = fired.screenshots?.of ?? pictureCount + leftOut;
  return { leftOut, total };
}

function formatIsoTime(iso: string | undefined, locale: string): string | null {
  if (!iso) return null;
  const parsed = DateTime.make(iso);
  if (Option.isNone(parsed)) return iso;
  try {
    return DateTime.formatIntl(
      parsed.value,
      new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    );
  } catch {
    return iso;
  }
}

type FiredSheetPayload =
  | {
      readonly kind: "view";
      readonly session: number;
      readonly rows: ReadonlyArray<readonly [string, string]>;
      readonly fallback: string;
    }
  | {
      readonly kind: "details";
      readonly session: number;
      readonly firedAt: string;
      readonly machine: string | null;
      readonly from: ThreadPlace;
      readonly signed: string;
      readonly note: string | undefined;
      readonly leftOut: number;
      readonly total: number;
      readonly onOpenFiredThread?: ((place: ThreadPlace) => void) | undefined;
    };

const firedSheetAtom = Atom.make<FiredSheetPayload | null>(null).pipe(Atom.keepAlive);
let firedSheetVc: ViewController | undefined;
let nativeKit: T3UIKit | undefined;
let firedSessions = 0;
const kit = () => (nativeKit ??= new T3UIKit());

function dismissFiredSheet(session: number): void {
  if (appAtomRegistry.get(firedSheetAtom)?.session !== session) return;
  appAtomRegistry.set(firedSheetAtom, null);
  kit().dismissSheet();
}

function presentFiredSheet(payload: FiredSheetPayload, title: string): void {
  appAtomRegistry.set(firedSheetAtom, payload);
  if (firedSheetVc === undefined) {
    firedSheetVc = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <FiredSheetBody />
      </RegistryContext.Provider>,
      firedSheetVc,
    );
  }
  kit().presentSheet(
    firedSheetVc,
    title,
    "",
    () => {},
    () => {
      if (appAtomRegistry.get(firedSheetAtom)?.session === payload.session) {
        appAtomRegistry.set(firedSheetAtom, null);
      }
    },
  );
}

function FiredSheetBody() {
  const payload = useAtomValue(firedSheetAtom);
  const theme = useTheme();
  const m = useMessages();
  if (!payload) return null;

  if (payload.kind === "view") {
    return (
      <ScrollPage background={theme.sheet}>
        <View layout={{ padding: 16, gap: 14 }}>
          {payload.rows.length > 0 ? (
            payload.rows.map(([name, value]) => (
              <View key={name} layout={{ gap: 2 }}>
                <Text fontSize={12} color={theme.muted}>
                  {name}
                </Text>
                <Text fontSize={14} color={theme.foreground}>
                  {value}
                </Text>
              </View>
            ))
          ) : (
            <Text fontSize={14} color={theme.secondary}>
              {payload.fallback}
            </Text>
          )}
        </View>
      </ScrollPage>
    );
  }

  const locale = currentFormattingLocale();
  const time = formatIsoTime(payload.firedAt, locale) ?? payload.firedAt;
  const firedLine = payload.machine ? m(msg`${{ time }} on ${{ machine: payload.machine }}`) : time;

  return (
    <ScrollPage background={theme.sheet}>
      <View layout={{ padding: 16, gap: 14 }}>
        <View layout={{ gap: 2 }}>
          <Text fontSize={12} color={theme.muted}>
            {m(msg("Fired"))}
          </Text>
          <Text fontSize={14} color={theme.foreground}>
            {firedLine}
          </Text>
        </View>
        <View layout={{ gap: 2 }}>
          <Text fontSize={12} color={theme.muted}>
            {m(msg("Passed on by"))}
          </Text>
          <Text fontSize={14} color={theme.foreground}>
            {payload.from.title || m(msg("Untitled thread"))}
          </Text>
        </View>
        <View layout={{ gap: 2 }}>
          <Text fontSize={12} color={theme.muted}>
            {m(msg("Signed"))}
          </Text>
          <Text fontSize={14} color={theme.foreground}>
            {payload.signed}
          </Text>
        </View>
        {payload.note ? (
          <View layout={{ gap: 4, paddingTop: 10 }}>
            <View layout={{ height: 1, marginBottom: 8 }} style={{ background: theme.border }} />
            <Text fontSize={12} color={theme.muted}>
              {m(msg("Agent’s note"))}
            </Text>
            <Text fontSize={14} color={theme.foreground}>
              {payload.note}
            </Text>
          </View>
        ) : null}
        {payload.leftOut > 0 && payload.onOpenFiredThread ? (
          <Pressable
            onPress={() => {
              const open = payload.onOpenFiredThread;
              const target = payload.from;
              dismissFiredSheet(payload.session);
              open?.(target);
            }}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 10,
              paddingBottom: 10,
              borderWidth: 1,
            }}
            style={{ borderColor: theme.border, cornerRadius: 12 }}
          >
            <Text fontSize={14} fontWeight="medium" color={theme.primaryText} layout={{ flex: 1 }}>
              {m(
                msg`Screenshots: ${{ leftOut: payload.leftOut }} of ${{ total: payload.total }} left out`,
              )}
            </Text>
            <Icon name="arrow.up.right" size={14} color={theme.primaryText} />
          </Pressable>
        ) : null}
      </View>
    </ScrollPage>
  );
}

export function FiredViewChip({
  records,
  summaries,
}: {
  readonly records: readonly ComposerContextRecord[] | undefined;
  readonly summaries: readonly (FiredViewChipData & { readonly kind: string })[] | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const view = resolveFiredView(records, summaries);
  if (!view) return null;
  const { label, rows, fallback } = firedViewDetails(view, m);

  return (
    <Pressable
      onPress={() =>
        presentFiredSheet({ kind: "view", session: ++firedSessions, rows, fallback }, label)
      }
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 10,
        paddingRight: 10,
        paddingTop: 4,
        paddingBottom: 4,
      }}
      style={{ background: theme.groupedCard, cornerRadius: 14 }}
    >
      <Icon name="desktopcomputer" size={13} color={theme.iconSubtle} />
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flexShrink: 1, maxWidth: 180 }}
      >
        {label}
      </Text>
      <Icon name="chevron.right" size={11} color={theme.iconSubtle} />
    </Pressable>
  );
}

function signedSummary(
  display: MessageStandingDisplay,
  fired: FiredMessage,
  m: MessageResolver,
): string {
  const person = display.rosterKey?.person ?? fired.quote.signer?.person;
  if (display.effectiveStanding === "bad_signature") return m(msg("Bad signature"));
  if (display.isUnknownKey) return m(msg("Unknown key"));
  if (display.effectiveStanding === "person") return person ?? m(msg("Signed message"));
  return fired.quote.signature ? m(msg("Not checked")) : m(msg("Unsigned"));
}

export function FiredMessageDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly viaEnvironmentId?: EnvironmentId | undefined;
  readonly fired: FiredMessage;
  readonly pictureCount?: number | undefined;
  readonly roster: IdentityRosterSnapshot | null;
  readonly onOpenFiredThread?: ((place: ThreadPlace) => void) | undefined;
  readonly onOpenMessageRef?: ((ref: MessageRef) => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const {
    fired,
    environmentId,
    viaEnvironmentId = environmentId,
    roster,
    pictureCount = 0,
  } = props;
  const { quote } = fired;
  const overrides = useEnvironmentOverrides(quote.source.environmentId);
  const liveOverride = overrides ? findOverrideForMessage(overrides.overrides, quote.source) : null;
  const effectiveOverride = quote.overridden ?? overrideRecordSummary(liveOverride);
  const { display, removedKey } = resolveQuoteProofDisplay(quote, roster, { liveOverride });
  const machine = useMachineName(fired.from.environmentId, viaEnvironmentId);
  const { leftOut, total } = firedScreenshotsLeftOut(fired, pictureCount);
  const signed = signedSummary(display, fired, m);

  return (
    <View layout={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
      <Pressable
        onPress={() =>
          presentFiredSheet(
            {
              kind: "details",
              session: ++firedSessions,
              firedAt: fired.firedAt,
              machine,
              from: fired.from,
              signed,
              note: fired.note,
              leftOut,
              total,
              onOpenFiredThread: props.onOpenFiredThread,
            },
            mNow(msg("Fire and forget")),
          )
        }
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingLeft: 4,
          paddingRight: 4,
          height: 28,
        }}
      >
        <Icon name="paperplane" size={12} color={theme.secondary} />
        <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
          {m(msg("Fire and forget"))}
        </Text>
      </Pressable>
      {display.visible ? (
        <Pressable
          onPress={() =>
            openProofDetailsSheet({
              display,
              createdAt: quote.sentAt,
              signature: quote.signature,
              override: effectiveOverride,
              removedKey,
              onOpenMessageRef: props.onOpenMessageRef,
            })
          }
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingLeft: 4,
            paddingRight: 4,
            height: 28,
          }}
        >
          {effectiveOverride ? (
            <Text fontSize={12} fontWeight="medium" color={theme.warning}>
              {effectiveOverride.how === "replaced" ? m(msg("Replaced")) : m(msg("Withdrawn"))}
            </Text>
          ) : null}
          <Icon
            name={standingSymbolName(display.effectiveStanding)}
            size={13}
            color={standingColor(display.effectiveStanding, theme)}
          />
          {display.effectiveStanding === "bad_signature" ? (
            <Text fontSize={12} fontWeight="bold" color={theme.danger}>
              {m(msg("Bad signature"))}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {effectiveOverride?.how === "replaced" && effectiveOverride.by && props.onOpenMessageRef ? (
        <Pressable
          onPress={() => props.onOpenMessageRef?.(effectiveOverride.by!)}
          layout={{ paddingLeft: 4, paddingRight: 4, height: 28, justifyContent: "center" }}
        >
          <Text fontSize={12} fontWeight="medium" color={theme.primaryText}>
            {m(msg("See replacement"))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
