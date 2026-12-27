Feature: The mail about drafts that weren't sent
  At the end of the day someone has drafts they put down and forgot. One mail asks what to do with them.

  Sources: REQUEST.md, its lines as intent-<line>; DESIGN.md v7
  Approved: 2026-12-26, "Go — start building"
  Code: apps/web/src/components/mailbox/MailConversation.tsx
  Code: apps/web/src/components/mailbox/MailQuestions.tsx
  Code: apps/mobile/src/features/mailbox/MailQuestions.tsx
  Code: apps/web/src/fire/FireHost.tsx
  Code: apps/web/src/fire/drafts/FireReminderMailStatus.tsx
  Code: apps/web/src/fire/drafts/device.ts
  Code: apps/web/src/fire/drafts/drafts.browser.test.tsx
  Code: apps/web/src/fire/drafts/drafts.logic.test.ts
  Code: apps/web/src/fire/drafts/index.ts
  Code: apps/web/src/fire/drafts/model.ts
  Code: apps/web/src/fire/drafts/outcomes.ts
  Code: apps/web/src/fire/drafts/reminders.ts
  Code: apps/web/src/fire/drafts/schedule.ts
  Code: apps/web/src/fire/outbox/client.ts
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
    Given the Mac "laptop" holds 3 unsent drafts
    And one of them is "Try a darker crust on the logo"

  Rule: Once a day, they are asked
    Why: a draft they forgot about helps nobody, and asking more than once a day would nag.

    @user @src:intent-47
    Scenario: A mail at the end of the day
      When the end of the day comes
      Then a mail asks whether they still want to send the drafts

    @open
    Scenario: What the mail shows
      Open: what is in it? Default: one mail for all drafts, with each one's first words and "Fire", "Keep" and "Delete".
      When the user opens the mail "3 drafts you didn't send"
      Then each draft shows its first words with "Fire", "Keep" and "Delete"

    @open
    Scenario: When it comes
      Open: when is the end of the day, and can the mail be turned off? Default: 18:00 in the Mac's local time, with a switch and the time on the page "Fire and forget" in Settings.
      When it is 18:00
      Then the mail is in the mailbox

    @open
    Scenario: A draft with no words in the mail
      Open: what does the mail offer for a draft of only pictures? Default: its picture count and app names, with "Open" in place of "Fire" until it has words.
      Given a draft holds screenshots of a browser and an editor, and no words
      When the user opens the mail about drafts
      Then that draft shows "2 pictures · Browser, Editor" with "Open"

    @open
    Scenario: A draft changed after today's mail
      Open: does a later edit send another mail that day? Default: never. It goes into tomorrow's.
      Given today's mail has gone out
      When the user edits a draft
      Then the mailbox still holds one mail about drafts today
      And the edited draft is in tomorrow's

    @open
    Scenario: The Mac is asleep by then
      Open: does the mail wait for the Mac to wake? Default: no, it was handed to the server ahead of time, so it arrives at its time.
      Given the Mac "laptop" went to sleep at 17:00
      When it is 18:00
      Then the mail is in the mailbox on the phone

    @open
    Scenario: There is only ever one
      Open: what happens to yesterday's unanswered mail? Default: it is taken back when today's comes.
      Given yesterday's mail was not answered
      When today's mail arrives
      Then the mailbox holds only today's

    @open
    Scenario: Nothing is left to ask about
      Open: what if every draft is sent or deleted before the mail is due? Default: the mail is taken back.
      Given the user sent or deleted all 3 drafts at 17:00
      When it is 18:00
      Then the mailbox has no mail about drafts

    @open
    Scenario: What leaves the Mac for it
      Open: what of a draft does the mail need? Default: its words, how many pictures it has and the app names. The pictures and app text stay on the Mac.
      Given a draft holds two screenshots
      When the mail arrives
      Then it shows the draft's words and no picture

    @open
    Scenario: Without a mailbox
      Open: what if there is no mailbox, or the server is older? Default: no mail, and the history holds the drafts as always.
      Given the server has no mailbox
      When the end of the day comes
      Then the 3 drafts are in the list behind the clock

  Rule: The answer is carried out where the draft is
    Why: the pictures and the signing key are on that Mac, and an old answer must not send words they have since changed.

    @open
    Scenario: Fire
      Open: who sends it? Default: the Mac that holds the draft, signed there, the same way as from the box.
      When the user presses "Fire" for "Try a darker crust on the logo" while "laptop" is awake
      Then it is fired from "laptop" and marked as signed
      And its row in the mail shows "Fired"

    @open
    Scenario: Fire from the phone while the Mac sleeps
      Open: what happens then? Default: the mail says which Mac will send it, and it goes once when that Mac wakes.
      Given the Mac "laptop" is asleep
      When the user presses "Fire" on their phone
      Then the mail shows "Fires from laptop"
      And the draft is fired once "laptop" wakes

    @open
    Scenario: Keep
      Open: when is a kept draft asked about again? Default: only after it has changed.
      When the user presses "Keep" for "Try a darker crust on the logo"
      Then its row in the mail shows "Kept"
      And tomorrow's mail leaves it out
      And it is asked about again once they have edited it

    @open
    Scenario: Delete
      Open: is a draft deleted from the mail gone for good? Default: no, it can be brought back for a week, like any deleted draft.
      When the user presses "Delete" for "Try a darker crust on the logo"
      Then its row in the mail shows "Deleted"
      And the draft shows as deleted in the history

    @open
    Scenario: The draft changed since the mail
      Open: what does an answer do to a draft that was edited or sent after the mail? Default: the draft is left as it is, and the Mac notes why on the mail.
      Given the user edited "Try a darker crust on the logo" after the mail came
      When the user presses "Fire" for it in the mail
      Then the edited draft stays unsent
      And the mail says why
