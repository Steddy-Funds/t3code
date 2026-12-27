import { mSource, msg } from "gt-react";
import { type EnvironmentId } from "@t3tools/contracts";
import type { FireCaptures } from "./captures";
import type { FireRecord } from "./database";
import { deliverNext, firstInLine } from "./delivery";
import { type FireEntries, isQueued } from "./store";
import type { FireTransport } from "./submission";

export type FireTranscriber = (
  recording: Blob,
  grantId: string,
  signal: AbortSignal,
) => Promise<string>;

export async function transcribeRecording(
  entries: FireEntries,
  row: FireRecord,
  transcribe: FireTranscriber,
  signal: AbortSignal,
) {
  const { entry, recording } = row;
  if (!recording || !entry.recording || entry.state !== "transcribing" || entry.deletedAt) return;
  let words: string;
  try {
    words = await transcribe(entry.recording, recording.grantId, signal);
    if (!words.trim()) throw new Error(mSource(msg("No speech was detected.")));
  } catch (error) {
    if (!signal.aborted) await entries.transcript(entry.id, recording.id, { error: String(error) });
    return;
  }
  if (!signal.aborted) await entries.transcript(entry.id, recording.id, { words });
}

export function startFireOutbox(options: {
  entries: FireEntries;
  transport: FireTransport;
  captures: FireCaptures;
  transcribe: FireTranscriber;
  onError: (error: unknown) => void;
  onWaiting: (environmentId: EnvironmentId) => void;
  connections: (wake: () => void) => () => void;
}) {
  const { entries, captures, transport, onError } = options;
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  const active = new Set<string>();
  const retry = new Map<string, number>();
  let timeout: number | undefined;
  let started = false;

  function run(key: string, work: () => Promise<void>) {
    if (active.has(key) || retry.has(key)) return;
    active.add(key);
    const attempt = navigator.locks
      ? navigator.locks.request("t3-fire:" + key, { signal }, work)
      : work();
    void attempt
      .catch((error: unknown) => {
        if (signal.aborted) return;
        if (key.startsWith("send:")) {
          const row = entries.all().find((item) => key === "send:" + item.environmentId);
          if (row) options.onWaiting(row.environmentId);
        } else onError(error);
        retry.set(
          key,
          window.setTimeout(() => {
            retry.delete(key);
            scan();
          }, 5_000),
        );
      })
      .finally(() => {
        active.delete(key);
        scan();
      });
  }

  function scan() {
    if (!started || signal.aborted) return;
    const now = Date.now();
    let next = Infinity;
    const machines = new Set<EnvironmentId>();
    for (const row of entries.records()) {
      const { entry } = row;
      if (entry.deletedAt) continue;
      if (entry.state === "transcribing" && entry.recording && row.recording) {
        run("voice:" + entry.id, async () => {
          await entries.refresh(entry.id);
          const live = entries.record(entry.id);
          if (live && !signal.aborted)
            await transcribeRecording(entries, live, options.transcribe, signal);
        });
      }
      if (!isQueued(row)) continue;
      if (entry.pictures.some((picture) => picture.pendingCapture)) {
        const deadline = Date.parse(entry.input.firedAt) + 4_000;
        if (deadline <= now) run("capture:" + entry.id, () => captures.expire(entry.id, now));
        else next = Math.min(next, deadline);
      }
      machines.add(entry.environmentId);
    }
    for (const environmentId of machines) {
      const row = firstInLine(entries.records(), environmentId);
      if (
        !row ||
        !isQueued(row) ||
        row.entry.sendError ||
        (row.entry.state !== "waiting" && row.entry.state !== "sending")
      )
        continue;
      const target = transport.target(environmentId);
      if (!target.connected || target.desktop === undefined) {
        next = Math.min(next, now + 30_000);
        continue;
      }
      run("send:" + environmentId, async () => {
        await entries.refresh();
        if (!signal.aborted) await deliverNext(entries, transport, environmentId, signal);
      });
    }
    window.clearTimeout(timeout);
    if (Number.isFinite(next)) timeout = window.setTimeout(scan, Math.max(0, next - now));
  }

  function wake() {
    for (const timer of retry.values()) window.clearTimeout(timer);
    retry.clear();
    scan();
  }

  const stopChanges = entries.subscribe(scan);
  const stopConnections = options.connections(scan);
  const stopListening = entries.listen(onError);
  window.addEventListener("online", wake, { signal });
  window.addEventListener("focus", wake, { signal });
  const ready = entries.refresh().then(() => {
    if (signal.aborted) return;
    started = true;
    scan();
    void captures.recover().catch(onError);
  });
  void ready.catch(onError);

  return {
    ready,
    stop() {
      lifecycle.abort();
      window.clearTimeout(timeout);
      for (const timer of retry.values()) window.clearTimeout(timer);
      stopChanges();
      stopConnections();
      stopListening();
    },
  };
}
