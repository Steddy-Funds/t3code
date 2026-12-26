import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  formatFingerprint,
  resolveMessageStandingDisplay,
  signatureProblemMessage,
  unsignedSourceMessage,
  type MessageStandingDisplay,
} from "@t3tools/client-runtime/signed-message-ui";
import type {
  ClientSurface,
  EnvironmentId,
  IdentityRosterSnapshot,
  MessageRef,
  MessageSignature,
  MessageStanding,
  OrchestrationV2CreationSource,
  OverrideRecord,
  RosterKey,
} from "@t3tools/contracts";
import { T3UIKit } from "app-t3uikit";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { currentFormattingLocale, m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

export interface ProofOverrideSummary {
  readonly how: "replaced" | "withdrawn";
  readonly by?: MessageRef | undefined;
  readonly reason?: string | undefined;
}

export function overrideRecordSummary(
  override: OverrideRecord | null | undefined,
): ProofOverrideSummary | null {
  if (!override) return null;
  const reason =
    override.how === "withdrawn" && override.text.trim().length > 0 ? override.text : undefined;
  return {
    how: override.how,
    by: override.by,
    reason,
  };
}

export function standingSymbolName(standing: MessageStanding): string {
  switch (standing) {
    case "person":
      return "person.fill.checkmark";
    case "agent":
      return "cpu";
    case "unsigned":
      return "person";
    case "bad_signature":
      return "exclamationmark.triangle";
  }
}

export function standingColor(
  standing: MessageStanding,
  theme: ReturnType<typeof useTheme>,
): string {
  switch (standing) {
    case "person":
      return theme.primaryText;
    case "bad_signature":
      return theme.danger;
    case "agent":
      return theme.secondary;
    case "unsigned":
      return theme.muted;
  }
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

export interface ProofSheetPayload {
  readonly session: number;
  readonly display: MessageStandingDisplay;
  readonly createdAt?: string | undefined;
  readonly signature?: MessageSignature | undefined;
  readonly clientSurface?: ClientSurface | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly override?: ProofOverrideSummary | null | undefined;
  readonly replaces?: OverrideRecord | null | undefined;
  readonly answersPreview?: string | undefined;
  readonly removedKey?: Pick<RosterKey, "person" | "removedAt"> | null | undefined;
  readonly onOpenMessageRef?: ((ref: MessageRef) => void) | undefined;
}

const proofSheetAtom = Atom.make<ProofSheetPayload | null>(null).pipe(Atom.keepAlive);
let proofSheetVc: ViewController | undefined;
let nativeKit: T3UIKit | undefined;
let proofSessions = 0;
const kit = () => (nativeKit ??= new T3UIKit());

function dismissProofSheet(session: number): void {
  if (appAtomRegistry.get(proofSheetAtom)?.session !== session) return;
  appAtomRegistry.set(proofSheetAtom, null);
  kit().dismissSheet();
}

function ProofSheetBody() {
  const payload = useAtomValue(proofSheetAtom);
  const theme = useTheme();
  const m = useMessages();
  if (!payload) return null;

  const { display, signature, createdAt, clientSurface, creationSource, override, replaces } =
    payload;
  const locale = currentFormattingLocale();
  const verdict = signature?.verdict;
  const problemReason =
    verdict?.is === "bad"
      ? m(signatureProblemMessage(verdict.why, payload.removedKey ?? display.rosterKey, locale))
      : display.isUnknownKey
        ? m(msg("This key is not on this server’s roster."))
        : null;
  const unsignedOrigin =
    display.effectiveStanding === "unsigned"
      ? unsignedSourceMessage(clientSurface, creationSource)
      : null;
  const formattedFp = signature ? formatFingerprint(signature.fingerprint) : null;
  const isConfirm = signature?.statement.kind === "confirm";
  const sentTime = formatIsoTime(signature?.statement.sent ?? createdAt, locale);
  const signedTime =
    signature &&
    (isConfirm ||
      (signature.statement.sent && signature.statement.date !== signature.statement.sent))
      ? formatIsoTime(signature.statement.date, locale)
      : null;
  const signerGithub =
    display.effectiveStanding === "person" ? (display.rosterKey?.github ?? []) : [];
  const personName = display.rosterKey?.person ?? null;
  const heading =
    display.effectiveStanding === "bad_signature"
      ? m(msg("Bad signature"))
      : display.isUnknownKey
        ? m(msg("Signed by an unknown key"))
        : display.effectiveStanding === "person"
          ? (personName ?? m(msg("Signed message")))
          : display.effectiveStanding === "agent"
            ? m(msg("Agent message"))
            : m(msg("Not signed"));

  const openRef = (ref: MessageRef) => {
    dismissProofSheet(payload.session);
    payload.onOpenMessageRef?.(ref);
  };

  return (
    <ScrollPage>
      <View layout={{ padding: 16, gap: 14 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Icon
            name={standingSymbolName(display.effectiveStanding)}
            size={16}
            color={standingColor(display.effectiveStanding, theme)}
          />
          <Text fontSize={17} fontWeight="semibold" color={theme.foreground}>
            {heading}
          </Text>
          {display.keyRemovedLater ? (
            <View
              layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2 }}
              style={{ background: `${theme.warning}24`, cornerRadius: 6 }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.warning}>
                {m(msg("Key removed"))}
              </Text>
            </View>
          ) : null}
          {override ? (
            <View
              layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2 }}
              style={{ background: `${theme.warning}24`, cornerRadius: 6 }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.warning}>
                {override.how === "replaced" ? m(msg("Replaced")) : m(msg("Withdrawn"))}
              </Text>
            </View>
          ) : null}
        </View>

        {signerGithub.length > 0 ? (
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
            {signerGithub.map((handle) => (
              <Pressable
                key={handle}
                onPress={() => openUrl(`https://github.com/${encodeURIComponent(handle)}`)}
              >
                <Text fontSize={14} fontWeight="medium" color={theme.primaryText}>
                  {`@${handle}`}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {problemReason ? (
          <View
            layout={{ padding: 12 }}
            style={{ background: `${theme.danger}18`, cornerRadius: 12 }}
          >
            <Text fontSize={14} color={theme.danger}>
              {problemReason}
            </Text>
          </View>
        ) : null}

        {unsignedOrigin ? (
          <Text fontSize={14} color={theme.secondary}>
            {m(unsignedOrigin)}
          </Text>
        ) : null}

        {display.isUnknownKey ? (
          <Text fontSize={13} color={theme.secondary}>
            {m(msg("Add this person in Identity settings to recognize their key."))}
          </Text>
        ) : null}

        {sentTime ? (
          <View layout={{ gap: 2 }}>
            <Text fontSize={12} color={theme.muted}>
              {signedTime ? m(msg("Sent")) : m(msg("Time"))}
            </Text>
            <Text fontSize={14} color={theme.foreground}>
              {sentTime}
            </Text>
          </View>
        ) : null}

        {signedTime ? (
          <View layout={{ gap: 2 }}>
            <Text fontSize={12} color={theme.muted}>
              {m(msg("Signed"))}
            </Text>
            <Text fontSize={14} color={theme.foreground}>
              {signedTime}
            </Text>
          </View>
        ) : null}

        {formattedFp ? (
          <View layout={{ gap: 6 }}>
            <Text fontSize={12} color={theme.muted}>
              {m(msg("Key fingerprint"))}
            </Text>
            <Pressable
              onPress={() => copyText(signature?.fingerprint ?? formattedFp)}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: 10,
              }}
              style={{ background: `${theme.foreground}10`, cornerRadius: 10 }}
            >
              <Text font={monoFont} fontSize={12} color={theme.foreground} layout={{ flex: 1 }}>
                {formattedFp}
              </Text>
              <Icon name="doc.on.doc" size={14} color={theme.secondary} />
            </Pressable>
          </View>
        ) : null}

        {payload.answersPreview ? (
          <View layout={{ gap: 2 }}>
            <Text fontSize={12} color={theme.muted}>
              {m(msg("Answered"))}
            </Text>
            <Text fontSize={14} color={theme.foreground} numberOfLines={4}>
              {payload.answersPreview}
            </Text>
          </View>
        ) : null}

        {override ? (
          <View
            layout={{ padding: 12, gap: 6 }}
            style={{ background: `${theme.warning}18`, cornerRadius: 12 }}
          >
            <Text fontSize={12} fontWeight="medium" color={theme.warning}>
              {override.how === "replaced" ? m(msg("Replaced")) : m(msg("Withdrawn"))}
            </Text>
            {override.reason ? (
              <Text fontSize={14} color={theme.foreground}>
                {m(msg`Reason: ${{ reason: override.reason }}`)}
              </Text>
            ) : null}
            {override.how === "replaced" && override.by && payload.onOpenMessageRef ? (
              <Button
                label={m(msg("Open replacement message"))}
                tone="secondary"
                onPress={() => openRef(override.by!)}
              />
            ) : null}
          </View>
        ) : null}

        {replaces && payload.onOpenMessageRef ? (
          <Button
            label={m(msg("Replaces an earlier message"))}
            tone="secondary"
            onPress={() => openRef(replaces.target)}
          />
        ) : null}
      </View>
    </ScrollPage>
  );
}

export function openProofDetailsSheet(input: Omit<ProofSheetPayload, "session">): void {
  const session = ++proofSessions;
  const payload: ProofSheetPayload = { ...input, session };
  appAtomRegistry.set(proofSheetAtom, payload);
  if (proofSheetVc === undefined) {
    proofSheetVc = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ProofSheetBody />
      </RegistryContext.Provider>,
      proofSheetVc,
    );
  }
  const title =
    input.display.effectiveStanding === "bad_signature"
      ? mNow(msg("Bad signature"))
      : (input.display.rosterKey?.person ?? mNow(msg("Message details")));
  kit().presentSheet(
    proofSheetVc,
    title,
    "",
    () => {},
    () => {
      if (appAtomRegistry.get(proofSheetAtom)?.session === session) {
        appAtomRegistry.set(proofSheetAtom, null);
      }
    },
  );
}

function standingAccessibilityTitle(
  display: MessageStandingDisplay,
  m: ReturnType<typeof useMessages>,
): string {
  switch (display.effectiveStanding) {
    case "person":
      return display.rosterKey?.person
        ? m(msg`Signed by ${{ name: display.rosterKey.person }}`)
        : m(msg("Signed by a person"));
    case "agent":
      return m(msg("Sent by an agent"));
    case "unsigned":
      return m(msg("Not signed"));
    case "bad_signature":
      return m(msg("Bad signature"));
  }
}

export function MessageStandingMark(props: {
  readonly environmentId: EnvironmentId;
  readonly createdBy: "user" | "agent";
  readonly editedByAgent?: boolean | undefined;
  readonly createdAt?: string | undefined;
  readonly signature?: MessageSignature | undefined;
  readonly clientSurface?: ClientSurface | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly roster: IdentityRosterSnapshot | null;
  readonly override?: OverrideRecord | null | undefined;
  readonly replaces?: OverrideRecord | null | undefined;
  readonly answersPreview?: string | undefined;
  readonly onOpenMessageRef?: ((ref: MessageRef) => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const display = resolveMessageStandingDisplay({
    message: {
      createdBy: props.createdBy,
      signature: props.signature,
      editedByAgent: props.editedByAgent,
    },
    roster: props.roster,
    override: props.override,
    replaces: props.replaces,
  });

  if (!display.visible) return null;

  const accessibilityTitle = standingAccessibilityTitle(display, m);

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingLeft: 4,
        paddingRight: 4,
        height: 28,
      }}
    >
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
      <MenuOverlay
        items={[]}
        onSelect={() => {}}
        accessibilityTitle={accessibilityTitle}
        onPress={() =>
          openProofDetailsSheet({
            display,
            createdAt: props.createdAt,
            signature: props.signature,
            clientSurface: props.clientSurface,
            creationSource: props.creationSource,
            override: overrideRecordSummary(display.override),
            replaces: display.replaces,
            answersPreview: props.answersPreview,
            onOpenMessageRef: props.onOpenMessageRef,
          })
        }
      />
    </View>
  );
}
