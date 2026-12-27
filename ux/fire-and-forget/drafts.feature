Feature: Stop, and go on later
  Someone building a message needs another window, or is pulled away. They put the box down, come
  back to it, and nothing they said is gone.

  Sources: REQUEST.md, its lines as intent-<line>; DESIGN.md v7
  Approved: 2026-12-26, "Go — start building"
  Code: apps/web/src/fire/FireHost.tsx
  Code: apps/web/src/fire/box/FireBox.tsx
  Code: apps/web/src/fire/box/FireSession.tsx
  Code: apps/web/src/fire/box/FireSurface.tsx
  Code: apps/web/src/fire/box/notices.ts
  Code: apps/web/src/fire/drafts/DraftsSection.tsx
  Code: apps/web/src/fire/drafts/drafts.browser.test.tsx
  Code: apps/web/src/fire/drafts/drafts.logic.test.ts
  Code: apps/web/src/fire/drafts/index.ts
  Code: apps/web/src/fire/drafts/model.ts
  Code: apps/web/src/fire/drafts/reminders.ts
  Code: apps/web/src/fire/list/FiredMessagesList.tsx
  Code: apps/web/src/fire/list/attention.ts
  Code: apps/web/src/fire/list/outboxAdapter.ts
  Code: apps/web/src/fire/outbox/captures.ts
  Code: apps/web/src/fire/outbox/database.ts
  Code: apps/web/src/fire/outbox/origin.ts
  Code: apps/web/src/fire/outbox/store.ts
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
    Given the box "Fire and forget" is open over a browser
    And it holds "The photo picker should look like this." and a screenshot of the browser

  Rule: Closing it is a pause
    Why: they stop to switch windows and go on, so several screenshots end up in one message.
    History:
      2026-12-26 superseded "Esc puts it away" by "Esc keeps the draft": they want to stop and go on, and a recording is no longer thrown away. @src:intent-47

    @user @src:intent-47
    Scenario: Esc keeps the draft
      When the user presses Esc
      Then the box closes
      And the draft is kept with its words and its screenshot

    @open
    Scenario: Esc while talking
      Open: what happens to a recording on Esc? Default: it stops, and is transcribed into the draft, since the box listens from the start.
      Given the box is recording
      When the user presses Esc in the middle of a sentence
      Then the box closes
      And the next time the draft is open it holds that sentence

    @open
    Scenario: Esc after saying nothing
      Open: what does a silent recording leave behind? Default: nothing is added to the draft.
      Given the box is recording and nothing was said
      When the user presses Esc
      Then the draft holds only "The photo picker should look like this."

    @user @src:intent-47
    Scenario: Both Shift keys within five minutes go on with it
      Given the user pressed Esc 2 minutes ago
      And another window is in front
      When the user presses both Shift keys together
      Then the box holds "The photo picker should look like this."
      And the footer shows the first screenshot and a new one of that window

    @open
    Scenario: It comes back as it was left
      Open: what else is as before? Default: hidden pills stay hidden, the caret is at the end, and the box is listening again.
      Given the user hid the screenshot and pressed Esc
      When the user presses both Shift keys together within five minutes
      Then the first screenshot is still hidden
      And the caret is at the end of the words

    @open
    Scenario: The view is the one of now
      Open: does a resumed draft keep the view it started with? Default: no, it takes the view of now, without the pieces they had taken out.
      Given the user took "Last link" out and pressed Esc
      And they went to the thread "Import checker"
      When the user presses both Shift keys together within five minutes
      Then the chip shows "Import checker"
      And the row "Last link" stays out

    @user @src:intent-47
    Scenario: Later, the box starts fresh
      Given the user pressed Esc 6 minutes ago
      When the user presses both Shift keys together
      Then the box is fresh
      And the earlier draft is in the history

    @open
    Scenario Outline: Five minutes by the clock
      Open: how are the five minutes counted? Default: by the clock from when the box closed, also while the Mac sleeps.
      Given the user closed the box <ago> ago and the Mac <state> in between
      When the user presses both Shift keys together
      Then <box>

      Examples:
        | ago          | state        | box                              |
        | 4 min 59 sec | stayed awake | the draft is back                |
        | 5 min 1 sec  | stayed awake | the box is fresh                 |
        | 5 min 1 sec  | slept        | the box is fresh                 |

    @open
    Scenario: The app restarted in between
      Open: does a draft outlive the app? Default: yes, with its words, its pictures and what was hidden.
      Given the user pressed Esc, and T3 Code was quit and started again
      When the user presses both Shift keys together within five minutes
      Then the box holds "The photo picker should look like this." with its screenshot

  Rule: Anything worth keeping is kept
    Why: they may still want to send it, and a box they only glanced at should not pile up.

    @user @src:intent-47
    Scenario: A draft with content is in the history
      Given the user pressed Esc more than five minutes ago
      When the user presses the clock in the box
      Then "The photo picker should look like this." is there to open

    @open
    Scenario Outline: What counts as content
      Open: which drafts are worth keeping? Default: ones with words, a recording even if it failed to transcribe, a pasted picture, or more than one screenshot. A box with only its one screenshot is dropped, picture and all.
      Given a draft holds <content>
      When the user closes it and five minutes pass
      Then it is <kept>

      Examples:
        | content                            | kept                                   |
        | words                              | in the history                         |
        | a pasted picture and no words      | in the history                         |
        | two screenshots and no words       | in the history                         |
        | a recording that failed to transcribe | in the history                      |
        | only its one screenshot, no words  | gone, and its picture file is deleted  |

    @user @src:intent-47
    Scenario: A deleted draft is preserved
      When the user deletes the draft
      Then the draft is still in the history

    @open
    Scenario: A new one right away
      Open: after deleting a draft, or starting a new one, do the five minutes still apply? Default: no. "New" beside the clock, or deleting the current draft from the list, gives a fresh box at once.
      When the user presses "New" beside the clock or deletes the current draft from the list
      Then the box is fresh
      And both Shift keys don't bring the old words back

    @open
    Scenario: Bringing a deleted one back
      Open: how long can a deleted draft come back? Default: a week. Its row says it was deleted, and the end-of-day mail never asks about it.
      Given the user deleted the draft 6 days ago
      When the user brings it back from its row in the history
      Then the box holds its words, its screenshot and any recording

    @open
    Scenario: Opening one from the history
      Open: what happens to the draft in the box when another is opened? Default: the opened one becomes the current one, and the other goes into the history.
      Given the box holds a newer draft "Add the holiday hours"
      When the user opens "The photo picker should look like this." from the history
      Then the box holds "The photo picker should look like this."
      And "Add the holiday hours" is in the history

    @open
    Scenario: Firing one from the history
      Open: can a draft be sent or deleted from the list? Default: yes, both, from its row.
      Given the list behind the clock shows the draft
      When the user fires it from its row
      Then it is fired with its words and screenshot

    @open
    Scenario: A draft of only pictures
      Open: how is a draft with no words listed? Default: by how many pictures and from which apps, with "Open" and no "Fire" until it has words.
      Given a draft holds screenshots of a browser and an editor, and no words
      When the user presses the clock in the box
      Then its row shows "2 pictures · Browser, Editor" with "Open"
