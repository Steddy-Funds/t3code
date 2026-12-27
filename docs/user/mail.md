# Mail

Agents on all your machines can write you a mail when they need you to act, have an answer you asked
for or have news you need now. Every mail lands in one mailbox, so you answer from one place instead
of looking through threads.

Open **Mail** at the top of the sidebar on web and desktop, or choose **Open mail** in the command
palette. The number beside **Mail** counts the mails that wait for you. **Threads** takes you back to
where you were.

A long first message is summarized for you. **Original message**, under the panel button at the top
right, shows what the agent wrote.

## Get mail alerts

Open **Settings → Environments → Mail → Notification devices**. Each desktop app and each iPhone
app that supports mail alerts appears here when it connects. Turn alerts on or off for each device.
If you sign in again on the same device, alerts stay off until you turn them back on. Removing a
device forgets that choice.

While you're using a computer, its desktop app alerts you according to **Settings → General →
Notifications**. Click the alert to open the mail. If you leave it unopened, your enabled iPhones
get an alert once you're away from every enabled desktop. Locking the screen, putting the computer
to sleep or leaving it idle for two minutes counts as away. If the desktop disconnects, the mailbox
waits up to 90 seconds for it to come back.

An iPhone can receive mail alerts even when the app is closed. The alert shows the agent's name
and keeps the mail private. Opening the mail anywhere stops a pending alert. The badge counts
mails still waiting for you. iOS may take a little longer to clear an alert you've already seen.

If a phone says **Needs a key**, the mailbox owner can choose **Add Apple push key** and supply
the app's Apple push notification key (`.p8`), Key ID and Team ID. The mailbox keeps these
private. The owner can replace or remove the key here.

When all app devices are off or the list is empty, **Notify me** lets you get alerts in a browser
even after closing T3 Code. Turn it on in each browser you want to use. This needs HTTPS and, on
an iPhone or iPad, T3 Code added to the Home Screen.

## Answer a mail

Pick answers in the mail, write in the composer, or do both, then send. A button above the composer,
such as **Ship it**, is an answer the agent offers: it sends right away, together with anything you
picked or wrote. A mail that asks nothing has a **Done** button instead.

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

An answer that can't get through yet says why under your reply. If a machine takes
[only signed messages](./signed-messages.md), answers from Mail wait there until you turn **Signed
only** off for it.

### Put a mail off

The clock at the top right puts a mail off until a time you choose. It leaves the list and comes back
then. You can also tell the agent when to ask again. For example, “Ask me on Monday” means Monday at
8 a.m. in your time zone. Any questions you left open come back with the reply.

**Delayed**, under the list, shows mails you put off and replies due on mails you answered or marked
**Done**. They don't count as waiting for you. **Bring back now** lets you read a reply early.

If the mail is still open, it stays in place until the reply arrives. If you put it off yourself, it
comes back at the time you picked, even if the agent's reply arrives sooner.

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
