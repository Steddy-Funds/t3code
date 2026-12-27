Feature: What comes back
  The agent passed a fired message on. The user hears where it went while they keep working on
  something else.

  Sources: REQUEST.md, its lines as intent-<line>; the wireframes, groups results and focus; DESIGN.md v7
  Approved: 2026-12-26, "Go — start building"
  Code: apps/web/src/components/CommandPalette.tsx
  Code: apps/web/src/fire/results/FireResults.tsx
  Code: apps/web/src/fire/results/MoveFire.tsx
  Code: apps/web/src/fire/results/activity.ts
  Code: apps/web/src/fire/results/deliveries.ts
  Code: apps/web/src/fire/results/useFireTarget.ts
  Code: apps/web/src/fire/list/outboxAdapter.ts
  Code: apps/web/src/fire/list/FireAttentionRow.tsx
  Code: apps/web/src/fire/list/attention.ts
  Code: apps/web/src/components/Sidebar.tsx
  Code: apps/web/src/components/mailbox/SidebarMailPane.tsx
  Code: apps/web/src/components/ChatView.tsx
  Code: apps/web/src/components/RightPanelTabs.tsx
  Code: apps/web/src/components/chat/SideThreadPane.tsx
  Code: apps/web/src/components/chat/useRightPanelActions.ts
  Code: apps/web/src/hooks/useOpenSurfaceInMainView.ts
  Code: apps/web/src/hooks/useProactivePanels.ts
  Code: apps/web/src/hooks/useRightPanelSurfaceClose.ts
  Code: apps/web/src/lib/terminalFocus.ts
  Code: apps/web/src/rightPanelStore.ts
  Code: packages/client-runtime/src/fire/firePresentation.ts

  Background:
    Given the user is typing in the composer of "Release captain"
    And they fired "The photo picker should remember the last album."

  Rule: The agent decides where it goes
    Why: choosing a thread is the work the user wanted to be rid of.

    @user @src:intent-7
    Scenario: It goes to a thread that exists
      When the agent forwards it to "Photo upload"
      Then the message is in "Photo upload"

    @user @src:intent-7
    Scenario: It starts a new thread
      When the agent starts the thread "Holiday hours" with a fired message
      Then "Holiday hours" is in the sidebar
      And its first message is the fired one

    @user @src:intent-25
    Scenario Outline: It decides about the screenshot
      Given the user fired "<message>" with a screenshot of a browser
      When the agent forwards it to "Photo upload"
      Then the screenshot is <screenshot>

      Examples:
        | message                                                         | screenshot                          |
        | Show these limits in the app too, before someone picks their photos. | above the message in "Photo upload" |
        | The photo picker should remember the last album.                | only in the fired thread            |

    @open
    Scenario Outline: It picks among several screenshots
      Open: with several screenshots, does the agent take them as one? Default: no. For each delivery it names the ones that go along, all, some or none.
      Given the user fired a message with 3 screenshots
      When the agent forwards it to "Photo upload" with <picked>
      Then "Photo upload" shows <shown> above the message
      And the fired thread still shows all 3

      Examples:
        | picked     | shown           |
        | all three  | all 3           |
        | the second | only the second |
        | none       | no screenshot   |

    @open
    Scenario: Two subjects in one message
      Open: does each thread get the same screenshots? Default: no. Each gets the whole message with the part meant for it marked, and only the screenshots that show its subject.
      Given the user fired one message about the photo picker and the import checker, with a screenshot of each
      When the agent forwards it to "Photo upload" and "Import checker"
      Then each thread shows only the screenshot of its own subject

    @open
    Scenario Outline: The user hears where it went
      Open: how do they hear it? Default: one notice at the top right that names the thread, with "Open".
      When the agent has <done>
      Then the notice "<notice>" shows with "Open"

      Examples:
        | done                              | notice                |
        | forwarded it to "Photo upload"    | Added to Photo upload |
        | started the thread "Holiday hours" | Started Holiday hours |

    @user @src:intent-43
    Scenario: The agent isn't sure
      Given the user fired "That button is too small on my phone."
      When the agent can't tell which thread it belongs to
      Then it starts the thread "Button size" with the message
      And the notice "Started Button size" shows with "Open"
      And beside "Move to" it shows "Photo upload" and "Import checker"

    @open
    Scenario: Moved to another thread
      Open: what does one click on such a thread do? Default: the message goes there, and the thread that was started for it is stopped and settled.
      Given the notice "Started Button size" shows "Move to" with "Photo upload"
      When the user presses "Photo upload"
      Then the message is in "Photo upload"
      And "Button size" is stopped and settled, with a line saying where the message went

    @open
    Scenario: Moving keeps the screenshots it had
      Open: which screenshots go to the thread it is moved to? Default: the ones the agent had picked.
      Given "Button size" got 1 of 3 screenshots
      When the user moves the message to "Photo upload"
      Then "Photo upload" shows that same screenshot

    @open
    Scenario: Moving one they already wrote in
      Open: is a thread stopped after the user has written in it? Default: no, it keeps running.
      Given the user wrote in "Button size" after it was started
      When the user presses "Photo upload" beside "Move to"
      Then the message is in "Photo upload"
      And "Button size" keeps running

    @open
    Scenario: A delivery fails
      Open: what shows when the thread it was meant for can't take it? Default: the notice names that thread, and "Open" goes to the fired thread, where the reason is.
      When the agent's delivery to "Photo upload" fails
      Then the notice "Not delivered to Photo upload" shows with "Open"
      And "Open" opens the fired thread

    @open
    Scenario: One gets stuck
      Open: what shows when the agent couldn't pass a message on? Default: "1 stuck" on top of the sidebar, and on top of the mails, for as long as it is stuck.
      When the agent stops before the message went anywhere
      Then the sidebar shows "1 stuck"
      And the mails show "1 stuck" on top

  Rule: Nothing takes the caret
    Why: they fired it so they could go on with what they were doing.

    @user @src:intent-7
    Scenario: A result arrives while they type
      When the notice "Added to Photo upload" shows
      Then the caret stays in the composer of "Release captain"

    @user @src:intent-43
    Scenario: The thread comes into focus in the background
      When the agent forwards the message to "Photo upload"
      Then "Photo upload" is first under "recipe-box" with a dot
      And the main view shows "Release captain"

    @user @src:intent-43
    Scenario: The agent thinks the user should see it
      Given the agent forwarded the message to "Photo upload" as one the user should see
      When the user is no longer typing
      Then "Photo upload" is open in the side workspace
      And the main view shows "Release captain"

    @open
    Scenario: The message asks for the thread to be opened
      Open: may the main view ever change by itself? Default: only when the message asks for it and the user isn't typing.
      Given the user fired "Open the photo thread. The picker should remember the last album."
      And the user isn't typing
      When the agent forwards it to "Photo upload"
      Then the main view shows "Photo upload"
      And the notice "Opened Photo upload" shows with "Back"

    @open
    Scenario: A result arrives while another app is in front
      Open: is there a macOS notification? Default: the notice waits in T3 Code, and starts its countdown once T3 Code is in front.
      Given a browser is in front of T3 Code
      When the agent forwards the message to "Photo upload"
      Then the notice "Added to Photo upload" shows when T3 Code is in front again
