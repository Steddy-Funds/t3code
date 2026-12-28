# Mail

Agents on all your machines can write you a mail when they need you to act, have an answer you asked
for or have news you need now. Every mail lands in one mailbox, so you answer from one place instead
of looking through threads.

Open **Mail** at the top of the sidebar on web and desktop, or choose **Open mail** in the command
palette. The number beside **Mail** counts the mails that wait for you. **Threads** takes you back to
where you were. The compose button in **Mail** opens **Fire and forget** when a connected machine
supports it.

A long first message is summarized for you. **Original message**, under the panel button at the top
right, shows what the agent wrote.

## Get mail alerts

Open **Settings → Environments → Mail → Notification devices** to turn alerts on or off for
each device. Your choice stays in place when you sign in again. Remove a device you no longer
use to forget that choice — an app that is still in use registers itself again when it connects.

For a registered desktop app, its switch in **Notification devices** decides whether new mail
alerts appear: as an in-app toast when T3 Code is in front on another page, and as a system alert
when it isn't. **Settings → General → Notifications** still controls thread alerts, mail sounds,
and alerts in browser tabs. On a Mac, also turn on **Allow Notifications** for **T3 Code** in
**System Settings → Notifications**. If T3 Code can't show a system alert on a computer, the
device list flags it and mail alerts move on to another desktop, your phones, or browsers with
**Notify me** on. You can close the Mac window and still get alerts while T3 Code is running.
Click an alert to bring the window back and open that mail. Opening or answering it clears the
alert.

While you're using a computer with mail alerts on, browser tabs stay quiet. After two minutes
of inactivity, or as soon as you lock the screen or put the computer to sleep, it shows as
**Away**. If mail is still waiting when you reconnect, the app alerts you to the newest three.
The number beside **Mail** includes the rest.

On iPhone, T3 Code asks to send notifications the first time you connect to a mailbox and
registers with every mailbox you connect to. Turn **Mail notifications** on or off for this
phone in the app's **Settings → Notifications** or in
**Settings → Environments → Mail → Notification devices**; turning alerts off stays off for
this phone even after signing in again. Removing a phone is for one you no longer use — a phone
still in use comes back the next time it connects. Add an Apple push key in
**Settings → Environments → Mail → Notification devices** on the mailbox machine so alerts reach
your iPhone while you're away from your desktop. Opening a mail anywhere clears its alert and
updates the badge.

When no app device can show alerts or the list is empty, **Notify me** lets you sign up for
browser alerts that work even after you close T3 Code. You'll need HTTPS. On an iPhone or iPad,
add T3 Code to the Home Screen first. Browsers you've signed up can receive alerts when no
enabled desktop can show them and no phone can take them. You can turn browser alerts off
here even while app alerts are on.

## Answer a mail

Pick answers in the mail, write in the composer, or do both, then send. A button above the composer,
such as **Ship it**, is an answer the agent offers: it sends right away, together with anything you
picked or wrote. A mail that asks nothing has a **Done** button instead.

On web and desktop, pause while typing a reply to see what will happen when you send it. Click
**Stays open** or **Leaves when sent** beside Send to switch for this message. Editing your reply
clears that choice. Saving the draft and sending your reply never wait for the label.

Before you send, T3 Code asks GPT-6 Luna to read the mail and your draft. It uses a text generator
on the mailbox machine that offers Luna, or that machine's Codex login if it offers Luna. If neither
does, no label appears for text and your words go as a chat.

- **Stays open** moves the mail into the **Working** section below the queue while the agent has it,
  showing how long you've been waiting without counting beside **Mail**. Collapse or expand
  **Working** from its header. The agent's reply appears below yours and moves the mail back up to
  the queue. If your reply leaves nothing left for you to do there, the agent can close the mail to
  **Answered** without sending a message; if you're looking at it, it stays on screen with a small
  note until you leave. You can write in it again at any time.
- **Leaves when sent** moves on to the next mail. A decision or work you hand over to the agent
  usually goes this way. Picking an option or attaching files without writing anything counts as an
  answer. You can still switch it to **Stays open**.

You can send text before a label appears. The mail stays on screen. If T3 Code recognizes an answer
during Undo, the mail leaves the list when you move on. The same happens if the thread moved to
another machine and the agent needs to answer in a new mail. A reply to several mails at once
always moves on.

Your reply goes to the agent's thread after 10 seconds. Until then, **Undo** takes it back and puts
your words back in the composer. Ask a question and the agent answers in the mail. If you gave the
agent what it needed, it can go ahead without sending a receipt.

**Done** leaves the conversation under **Answered**. You can still read anything the agent adds
there. A new question, a choice to make or a reply you asked for later brings the mail back.

- **Drafts** are kept in the mailbox. You can start on one device and finish on another.
- **[Voice input](./voice-input.md)** in a question's own field writes what you say into that answer, and
  your words stay in the draft if you leave the mail while recording.
- **Files** can be pasted, dropped or attached, and go with the reply.
- **The agent wrote while you were typing**: nothing changes under your hands. T3 Code shows you the
  new message before it lets you send.
- **More about a mail**: the panel button at the top right shows which agent and machine sent it, its
  project and the threads it is about.

With the composer focused, press `Option` (macOS) or `Alt` and a number to pick an answer. Outside it,
the number alone is enough.

With [signing](./signed-messages.md) set up, the Mac app signs each reply automatically. The
signature includes your words, choices, comments, files and any marked copies of pictures. Each agent
gets a separate signed reply, including the policy agent when it asks you a question.

If signing fails, your draft stays in Mail. Choose **Try again** or, when the receiving machine allows
it, **Send unsigned**. A browser sends unsigned replies. A machine that requires **Signed only** holds
an unsigned reply and shows why it’s waiting. Turning **Signed only** off releases held unsigned
replies. If the machine doesn’t recognize your key, pin it in **Settings → Identity**. Mail retries
delivery automatically.

### Put a mail off

The clock at the top right puts a mail off until a time you choose. It leaves the list and comes back
then. You can also tell the agent when to ask again. For example, “Ask me on Monday” means Monday at
8 a.m. in your time zone. Any questions you left open come back with the reply.

**Delayed**, under the list, shows mails you put off and replies due on mails you answered or marked
**Done**. They don't count as waiting for you. **Bring back now** lets you read a reply early.

If the mail is still open, it stays in place until the reply arrives. If you put it off yourself, it
comes back at the time you picked, even if the agent's reply arrives sooner. Sending a reply ends
the delay. **Undo** restores it if the time you picked is still ahead.

### Answer several asks at once

Small asks that belong together arrive as one row. Answer each on its own row, or write in the composer
to reply to all of them. If every ask is a plain yes or no, **Yes to all** answers them together. Each
agent gets only its own answer and the words you wrote to all. A comment or file on a row goes to that
row's agent.

### Use an agent's panel

An agent can put a small control above the composer, such as a date picker. What you pick there goes
into your reply as text. You can change it, and nothing is sent until you send.

## Comment on a picture

Click a picture in a mail to open it, click the spot you mean, write your comment and choose
**Save comment**. A picture that also has a mobile version opens with both side by side. Go on to the
next picture with the arrow keys.

Your comments wait above the composer, and the grid shows how many each picture has. They go to the
agent together, in one reply, when you send it. The agent gets every comment with its spot, and a copy
of the picture with your pins drawn on.

## Comment on text and documents

Select words in a mail to comment on them. To comment on a whole section or a table row, use the comment
button beside it. Documents an agent attaches open in the mail, with their contents list, and take
comments the same way.

Some links in a mail open a card instead of a page: pictures, results, a before and after, or a
document. Point at one for a preview, click it for all of it. You can comment in there as well.

## Let an agent screen your mail

In **Settings → Environments → Mail**, **Screened by** names a thread that knows your rules. It checks
questions and galleries before they reach you, and mail from outside. It lets a mail in, puts small asks
together, or answers the agent with what you said before. A mail it hasn't decided on after 5 minutes
reaches you anyway. Mail about money always comes straight to you, with your spend guidelines.

A mail it answered for you is under **Answered**. The line on top shows which of your words it used and links
to where you said them. If the answer is wrong, write in that mail: your new words go to the agent that asked.

When none of your rules fits, the mail carries one question from the **Policy agent**. Your answer to
that question goes to your policy thread, not to the agent that wrote.

## Choose the mailbox machine

One of your machines holds the mailbox. Pick one that stays on, in **Settings → Environments → Mail**.
The choice shows once another connected machine can hold the mailbox too, and T3 Code saves it on every connected machine.
If a machine was offline then, the same place says that its mail goes somewhere else and lets you fix
it.

Machines send their mail over a [link](./remote-access.md#link-another-environment) to the mailbox machine. When one can't get
through, Mail says how many mails are stuck and why. They are sent once the link works again.
