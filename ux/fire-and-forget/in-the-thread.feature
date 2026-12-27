Feature: A fired message in the thread that got it
  Someone reads a thread a fired message went to, on the Mac or the phone, and sees whose words
  they are and how they got there.

  Sources: REQUEST.md, its lines as intent-<line>; the wireframes, group received; DESIGN.md v7
  Approved: 2026-12-26, "Go — start building"
  Code: packages/client-runtime/src/userMessage.ts
  Code: apps/web/src/components/chat/MessagesTimeline.logic.ts
  Code: apps/web/src/components/chat/QueuedRunsControl.tsx
  Code: apps/web/src/components/chat/QuoteCard.tsx
  Code: apps/web/src/components/chat/TimelineUserMessageRow.logic.ts
  Code: apps/web/src/components/chat/TimelineUserMessageRow.tsx
  Code: apps/web/src/components/chat/UserMessageContextChips.tsx
  Code: apps/web/src/fire/results/FiredMessageDetails.tsx
  Code: apps/web/src/fire/results/FireViewChip.tsx
  Code: apps/web/src/fire/results/useFireTarget.ts
  Code: apps/mobile/src/features/fire-and-forget/FiredViewChip.tsx
  Code: apps/mobile/src/features/fire-and-forget/firedMessage.ts
  Code: apps/mobile/src/features/threads/LinkedThreadSheet.tsx
  Code: apps/mobile/src/features/threads/MessageStandingMark.tsx
  Code: apps/mobile/src/features/threads/QuoteCard.tsx
  Code: apps/mobile/src/features/threads/ThreadFeed.tsx
  Code: apps/mobile/src/features/threads/ThreadQueueControl.tsx
  Code: apps/mobile/src/features/threads/useOpenThreadLink.ts
  Code: apps/mobile-nitro/src/features/thread/FiredMessage.tsx
  Code: apps/mobile-nitro/src/features/thread/LinkedThreadScreen.tsx
  Code: apps/mobile-nitro/src/features/thread/QueueSheet.tsx
  Code: apps/mobile-nitro/src/features/thread/Timeline.tsx

  Background:
    Given "The photo picker should remember the last album." was fired from "Release captain"
    And the agent forwarded it to "Photo upload"

  Rule: It is the user's own message
    Why: an agent acts on what the user said, and a retelling would put an agent's words in their place.
    History:
      2026-12-26 superseded "The screenshot was left out" by "Screenshots were left out": a message can carry several, and each delivery leaves out any of them. @src:intent-47
      2026-12-26 superseded "Before signing exists" by "Fired without a key": signed messages are in T3 Code now. @src:intent-57

    @user @src:intent-7
    Scenario: Their words, as they said them
      When the user opens "Photo upload"
      Then "The photo picker should remember the last album." is there, word for word
      And it is marked as signed by the user

    @user @src:intent-43
    Scenario: It looks like any message of theirs
      When the user opens "Photo upload"
      Then the message is in the user's own bubble

    @open
    Scenario Outline: Fired without a key
      Open: what shows on a message that isn't signed? Default: the same as on any other message of theirs: a faded person mark once the machine knows a key, and none before.
      Given the message was fired unsigned to a machine that knows <keys>
      And "Photo upload" is on that same machine
      When the user opens "Photo upload"
      Then the message shows <mark> under it

      Examples:
        | keys    | mark                |
        | a key   | a faded person mark |
        | no keys | no person mark      |

    @open
    Scenario: Unsigned, from another machine
      Open: is an unsigned message still their own bubble on a linked machine? Default: no, it shows as an ordinary quote card there.
      Given the message was fired unsigned
      And "Photo upload" is on a linked machine
      When the user opens "Photo upload"
      Then the message is in a quote card

  Rule: It shows how it got there
    Why: a message they don't remember sending here needs an answer to "where did this come from".

    @user @src:intent-43
    Scenario: Marked as fired
      When the user opens "Photo upload"
      Then a paper plane and "Fire and forget" are under the message

    @open
    Scenario: Who passed it on
      Open: what is behind the mark? Default: when and on which machine it was fired, who passed it on, the agent's note if it left one, and who signed it.
      When the user opens "Fire and forget" under the message
      Then it shows "Fired", "Passed on by" and "Signed"

    @open
    Scenario: The screenshot came along
      Open: where do the pictures stand? Default: above the message, as pictures do in any message of theirs.
      Given the agent passed two screenshots on
      When the user opens "Photo upload"
      Then both screenshots are above the message

    @open
    Scenario Outline: Screenshots were left out
      Open: does the thread say there were more? Default: only when one was left out, as a line behind "Fire and forget" that opens the fired thread.
      Given the message was sent with 3 screenshots and the agent left out <left>
      When the user opens "Fire and forget" under the message
      Then it shows "<line>"
      And pressing that line opens the fired thread with all 3

      Examples:
        | left      | line                        |
        | one       | Screenshots: 1 of 3 left out |
        | all three | Screenshots: 3 of 3 left out |

    @open
    Scenario: A hidden one isn't counted
      Open: does the count include pictures the user hid or closed? Default: no, they never left this Mac.
      Given the user fired a message with 3 screenshots, one of them hidden
      And the agent left one of the other two out
      When the user opens "Fire and forget" under the message
      Then it shows "Screenshots: 1 of 2 left out"

    @open
    Scenario Outline: The context is folded
      Open: how is the context looked into? Default: a chip that folds out under the message on the Mac, and opens a sheet on the phone.
      Given the user reads "Photo upload" on the <device>
      When they open the chip "Release captain" under the message
      Then what went along shows <where>

      Examples:
        | device | where             |
        | Mac    | under the message |
        | phone  | in a sheet        |
