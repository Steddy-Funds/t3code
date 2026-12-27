Feature: Fire a message
  Someone in the middle of something else has a thought. They press both Shift keys, say it, send it,
  and are back where they were within seconds.

  Sources: REQUEST.md, its lines as intent-<line>; the wireframes, groups box, outside, find and keys; DESIGN.md v7
  Approved: 2026-12-26, "Go — start building"
  Code: apps/web/src/components/CommandPalette.tsx
  Code: apps/web/src/components/code/pickers/doubleShift.ts
  Code: apps/web/src/components/permissions/PermissionChecklist.tsx
  Code: apps/web/src/components/settings/FireAndForgetSettings.tsx
  Code: apps/web/src/components/settings/FireRoutingSettings.tsx
  Code: apps/web/src/components/settings/KeybindingsSettings.tsx
  Code: apps/web/src/components/settings/SettingsScopeSentence.tsx
  Code: apps/web/src/components/settings/SettingsSidebarNav.tsx
  Code: apps/web/src/components/settings/SnapShotSettings.logic.ts
  Code: apps/web/src/components/settings/SnapShotSetupDialog.logic.ts
  Code: apps/web/src/components/settings/SnapShotSetupDialog.tsx
  Code: apps/web/src/components/settings/settingsScopeNavigation.ts
  Code: apps/web/src/components/settings/settingsSearch.ts
  Code: apps/web/src/components/settings/useSnapShotShortcutRecorder.tsx
  Code: apps/web/src/components/ui/button.tsx
  Code: apps/web/src/components/ui/dialog.tsx
  Code: apps/web/src/components/ui/popover.tsx
  Code: apps/web/src/connection/platform.ts
  Code: apps/web/src/fire/FireHost.tsx
  Code: apps/web/src/fire/box/FireBox.browser.test.tsx
  Code: apps/web/src/fire/box/FireBox.tsx
  Code: apps/web/src/fire/box/FireSession.tsx
  Code: apps/web/src/fire/box/FireSurface.tsx
  Code: apps/web/src/fire/box/PicturePill.tsx
  Code: apps/web/src/fire/box/ViewChip.tsx
  Code: apps/web/src/fire/box/index.ts
  Code: apps/web/src/fire/box/notices.ts
  Code: apps/web/src/fire/outbox/captures.ts
  Code: apps/web/src/fire/outbox/client.ts
  Code: apps/web/src/fire/outbox/database.ts
  Code: apps/web/src/fire/outbox/delivery.ts
  Code: apps/web/src/fire/outbox/index.ts
  Code: apps/web/src/fire/outbox/origin.ts
  Code: apps/web/src/fire/outbox/outbox.browser.test.ts
  Code: apps/web/src/fire/outbox/runner.ts
  Code: apps/web/src/fire/outbox/store.ts
  Code: apps/web/src/fire/outbox/submission.ts
  Code: apps/web/src/fire/outbox/transcribe.ts
  Code: apps/web/src/fire/view/index.ts
  Code: apps/web/src/fire/view/pieces.ts
  Code: apps/web/src/fire/view/view.browser.test.tsx
  Code: apps/web/src/i18n/translations/de.json
  Code: apps/web/src/i18n/translations/en.json
  Code: apps/web/src/i18n/translations/es.json
  Code: apps/web/src/i18n/translations/fr.json
  Code: apps/web/src/i18n/translations/ja.json
  Code: apps/web/src/i18n/translations/ko.json
  Code: apps/web/src/i18n/translations/pl.json
  Code: apps/web/src/i18n/translations/pt-BR.json
  Code: apps/web/src/i18n/translations/ru.json
  Code: apps/web/src/i18n/translations/sv.json
  Code: apps/web/src/i18n/translations/zh.json
  Code: apps/web/src/lib/desktopSnapShot.ts
  Code: apps/web/src/routes/__root.tsx
  Code: apps/web/src/routes/_chat.settings.fire-and-forget.tsx
  Code: apps/web/src/routes/_chat.settings.snap-shot.tsx
  Code: apps/web/src/speech/useDictationShortcut.ts
  Code: apps/web/src/speech/useEnvironmentSpeechInput.ts
  Code: apps/web/src/speech/useTextFieldSpeech.tsx
  Code: apps/web/src/speech/voiceInputSession.ts
  Code: apps/web/src/state/desktopSnapShot.ts
  Code: apps/web/src/threadPopoutStore.ts

  Background:
    Given the thread "Release captain" is open
    And its composer holds "Hold the release until" with the caret at the end

  Rule: One key, from anywhere
    Why: a thought is lost while you look for the place to put it.
    History:
      2026-12-26 superseded "The hotkey opens the box" by "Both Shift keys open the box": they named the key. @src:intent-23
      2026-12-26 superseded "Which key it is" by "Both Shift keys open the box": they named the key, so nothing is left to pick. @src:intent-23
      2026-12-26 superseded "The key works while another app is in front" by "It opens over any app": they want one key for the whole computer. @src:intent-23
      2026-12-26 rejected "a second key for screenshots": the screenshot now comes with every fired message. @src:intent-25

    @user @src:intent-7 @src:intent-23
    Scenario: Both Shift keys open the box
      When the user presses both Shift keys together
      Then the box "Fire and forget" is open over "Release captain"
      And the caret is in the box

    @user @src:intent-7
    Scenario: Cmd+K has it too
      When the user presses Command+K and types "fire"
      Then the first entry is "Fire and forget" with both Shift keys beside it
      And Enter opens the box

    @user @src:intent-23
    Scenario: It opens over any app
      Given a browser is in front of T3 Code
      When the user presses both Shift keys together
      Then the box "Fire and forget" is open over the browser

    @user @src:intent-43
    Scenario: T3 Code stays behind
      Given a browser is in front of T3 Code
      When the user presses both Shift keys together
      Then T3 Code stays behind the browser

    @user @src:intent-19
    Scenario: It opens over the mail
      Given the mail "Which photos should stay full size?" is open
      When the user presses both Shift keys together
      Then the box "Fire and forget" is open over the mail
      And the reply to the mail is unchanged

  Rule: Its settings are in one place
    Why: it takes over from SnapShots, and whoever looks for that key has to find it.
    History:
      2026-12-26 superseded "The key is changed in Settings" by "Its page in Settings": it takes the place of the SnapShots page. @src:intent-25

    @user @src:intent-25
    Scenario: It takes the place of SnapShots
      When the user opens Settings
      Then "Fire and forget" is where "SnapShots" was

    @open
    Scenario: Its page in Settings
      Open: what can be set? Default: the shortcut, whether it works from any app, the screenshot and the app's text, the daily mail about unsent drafts and its time, and the machine and model the agent runs on.
      When the user opens "Fire and forget" in Settings
      Then "Shortcut" shows both Shift keys
      And "From any app", "Screenshot" and "Include app text" are on
      And the daily mail about unsent drafts is on, at 18:00
      And "Machine" and "Model" can be picked

    @open
    Scenario: A key something else holds
      Open: what happens when the chosen key is taken? Default: the row names what has it, and "Save" is off.
      When the user records Command+J as the "Shortcut"
      Then the row shows "T3 Code already uses this for “Terminal: Toggle”."
      And "Save" is off

    @open
    Scenario: Tapping Shift twice
      Open: does tapping Shift twice still open Cmd+K? Default: only when fire and forget has another key. Its switch is off until then, and says why.
      Given "Shortcut" is both Shift keys
      When the user opens "Keybindings" in Settings
      Then "Double Shift opens the command palette" is off
      And it says "Off while fire and forget uses both Shift keys."

    @open
    Scenario: A Linux desktop that can't take both Shift keys
      Open: what happens where both Shift keys can't be used outside T3 Code? Default: they work inside it, and "Set up" gives the other apps a shortcut of their own.
      Given T3 Code runs on Linux with Wayland
      When the user opens "Fire and forget" in Settings
      Then "From any app" shows "This desktop needs another shortcut outside T3 Code." with "Set up"

  Rule: The message is all it needs
    Why: every question the box asks is a reason to keep the thought to yourself; the agent works out where it belongs.

    @user @src:intent-7
    Scenario: Say it or type it, and send
      When the user types "The photo picker should remember the last album." in the box
      And presses Enter
      Then the message is fired

    @user @src:intent-43
    Scenario: The box opens listening
      Given dictation is set up
      When the user presses both Shift keys together
      Then the box is recording from "0:00"
      And the first typed key turns the mic off

    @open
    Scenario: Typing turns the mic off
      Open: what happens to what was said before the first key? Default: it is transcribed into the box, before the typed words.
      Given the box is recording
      When the user types a letter
      Then the recording stops
      And the words said so far are in the box, before the typed letter

    @open
    Scenario: Enter while talking sends
      Open: one step, or stop first and read it over? Default: one step.
      Given the box is recording at "0:09"
      When the user presses Enter
      Then the box closes
      And the notice "Transcribing…" shows
      And the message is fired once it is transcribed

    @open
    Scenario: The mic is blocked
      Open: what does the box do without a mic? Default: it says "Mic blocked" with "Settings" beside it, and takes typing.
      Given macOS blocks the microphone for T3 Code
      When the user presses both Shift keys together
      Then the box shows "Mic blocked" with "Settings" beside it
      And the caret is in the box

  Rule: Sending puts you back
    Why: the point is not to lose your place, so nothing about sending may be waited for.

    @user @src:intent-7
    Scenario: Back in the composer
      When the user fires a message
      Then the box closes at once
      And the composer holds "Hold the release until" with the caret at the end

    @open
    Scenario: Back in the terminal
      Open: where does the caret go when it was in the terminal? Default: back into the terminal.
      Given the caret is in the terminal
      When the user fires a message
      Then the caret is in the terminal

    @open
    Scenario: Back in the other app
      Open: what shows over another app after sending? Default: only the app, with its focus and selection as they were.
      Given the box was opened over a browser with text selected
      When the user fires a message
      Then the browser has the focus and its text is still selected

    @open
    Scenario: It says the message is off
      Open: does anything confirm the sending? Default: the notice "Fired" with the message's first words, which turns into the result.
      When the user fires a message
      Then the notice "Fired" shows with the message's first words

  Rule: A fired message is never lost
    Why: they have stopped thinking about it, so nobody would notice that it didn't arrive.

    @open
    Scenario: The machine is asleep or offline
      Open: what does Enter do when the agent's machine can't be reached? Default: the same as always. The message is kept on this Mac and goes by itself once the machine is back.
      Given the machine "attic" is offline
      When the user fires a message
      Then the box closes at once
      And the notice "Waits for attic" shows
      And the message is fired by itself once "attic" is back

    @open
    Scenario: The words can't be transcribed
      Open: what happens to a recording that fails? Default: it is kept, with "Retry" on the notice.
      Given the user fired a recording of "0:09"
      When its transcription fails
      Then the notice "Transcription failed" shows with "Retry"
      And the recording is kept

    @open
    Scenario: It can't be signed
      Open: what happens when the signing key can't be used? Default: the message is kept, counts as stuck, and says why in the words of the normal composer. It is never sent unsigned by itself.
      Given the signing key is locked in the Keychain
      When the user fires a message
      Then the box closes at once
      And the notice "Couldn't sign: Could not unlock the signing key from Keychain." shows with "Send unsigned" and "Try again"
      And the sidebar shows "1 stuck"

    @open
    Scenario: The machine takes only signed messages
      Open: what if there is no key at all, and the machine asks for one? Default: the message is kept and counts as stuck, and the way to a key is on its row.
      Given the user has no signing key
      And the machine "attic" takes only signed messages
      When the user fires a message
      Then its row in the list of fired messages shows "This server only accepts signed messages. Set up a signing key to send." with "Identity settings"
      And the sidebar shows "1 stuck"
