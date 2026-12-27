import type { EnvironmentId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { toastManager } from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { installFireTriggers, type FireBoxRequest } from "./box";
import { FireSession, type OpenBox } from "./box/FireSession";
import { prepareFirePanel } from "./box/FireSurface";
import { useFireNotices } from "./box/notices";
import { isDraftWorthKeeping, startFireDraftsLifecycle } from "./drafts";
import { fireEntries, resolveFireEnvironmentId, useFireEntries } from "./outbox";
import { createFireCaptures, type CaptureStatus } from "./outbox/captures";
import { fireTransport, watchFireConnections } from "./outbox/client";
import { startFireOutbox } from "./outbox/runner";
import { pendingPicture } from "./outbox/store";
import { useFireTranscriber } from "./outbox/transcribe";
import { takeView } from "./view";

export function FireHost() {
  const gt = useGT();
  const router = useRouter();
  const entries = useFireEntries();
  const [box, setBox] = useState<OpenBox>();
  const [capture, setCapture] = useState<{ id: string; status: CaptureStatus }>();
  const openId = useRef<string | undefined>(undefined);
  const flushActiveSession = useRef<(() => Promise<boolean>) | undefined>(undefined);
  const draftsLifecycle = useRef<ReturnType<typeof startFireDraftsLifecycle> | undefined>(
    undefined,
  );
  const transcribe = useFireTranscriber();
  const { onError, onWaiting } = useFireNotices(box?.id);
  const [captures] = useState(() =>
    createFireCaptures(
      fireEntries,
      window.desktopBridge ?? {},
      (id, status) => setCapture({ id, status }),
      onError,
    ),
  );

  const present = useStableCallback(
    async (request: Required<Pick<FireBoxRequest, "view">> & FireBoxRequest) => {
      const { entryId, captureId, view } = request;
      setCapture(undefined);
      const picture = captureId ? pendingPicture(captureId, request.app) : undefined;
      const prior = openId.current && fireEntries.record(openId.current)?.entry;
      const current = prior && !prior.deletedAt && prior.state !== "sending" ? prior : undefined;
      if (current && (!entryId || entryId === current.id)) {
        if (picture)
          await fireEntries.updatePictures(current.id, (items) =>
            items.some((item) => item.id === picture.id) ? items : [...items, picture],
          );
        setBox((active) =>
          active?.id === current.id
            ? {
                ...active,
                status: request.failed ? "failed" : undefined,
                presentation: active.presentation + 1,
              }
            : active,
        );
        if (captureId) await captures.attached(captureId);
        return;
      }
      if (current) {
        const flushed = (await flushActiveSession.current?.()) ?? true;
        if (!flushed) {
          if (captureId) await captures.discard(captureId, true);
          return;
        }
        const currentRow = fireEntries.record(current.id);
        if (
          currentRow &&
          currentRow.order === undefined &&
          !isDraftWorthKeeping(currentRow.entry, currentRow)
        ) {
          await fireEntries.discard(current.id, captures.discard);
        } else if (currentRow) {
          await fireEntries.shelve(current.id);
        }
      }
      const resume = entryId ?? fireEntries.current(Date.now())?.id;
      const environmentId = resolveFireEnvironmentId();
      if (!resume && !environmentId) {
        toastManager.add({
          type: "warning",
          title: gt`Choose a machine in Fire and forget settings.`,
        });
        if (captureId) await captures.discard(captureId, true);
        return;
      }
      const panel = prepareFirePanel(gt`Fire and forget`);
      const entry = resume
        ? await fireEntries.open(resume)
        : await fireEntries.create(environmentId!, view, picture);
      if (!entry) return;
      if (resume) {
        if (!entryId && fireEntries.record(entry.id)?.order === undefined) {
          await fireEntries.edit(entry.id, {
            input: { ...entry.input, context: { version: 1, records: [view] } },
          });
        }
        if (picture) {
          await fireEntries.updatePictures(entry.id, (items) =>
            items.some((item) => item.id === picture.id) ? items : [...items, picture],
          );
        }
      }
      openId.current = entry.id;
      setBox({
        id: entry.id,
        presentation: 1,
        panel: await panel,
        opener: request.opener,
        openerSelection: request.openerSelection,
        status: request.failed ? "failed" : undefined,
      });
      if (captureId) await captures.attached(captureId);
    },
  );

  const startFresh = useStableCallback(async (currentBox: OpenBox, fallbackEnv: EnvironmentId) => {
    const environmentId = resolveFireEnvironmentId() ?? fallbackEnv;
    setCapture(undefined);
    const fresh = await fireEntries.create(environmentId, takeView(true));
    openId.current = fresh.id;
    setBox({
      id: fresh.id,
      presentation: 1,
      panel: currentBox.panel,
      opener: currentBox.opener,
      openerSelection: currentBox.openerSelection,
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- own shortcut, IPC, outbox and draft reminder subscriptions on the authenticated main page, independently of the floating panel
  useEffect(() => {
    const stopCaptures = captures.listen();
    const outbox = startFireOutbox({
      entries: fireEntries,
      transport: fireTransport,
      captures,
      transcribe,
      onError,
      onWaiting,
      connections: watchFireConnections,
    });
    const drafts = startFireDraftsLifecycle({
      entries: fireEntries,
      captures,
      isOpen: (id) => openId.current === id,
      onError,
      ready: outbox.ready,
    });
    draftsLifecycle.current = drafts;
    let live = true;
    let pending = outbox.ready.catch(() => {});
    const stop = installFireTriggers(router, (request) => {
      pending = pending.then(() => (live ? present(request) : undefined)).catch(onError);
    });
    return () => {
      live = false;
      stop();
      stopCaptures();
      drafts.stop();
      if (draftsLifecycle.current === drafts) draftsLifecycle.current = undefined;
      outbox.stop();
    };
  }, [captures, onError, onWaiting, present, router, transcribe]);

  const entry = box && entries.find((entry) => entry.id === box.id);
  return box && entry && !entry.deletedAt ? (
    <FireSession
      key={entry.id}
      box={capture?.id === entry.id ? { ...box, status: capture.status } : box}
      entry={entry}
      captures={captures}
      onError={onError}
      registerFlush={(flush) => {
        flushActiveSession.current = flush;
      }}
      onNew={() => startFresh(box, entry.environmentId)}
      onClose={() => {
        if (openId.current === entry.id) openId.current = undefined;
        setBox((current) => (current?.id === entry.id ? undefined : current));
        draftsLifecycle.current?.onBoxClosed();
      }}
    />
  ) : null;
}
