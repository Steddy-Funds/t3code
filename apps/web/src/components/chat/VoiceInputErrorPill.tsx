import { msg, useGT, useMessages } from "gt-react";
import type { VoiceInputErrorCode } from "@t3tools/client-runtime/voice-input";
import { useNavigate } from "@tanstack/react-router";
import { CircleAlertIcon, XIcon } from "lucide-react";

import { Button } from "../ui/button";
import { VoiceInputPill } from "./VoiceInputPill";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const VOICE_ERROR_LABELS: Readonly<Record<VoiceInputErrorCode, string>> = {
  "microphone-blocked": msg("Mic blocked"),
  "microphone-missing": msg("No mic found"),
  "draft-unavailable": msg("Draft unavailable"),
  "already-recording": msg("Already recording"),
  unavailable: msg("Voice input unavailable"),
  "still-transcribing": msg("Still transcribing"),
  "language-unsupported": msg("Language unsupported"),
  "start-failed": msg("Couldn’t start"),
  interrupted: msg("Recording interrupted"),
  "finish-failed": msg("Couldn’t finish"),
  "transcription-failed": msg("Transcription failed"),
  "draft-changed": msg("Draft changed"),
  "no-speech": msg("No speech heard"),
  "microphone-failed": msg("Mic failed"),
  "microphone-disconnected": msg("Mic disconnected"),
};

export function VoiceInputErrorPill(props: {
  error: string | null;
  errorAction: "retry" | "settings" | null;
  errorCode?: VoiceInputErrorCode | undefined;
  hasRecordingToRetry?: boolean | undefined;
  showMessage?: boolean | undefined;
  onMessageClick?: (() => void) | undefined;
  disabled?: boolean;
  size?: "default" | "compact" | undefined;
  onRetry(): void;
  onDismiss(): void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const message = props.error ?? gt`Voice input failed`;
  const openSettings = props.errorAction === "settings";
  const compact = props.size === "compact";
  const errorLabel = props.errorCode ? VOICE_ERROR_LABELS[props.errorCode] : undefined;
  const headline = props.showMessage
    ? message
    : errorLabel
      ? m(errorLabel)
      : gt`Voice input failed`;
  const action = openSettings
    ? { label: gt`Open voice settings`, text: gt`Settings` }
    : props.errorCode === "transcription-failed"
      ? {
          label: gt`Retry transcription`,
          text: gt({ context: "verb, retries transcription" })`Retry`,
        }
      : { label: gt`Record again`, text: gt`Record again` };
  const dismissLabel = props.hasRecordingToRetry ? gt`Discard recording` : gt`Dismiss`;
  const dismissAriaLabel = props.hasRecordingToRetry
    ? gt`Discard recording`
    : gt`Dismiss voice input error`;
  const statusContent = (
    <>
      <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      <span
        className={
          props.showMessage
            ? "min-w-0 whitespace-normal wrap-break-word text-start leading-snug"
            : "truncate"
        }
      >
        {headline}
      </span>
    </>
  );
  return (
    <VoiceInputPill tone="error" size={props.size} multiline={props.showMessage}>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size={compact ? "icon-xs-pill" : "icon-sm-pill"}
            variant="ghost"
            aria-label={dismissAriaLabel}
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.onDismiss}
            className="shrink-0"
          >
            <XIcon />
          </Button>
        }
        label={dismissLabel}
      />
      {props.onMessageClick ? (
        <span role="status" className="flex min-w-0 items-center">
          <button
            type="button"
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.onMessageClick}
            className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {statusContent}
          </button>
        </span>
      ) : (
        <SharedTooltipTrigger
          render={
            <span
              tabIndex={0}
              role="status"
              aria-label={message}
              className="flex min-w-0 items-center gap-1.5 rounded-sm text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
          onlyWhenTruncated={headline === message}
          label={message}
        >
          {statusContent}
        </SharedTooltipTrigger>
      )}
      {props.errorAction ? (
        <Button
          type="button"
          size={compact ? "xs-pill" : "sm-pill"}
          variant="outline"
          aria-label={action.label}
          disabled={props.disabled}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            if (openSettings) {
              props.onDismiss();
              void navigate({ to: "/settings/voice" });
            } else {
              props.onRetry();
            }
          }}
          className="ms-auto shrink-0"
        >
          {action.text}
        </Button>
      ) : (
        <span aria-hidden className="w-1.5 shrink-0" />
      )}
    </VoiceInputPill>
  );
}
