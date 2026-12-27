Feature: Find a fired message again
  Hours later the user wonders what came of something they fired, or wants to get back to one that
  hasn't gone out yet.

  Sources: REQUEST.md, its lines as intent-<line>; the wireframes, groups find, section and keys; DESIGN.md v7
  Approved: 2026-12-26, "Go — start building"
  Code: apps/web/src/components/CommandPalette.tsx
  Code: apps/web/src/components/CommandPalette.logic.ts
  Code: apps/web/src/components/CommandPaletteThreadItems.tsx
  Code: apps/web/src/components/Sidebar.tsx
  Code: apps/web/src/components/Sidebar.logic.ts
  Code: apps/web/src/components/mailbox/SidebarMailPane.tsx
  Code: apps/web/src/components/BackgroundThreadAnnouncer.tsx
  Code: apps/web/src/components/ThreadNotificationCoordinator.tsx
  Code: apps/web/src/components/recentThreads/RecentThreadSwitcher.tsx
  Code: apps/web/src/fire/list/index.ts
  Code: apps/web/src/fire/list/FireAttentionRow.tsx
  Code: apps/web/src/fire/list/FireShelf.tsx
  Code: apps/web/src/fire/list/FiredMessagesList.tsx
  Code: apps/web/src/fire/list/LocalFireRow.tsx
  Code: apps/web/src/fire/list/attention.ts
  Code: apps/web/src/fire/list/outboxAdapter.ts
  Code: apps/web/src/fire/list/useFireShelf.ts
  Code: apps/web/src/fire/results/MoveFire.tsx
  Code: apps/web/src/fire/results/useFireTarget.ts
  Code: packages/client-runtime/src/fire/firePresentation.ts
  Code: packages/client-runtime/src/state/fire-shelf.ts
  Code: packages/client-runtime/src/state/olderSettledThreads.ts
  Code: packages/client-runtime/src/state/pinChips.ts
  Code: packages/client-runtime/src/state/threadList.ts
  Code: packages/client-runtime/src/state/threadSelection.ts
  Code: packages/client-runtime/src/state/threadStatus.ts
  Code: apps/mobile/src/features/fire-and-forget/FireDelivery.tsx
  Code: apps/mobile/src/features/fire-and-forget/FireShelfRow.tsx
  Code: apps/mobile/src/features/fire-and-forget/useFireShelf.ts
  Code: apps/mobile/src/features/threads/ThreadNavigationSidebar.tsx

  Background:
    Given "The photo picker should remember the last album." went to "Photo upload"
    And "Ask the import checker about files from 2019" waits for the machine "attic"
    And "Try a darker crust on the logo" is a draft they haven't sent

  Rule: Everything fired or unsent is in one list
    Why: they never chose a thread, so they can't know which one to look in.
    History:
      2026-12-26 extended "Everything fired is in one list" to "drafts that weren't sent": anything with content is preserved in the history. @src:intent-47

    @open
    Scenario: The list is in the box
      Open: where do they see drafts and what came of each message? Default: behind the clock in the box, drafts on top, then what waits, what is stuck and what was fired. How the agent got there is in the section "Fire and forget".
      Given the box "Fire and forget" is open
      When the user presses the clock
      Then "Try a darker crust on the logo" is on top, above the one that waits
      And each fired message shows with where it went and when

    @open
    Scenario: Cmd+K opens it too
      Open: is there a second way in? Default: the entry "Fired messages".
      When the user presses Command+K and picks "Fired messages"
      Then the list of fired messages is open

    @open
    Scenario: From the list to the thread
      Open: what does a row do? Default: it opens the thread at that message.
      Given the list of fired messages is open
      When the user presses "The photo picker should remember the last album."
      Then "Photo upload" is open at that message

    @open
    Scenario: Moving one from the list
      Open: can a message be moved once its notice is gone? Default: yes, when a new thread was started because the agent wasn't sure. An arrow on its row opens "Move to" with the one or two likeliest threads.
      Given "That button is too small on my phone." started the thread "Button size" because the agent wasn't sure
      And the list of fired messages is open
      When the user presses the arrow on "That button is too small on my phone."
      Then "Move to" shows "Photo upload" and "Import checker"

    @user @src:intent-11
    Scenario: The mailbox shows what came of it
      When the thread that got the message has something for the user
      Then it is in the mailbox

  Rule: One that waits can be seen and changed
    Why: a message that hasn't left is the only one they can still do something about.

    @open
    Scenario: The sidebar says something waits
      Open: how do they see it without the list? Default: one row on top of the sidebar, and on top of the mails while they are open. It is there only while something waits or is stuck.
      Given one more message is stuck
      When the user looks at the sidebar or at the mails
      Then the top row shows "1 waiting, 1 stuck"
      And pressing it opens the list of fired messages

    @open
    Scenario: One that couldn't be signed
      Open: what can be done from the list? Default: what the normal composer offers, on the message's own row.
      Given "Show these limits in the app too, before someone picks their photos." couldn't be signed
      When the user opens the list of fired messages
      Then its row shows "Couldn't sign: Could not unlock the signing key from Keychain." with "Send unsigned" and "Try again"

    @open
    Scenario: Changing it
      Open: can a waiting message be edited? Default: yes, until a send has left this Mac without an answer. The pencil puts it back in the box with its pictures, and Enter keeps its place.
      Given the list of fired messages is open
      When the user presses the pencil on "Ask the import checker about files from 2019"
      Then the box holds "Ask the import checker about files from 2019"

    @open
    Scenario: Taking it back
      Open: can a waiting message be deleted? Default: yes, at once, with "Undo", which puts it back in its place.
      Given the list of fired messages is open
      When the user presses the bin on "Ask the import checker about files from 2019"
      Then it leaves the list
      And the notice "Deleted" shows with "Undo"

  Rule: What the agent did stays readable, out of the way
    Why: they want to look into it when something went wrong, and never have it pop up as one more thread.
    History:
      2026-12-26 rejected "fired threads are hidden everywhere": they want to go back to them and see what happened. @src:intent-29 @src:intent-31

    @user @src:intent-29
    Scenario: It settles by itself
      When the agent has passed the message on
      Then its fired thread is settled
      And the threads of "recipe-box" in the sidebar don't show it

    @user @src:intent-31
    Scenario: A section of its own
      When the user looks at the sidebar
      Then "Fire and forget" is a section of its own

    @user @src:intent-31
    Scenario: It never opens by itself
      When the agent starts on a fired message
      Then the main view and the side workspace stay as they are

    @open
    Scenario: Where the section is
      Open: where in the sidebar, and open or closed? Default: the last one, under "Settled", closed, with its count, on the Mac and the phone.
      When the user looks at the sidebar
      Then "Fire and forget" is closed under "Settled" with its count beside it

    @open
    Scenario: A row in the section
      Open: what does a row say? Default: the first words, where the message went, and when.
      When the user opens the section "Fire and forget"
      Then a row shows "The photo picker should remember the last album.", "Photo upload" and "20m"

    @open
    Scenario: A draft is only in the clock's list
      Open: do drafts and waiting messages show in the section? Default: no, they have no fired thread yet. They are behind the clock, and what waits or is stuck also has the top row.
      When the user opens the section "Fire and forget"
      Then its rows are the messages that were fired

    @open
    Scenario: Looking into one
      Open: what does a row open? Default: the fired thread, with the screenshot and what the agent did. The rows behind the clock open the thread the message went to.
      Given the section "Fire and forget" is open
      When the user presses "The photo picker should remember the last album."
      Then the fired thread is open with every screenshot that was sent, what the agent read, and where it passed the message on

    @open
    Scenario: Writing in one
      Open: can they answer the agent there? Default: yes. It works like any thread, stays in its section, and settles again when it is done.
      Given a fired thread is open
      When the user sends "This belongs to the import checker."
      Then the agent goes on with it
      And the thread is still in the section "Fire and forget"

    @open
    Scenario: Found in Cmd+K
      Open: does search find them? Default: yes, with a paper plane to tell them from the other threads.
      When the user presses Command+K and types "photo"
      Then "The photo picker should remember the last album." shows with a paper plane
