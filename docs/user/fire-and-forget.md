# Fire and forget

Fire and forget lets you capture a thought from anywhere without stopping to find or start a thread.
A background agent reads your message and what you were looking at, then forwards your exact words
to the right thread on any linked machine—or starts a new one.

## Open Fire and forget

Press **both Shift keys together** to open the Fire and forget box:

- **macOS and Windows**: works from any app when **From any app** is on. Other apps still receive
  the keys, and T3 Code stays behind the window you're using.
- **Linux (Wayland)**: modifier pairs aren't supported globally by Wayland compositors. Both Shift
  keys work inside T3 Code, and **Settings → Fire and forget** guides you through binding a global
  shortcut for your desktop (GNOME, KDE, Hyprland, Niri, or xdg-desktop-portal).
- **Browser**: works while the T3 Code tab has focus (without taking an automatic screenshot).
- **Everywhere**: open the command palette (`Cmd+K` / `Ctrl+K`) and pick **Fire and forget**, or
  bind a custom key chord in **Settings → Keybindings**.

While Fire and forget uses both Shift keys, **Double Shift opens the command palette** in
**Settings → Keybindings** stays off. Assigning Fire and forget a different shortcut lets you turn
it back on.

If [voice input](./voice-input.md) is configured, the box opens already listening. Start typing to
stop recording and insert what you said before your typed text, or press **Enter** while talking to
close the box and send once transcription finishes.

## View context and screenshots

Each fired message carries two kinds of context so the routing agent can place it without asking:

- **View chip**: captures what T3 Code showed when you pressed the key—the focused thread and scroll
  position (or open mail and its source thread), side panel, terminal, other visible threads, the
  last link you clicked, and whether T3 Code was in front. Open the chip to leave out individual
  rows—or all of it—for that message only.
- **Screenshots**: on desktop, Fire and forget captures the active window (and its readable app text
  when **Include app text** is on) and shows it as a pill in the footer. Press both Shift keys again
  while the box is open—or after switching windows—to add another screenshot.
  - **Hide / Show**: **Hide** blurs the pill and keeps that screenshot (along with its app name,
    window title, and app text) out of the message. Hovering or clicking a hidden pill still shows a
    sharp preview with a **Hidden** badge and **Show** button so you can review it before re-including
    it.
  - **Remove (`×`)**: deletes the capture from the message immediately.
  - **Pasted pictures**: paste any image into the box to attach it as a compact pill. Unlike
    automatic screenshots, pasted pictures always go to every thread the message reaches.

Fire and forget works even without Screen Recording permission: the box opens normally and shows
**No screenshot · Allow** in the footer without prompting on its own. Turning **Screenshot** off in
Settings removes screenshots and that line completely.

The routing agent sees every included screenshot to locate the right thread, then chooses which ones
belong in each delivery (all, some, or none). Left-out screenshots stay only in the fired thread.

## Drafts and the end-of-day reminder

Pressing **Escape** (or closing the box) pauses your draft instead of discarding it, and transcribes
any active recording into the draft:

- **Within 5 minutes** (by wall clock, including across sleep or app restarts): pressing both Shift
  keys resumes the same draft with your text, hidden pills, and view omissions intact, and appends a
  screenshot of the current window.
- **After 5 minutes**: the box starts fresh and shelves the previous draft in history.
- **New**: click the new-draft icon beside the clock to start a fresh box right away and keep the
  current draft in history.
- **History**: click the clock in the box—or run **Fired messages** in the command palette—to view
  drafts on top, followed by waiting, stuck, and recent fired messages. You can open, fire, or
  delete drafts from there. Deleted drafts stay restorable for 7 days.
- Empty boxes that only hold their initial automatic screenshot are dropped automatically when
  closed.

When [Mail](./mail.md) is available, T3 Code sends one daily reminder mail (at **18:00** local time
by default) listing unsent drafts from that computer with **Fire** (or **Open** for picture-only
drafts), **Keep**, and **Delete** choices. Only draft words, picture counts, and app names are sent
to the mailbox—pictures and app text stay on your device. If you answer **Fire** from your phone
while your computer is asleep, the mail shows which computer will send it, and that computer signs
and sends it once it wakes. If you edited or sent a draft after the mail arrived, T3 Code leaves it
untouched and notes why.

## Where results go

Fired messages run in dedicated background **fired threads** that auto-settle once delivered. They
stay out of your regular active thread list, never steal focus, and make no notification sound:

- **In-app notice**: when a delivery finishes, a notice shows where it went (**Added to …**,
  **Started …**, or **Not delivered to …**) with **Open**. If the agent asks to surface the thread
  and you aren't actively typing, it opens beside your current work (or in main view when your
  message explicitly asks to open it, with **Back** on the notice).
- **Move to**: if the agent wasn't sure which thread fit, the notice and **Fired messages** list
  offer **Move to** candidates. Moving sends the message to the chosen thread (keeping the agent's
  screenshot selection) and retires the wrong delivery—stopping and settling a newly started thread
  unless you already wrote in it, or taking back / notifying an existing thread.
- **Fire and forget shelf**: collapsed under **Settled** at the bottom of the sidebar on desktop,
  web, and mobile. Open any row to inspect the full fired thread, screenshots, and routing steps, or
  reply in it directly.
- **Waiting and stuck**: while anything is waiting for an offline machine or needs attention (such
  as a failed transcription or locked signing key), a compact row appears at the top of the sidebar
  and Mail list and opens **Fired messages**.

## In the receiving thread

In the thread that receives it, a fired message appears as your own user bubble with its pictures
above it:

- **View chip**: sits beneath the bubble. Click it on desktop/web to expand inline, or tap it on
  mobile to open a sheet with the captured view details.
- **Fire and forget**: opens details showing when and on which machine it was fired, the forwarding
  thread, its signing status, any note from the routing agent, and—whenever screenshots were left
  out—a **Screenshots: X of Y left out** link that opens the fired thread.

## Settings

Open **Settings → Fire and forget** to configure:

- **Shortcut** and **From any app** (plus Linux Wayland shortcut setup)
- **Screenshot** (and Screen Recording permission) and **Include app text**
- **Daily reminder mail** switch and local time
- **Machine** (an always-on [linked environment](./remote-access.md) is recommended) and **Model**
  (choose a vision-capable model so the agent can read screenshots)

## Signed messages across linked machines

With [signed messages](./signed-messages.md) enabled, your device signs each fired message once as
it leaves the outbox. The signature covers your words, attached file hashes, and context—even when
the routing agent leaves out some or all screenshots on delivery, because T3 Code verifies every
delivered picture plus the left-out list against your signed hashes.

If your signing key is locked or unavailable, the message stays stuck in **Fired messages** with
**Try again** and **Send unsigned**—it is never sent unsigned automatically. Over a link to another
machine, a fired message appears as your user bubble only when the receiving machine trusts your
signing key; unsigned deliveries or messages signed by an unknown key stay as ordinary quote cards
until that key is trusted in **Settings → Identity**.
