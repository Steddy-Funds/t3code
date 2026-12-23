# Pin tags

A pin tag says what kind of pin a thread is: an incident you need to watch, the
work you are focused on, something to follow up later, or a plain pin. On web
and desktop, the sidebar shows a chip for each tag that has pinned threads, and
the chips choose which pinned threads you see. Each tag can also decide how
loudly its threads get your attention.

T3 Code starts with four tags, in this order: **Incident**, **Focus**,
**Follow-up**, and **Pin**. **Pin** is the tag of every pin that has no other
tag, so pins you made before tags existed keep working as they did.

## Pin a thread with a tag

- From a thread's menu, choose **Pin as**, then a tag. On a pinned thread, the
  same menu changes its tag and keeps its place in the list.
- In the command palette, search for **Pin as** and the tag's name.
- Drag a thread into the pinned section. With one chip shown, it takes that
  chip's tag; otherwise it takes the tag of the thread it lands next to, or
  plain **Pin** when there is none.
- Select several threads, open their menu, and choose **Pin as** to give them
  all the same tag.

**Pin thread** without a tag makes a plain pin. Unpinning or settling a thread
removes its tag along with its pin; **Undo** brings both back.

## Show threads with chips

The chips sit at the top of the sidebar. Each shows the tag's icon and a count.

- Click a chip to show only that tag's pinned threads, like switching tabs.
- Cmd-click, Ctrl-click, or Shift-click to add a chip to what is shown, or take
  it out.
- Click the only chip that is shown to collapse the pinned section. Click any
  chip to bring it back.

Chips filter the pinned section only. Active, Working, Snoozed, Settled, and the
other sections below it stay the same whichever chips you pick. The thread you
have open stays listed even when its tag is not shown.

The count follows the tag's setting: threads waiting on you, threads working,
or all of the tag's pinned threads.

## Let agents tag threads

Agents in T3 Code can pin a thread with one of your tags, and read the list of
tags with their descriptions. They pick a tag by its description, so describe
each tag the way you would explain it to a colleague. An agent can use only tags
that exist on that machine; it cannot create or change tags.

## Alerts and repeat alerts

Each tag has an **Alert** level for its threads:

- **Quiet**: no sound or notification.
- **Normal**: the thread alerts as any thread does.
- **Urgent**: like Normal, but the toast and the desktop notification stay
  until you open the thread or answer it.

Pick a **Sound** for the tag, and use the play button to hear it. **Repeat
alert** plays the sound again every 2, 5, or 10 minutes while one of the tag's
threads waits on you. It stops once you open the thread on any device, answer
it, snooze it, or unpin it. When several threads wait, you hear one sound per
interval, not one per thread.

A tag with **Auto-add to filter** adds its chip to what is shown when one of its
threads is new or needs you, without removing the chips you picked.

Your device's notification setting still comes first: when notifications or
sounds are off on a device, tags play nothing there.

## Edit your tags

Open **Settings** → **Pin tags**.

- Drag a tag to change the order. The order is the chips' order and their
  priority.
- Open a tag to change its label, icon, color, description, count, animation,
  alert, sound, and repeat alert.
- Add up to 12 tags. Every tag except **Pin** can be deleted. If threads still
  carry a tag you delete, they become plain pins; T3 Code asks before it does
  that.

With **All environments** selected, your edits apply to every connected
machine. Each machine keeps its own list, and the page tells you when one
differs, with a button to use the same tags everywhere. You need permission to
change settings on a machine to edit its tags.

The tag a thread carries stays the same when you rename the tag; its short name
(the slug) is fixed once the tag is created.

## On your phone

The mobile app calls tags **pin classes**. Edit them in **Settings** → **Pin
classes**: it is the same list, so a change on the phone shows on your other
devices too. You can also duplicate a class there.

Sounds are off on the phone until you turn on **Pin sounds on this device**, in
**Settings** → **Pin classes** or **Notifications**. The app then plays each
class's sound and repeat alerts while it is open. Silent mode keeps them quiet,
and so does audio you are playing or recording in the app. While the app is
closed, [push notifications](./mobile-notifications.md) tell you instead.
