# Bundles on the Mail page meets Mail delay (#399)

## Meets
PR #399 (`agent/human-mailbox-delay-web`), which adds delaying a mail (clock menu in the mail header, undo delay, and the Delayed list in the sidebar) to `apps/web/src/components/mailbox/` and `packages/client-runtime/src/state/mailbox.ts`.

## Expectation
Delay works on an open bundle row the same way it works on a single mail: the clock button sits beside Request details in `OpenMailBundle`'s header, picks a snooze preset or custom time, and calls `mailbox.delay` with all open `mailIds` in the bundle. Undoing a bundle delay calls `mailbox.delay({ mailIds, until: null })` with all of those `mailIds`, putting the bundle back in the open queue. (agent's default, not confirmed — matches `CONTRACTS.md:71`, "Delay, Done and Undo take all of the row's ids.")

## Preserve
- Bundle page (`apps/web/src/components/mailbox/bundle/`): collapsed open bundle row in the queue, one-send multi-mail reply with strict per-row answer/comment/file routing, whole-bundle moved-on refusal, "Yes to all" chip, whole-bundle Done and Undo.
- Mail delay (#399): clock button beside Request details, keyboard presets and custom snooze, focus kept on Put off, 10s Undo, Delayed list above Answered, early Bring back now, and `mailboxDelay` capability gating.

## Think about
- `apps/web/src/components/mailbox/MailQueue.tsx`: #399 adds the Delayed section above `AnsweredLine`, while bundles maps `mailQueueRows(mails)` inside the waiting `<ul>`; keep both intact.
- `apps/web/src/components/mailbox/MailUndoNotice.tsx`: both features show an Undo notice for their newest held action (single reply/done, bundle reply/done, or delay); keep the newest-wins selection across all three.
- `apps/web/src/components/mailbox/bundle/OpenMailBundle.tsx`: once #399's delay menu button exists, pass `bundle.mails.map((m) => m.id)` into it beside `MailBundleDetailsButton` in the header, and navigate to `nextMailAfterBundle(queue, bundle)` when delayed.

## Done when
- Delaying an open bundle sends one `mailbox.delay` call with every open `mailId` in the bundle, navigates to the next queue item, and Undo calls `mailbox.delay({ mailIds, until: null })` with all of them.
- `MailBundle.browser.test.tsx`, `MailDelay.browser.test.tsx`, and `MailAnswered.browser.test.tsx` all pass together.
