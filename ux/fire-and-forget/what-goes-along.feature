Feature: What goes along
  A fired message carries what the user was looking at, with a screenshot of it, so the agent can tell where it comes from
  without asking.

  Sources: REQUEST.md, its lines as intent-<line>; the wireframes, groups box, outside and context; DESIGN.md v7
  Approved: 2026-12-26, "Go — start building"
  Code: apps/web/src/components/CommandPalette.tsx
  Code: apps/web/src/components/chat/MessagesTimeline.tsx
  Code: apps/web/src/components/ui/button.tsx
  Code: apps/web/src/components/ui/dialog.tsx
  Code: apps/web/src/components/ui/popover.tsx
  Code: apps/web/src/connection/platform.ts
  Code: apps/web/src/routes/__root.tsx
  Code: apps/web/src/speech/useDictationShortcut.ts
  Code: apps/web/src/speech/useEnvironmentSpeechInput.ts
  Code: apps/web/src/speech/useTextFieldSpeech.tsx
  Code: apps/web/src/speech/voiceInputSession.ts
  Code: apps/web/src/threadPopoutStore.ts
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

  Background:
    Given the thread "Release captain" is open, scrolled to "Two things are open for 2.4"
    And the side workspace shows "Diff" beside it
    And the terminal is open

  Rule: It carries what was on the screen
    Why: "that button" means something only next to what they were looking at.

    @user @src:intent-7
    Scenario Outline: Each piece of the view
      When the user opens the box and its chip "Release captain"
      Then the row "<piece>" shows "<what>"

      Examples:
        | piece          | what                              |
        | Thread         | Release captain                   |
        | Scrolled to    | “Two things are open for 2.4”     |
        | Side workspace | Diff, open beside the thread      |
        | Also in view   | Import checker, in its own window |
        | Terminal       | Open                              |
        | Last link      | example.com/recipes/photo-limits  |
        | T3 Code        | In front                          |

    @user @src:intent-7
    Scenario: The side workspace takes the full screen
      Given the side workspace is full screen and in focus
      When the user opens the box and its chip
      Then the row "Side workspace" shows "Diff, full screen, in focus"

    @open
    Scenario: The view is the one from before the box
      Open: when is it recorded? Default: the moment the keys are pressed.
      When the user presses both Shift keys together
      And "Release captain" gets a new message while the box is open
      Then the row "Scrolled to" still shows "“Two things are open for 2.4”"

    @open
    Scenario: Fired from another app
      Open: what of T3 Code goes along then? Default: that it was behind, with what it last showed. The other app is in the screenshot.
      Given a browser is in front of T3 Code
      When the user opens the box and its chip
      Then the row "T3 Code" shows "Behind another app"
      And the row "Thread" shows "Release captain"

    @open
    Scenario: Fired from an open mail
      Open: what does the view say when a mail is open? Default: the mail and the thread it came from, in place of the thread's rows.
      Given the mail "Which photos should stay full size?" from "Photo upload" is open
      When the user opens the box and its chip "Which photos should stay full size?"
      Then the row "Mail" shows "Which photos should stay full size? · Photo upload"

  Rule: A screenshot comes with it
    Why: they talk about what is in front of them, and one picture says which app and which part of it.
    History:
      2026-12-26 rejected "a screenshot goes to the chat that is open": it goes with the fired message, and the agent brings it where it belongs. @src:intent-25
      2026-12-26 superseded "Taking it again" by "Another press adds another screenshot": one message can show several windows, so a new screenshot no longer takes the old one's place. @src:intent-47

    @user @src:intent-25
    Scenario Outline: The app in front is in the picture
      Given <app> is in front
      When the user presses both Shift keys together
      Then the box shows a screenshot of <app>

      Examples:
        | app       |
        | T3 Code   |
        | a browser |

    @open
    Scenario: The box is not in the picture
      Open: can the box show up in its own screenshot? Default: never, on any system, also where the box has to wait for the picture to be taken.
      Given a browser is in front of T3 Code
      When the user presses both Shift keys together
      Then the screenshot shows the browser without the box

    @open
    Scenario: Another press adds another screenshot
      Open: what does the key do while the box is open? Default: it adds the window in front then, also the same window after it was scrolled.
      Given the box is open with a screenshot of a browser
      When the user brings another window to the front
      And presses both Shift keys together
      Then the footer shows a pill for each of the two screenshots

    @open
    Scenario: The same picture is added once
      Open: what if nothing on the screen changed since the last screenshot? Default: an identical picture is not added again.
      Given the box is open with a screenshot of a browser
      When the user presses both Shift keys together and the browser looks the same
      Then the footer shows one pill for it

    @open
    Scenario: A screenshot after the last one was closed
      Open: how does a screenshot come back after the x? Default: both Shift keys again.
      Given the box is open and its screenshot was taken out
      When the user presses both Shift keys together
      Then the footer shows a pill for a new screenshot of the app in front

    @open
    Scenario: The picture is still coming
      Open: does the box wait for it? Default: no. Its pill is there from the start, so nothing moves when it arrives.
      When the user presses both Shift keys together
      Then the box takes typing before the screenshot is in it
      And the words stay where they are when it arrives

    @open
    Scenario: Sent before the picture is there
      Open: does Enter wait? Default: no, the box closes, and the message waits for the picture 4 seconds at most. Pictures already there go either way.
      Given the box shows one screenshot and another is still coming
      When the user presses Enter
      Then the box closes at once
      And the message is fired with both, or with the first one after 4 seconds

    @open
    Scenario: A screenshot alone
      Open: can screenshots be sent with no words? Default: no. Send is off until there are words or a recording.
      Given the box holds no words and no recording
      And its footer shows a screenshot
      When the user presses Enter
      Then the box stays open with the screenshot

    @open
    Scenario: Screenshots aren't allowed
      Open: what if macOS doesn't let T3 Code take one? Default: the box works as always, and one quiet line leads to allowing it.
      Given macOS doesn't allow Screen Recording for T3 Code
      When the user presses both Shift keys together
      Then the box is open and its footer shows "No screenshot" with "Allow" beside it
      And the message can be fired

    @open
    Scenario: A capture fails
      Open: what shows when the permission is there and the capture still fails? Default: "Couldn't capture" in the footer, beside any pills already there, and another press tries again.
      Given macOS allows Screen Recording for T3 Code
      When the user presses both Shift keys together and the capture fails
      Then the footer shows "Couldn't capture"
      And pressing both Shift keys again tries again

    @open
    Scenario: Screenshots are switched off
      Open: does the box say so each time? Default: no, it was their choice, so nothing shows.
      Given "Screenshot" is off in Settings
      When the user presses both Shift keys together
      Then the box has no screenshot and no line about it

    @open
    Scenario: The machine is too old for screenshots
      Open: what reaches a machine that has fire and forget but can't take screenshots or the view yet? Default: the words and pasted pictures, signed over just those. The screenshots and the view stay on this Mac, and a quiet footer note says so.
      Given the agent's machine "attic" runs a T3 Code with fire and forget but without screenshots
      And the box shows a screenshot and a pasted picture
      Then the footer says quietly that screenshots and view context aren't supported on that server
      When the user fires a message
      Then the thread that gets it shows the words and the pasted picture, marked as signed
      And the screenshot never leaves this Mac

  Rule: Each picture is a pill they control
    Why: they see what goes along at a glance and can hold any of it back, while the words keep the room.
    History:
      2026-12-26 rejected "a tall picture card above the words": they want a pill in the footer. @src:intent-36 @src:intent-40
      2026-12-26 rejected "a small thumbnail box inside a white pill": they want the screenshot as the background of the pill. @src:intent-44
      2026-12-26 rejected "blurring the large hover/click preview popover when hidden": only the pill background blurs, not the large preview. @src:intent-87

    @user @walk @src:intent-36 @src:intent-40 @src:intent-44
    Scenario: A screenshot is a pill in the footer
      When the user presses both Shift keys together
      Then the screenshot is a pill in the footer of the box, beside the chip "Release captain"
      And the screenshot itself fills the pill as its background
      And the app's icon and name, "Hide" and the x are over it, and the name stays readable

    @open
    Scenario: Looking at it large
      Open: how is a pill's picture seen properly? Default: hovering or clicking the pill shows it large, with the window's full title and "Hide" or "Show" there too.
      Given the footer shows a screenshot pill
      When the user hovers over it or clicks it
      Then the picture shows large with its window title
      And it can be hidden from there

    @user @walk @src:intent-37 @src:intent-40 @src:intent-44 @src:intent-87
    Scenario: Hide blurs the pill, not the large preview
      Given the footer shows a screenshot pill
      When the user presses "Hide" on it
      Then the picture filling the pill is blurred
      And it is still recognisable as the screenshot that was taken
      When the user hovers over the hidden pill or clicks it
      Then the large preview is sharp, marked "Hidden", with "Show" beside it

    @user @src:intent-37 @src:intent-40 @src:intent-44
    Scenario: Show brings it back
      Given a screenshot pill is hidden
      When the user presses "Show" on it
      Then the picture filling the pill is sharp again

    @user @src:intent-86
    Scenario: A hidden one stays out of the message
      Given the footer shows a hidden screenshot of a browser
      When the user fires the message
      Then the fired thread shows no picture, app name or text of the browser

    @user @src:intent-27 @src:intent-36
    Scenario: Taking the screenshot out
      Given the box shows a screenshot
      When the user presses the x on it
      Then the screenshot leaves the box
      And the message is fired without it

    @open
    Scenario: What the x takes along
      Open: does anything of the app stay behind? Default: no. The picture's file is deleted, and the app's name and text go with it.
      Given the box shows a screenshot of a browser
      When the user presses the x on it
      And fires the message
      Then the fired thread shows no picture, app name or text of the browser

    @open
    Scenario: A picture they paste
      Open: does a pasted picture have the same controls, and can the agent leave it out? Default: it is a pill with an x and no "Hide", and it goes to every thread the message reaches.
      Given the box shows a screenshot
      When the user pastes a picture
      Then the footer shows it as a second, compact pill, filled by the picture, with only an x
      And after firing, the picture is with the message in the thread that gets it

  Rule: It stays out of the way until asked for
    Why: it is right nearly every time, and reading it takes longer than saying the message.

    @user @src:intent-43
    Scenario: One chip in the box
      When the user presses both Shift keys together
      Then the box shows one chip, "Release captain", with icons for the side workspace, the terminal and the link

    @open
    Scenario: One piece is left out
      Open: how is a piece left out? Default: the x on its row, for this message only.
      Given the chip "Release captain" is open
      When the user presses the x on "Last link"
      Then the row "Last link" is struck through with a plus to put it back
      And the message is fired without the link

    @open
    Scenario: Everything is left out
      Open: what shows when every piece is left out? Default: the chip says "View left out", with a plus that puts it all back. Each picture has its own pill.
      Given the chip "Release captain" is open
      When the user presses the x on every row
      Then the chip shows "View left out"

    @open
    Scenario: The next message starts whole
      Open: is leaving something out remembered? Default: only for that message.
      Given the last message was fired without "Last link"
      When the user opens the box and its chip
      Then the row "Last link" goes along
