# Thread records

T3 Code can keep a record of each thread you write in: the goal, everything you asked for with its
status, what you decided, your comments, ideas and concerns, and the questions still waiting for you.
That includes comments you leave on images, code and pages, and on passages you quote. Agents read it
to check themselves, so an ask from early in a long thread is not forgotten.

## Turn records on

Turn on **Keep a record of each thread** in **Settings → Threads → Thread records**. Records are off
until you do, and each environment has its own setting.

## See a record

A thread's artifacts are its record and the notes agents keep beside it. Open them from
**Artifacts** in the thread details, or run **Show thread artifacts** from the command palette. They
open beside the thread, on every device that reaches the machine the thread is on. The row appears
once the thread has a record or a note.

The clock button shows the earlier versions of the record or a note. Pick one to read it as it was.
**All changes** lists every change of the thread's artifacts, and is the way to a deleted note.

You can also ask the agent in the thread, for example "what is left from this thread?".

Each ask is **not started**, **in progress**, **put off**, **built** or **dropped**, with your own
words and the date. An ask counts as built only with proof such as a pull request, and only your
words can drop one, not a reviewer's comment or a passage you attached. If a record is wrong, say so in the thread and the next update corrects it.

## When it is written

A record starts with your second message, or your first when it is long. It is updated about a
minute after you write and a few minutes after the agent finishes. An older thread gets its record,
built from its history, the next time you write in it. Threads that agents start for themselves get
none unless you write in them.

T3 Code writes records with Claude Opus. When Claude is unavailable or at its limit it uses Gemini
through Antigravity or Cursor, then Codex. This counts toward those plans.

## Who can read it

An agent reads the record of its own thread and of the threads that started it. A full-access agent
can also search and read the records of your other threads. An agent can save notes, such as a checklist,
beside its own thread's record.

In a [sandbox](./sandboxes.md), an agent reads and adds to its own thread's record. With full access
it also reads the records of the threads that started it. It can't read any other thread's.

## Keep designs

Ask an agent to save its design files to the record, for example "save the feature files to the record".
Text files up to 600 KB, such as Gherkin, TSP and Markdown, keep their type and their name, in
lowercase, in a folder per feature. Each later save adds a version, and an unchanged file adds none.
Ask a full-access agent to find a design in any of your threads by words that are in it.

A saved file is the same as yours unless something in it looks like a secret or an email address.
That is replaced, and the agent is told.

## Files from a sandbox

A thread in a sandbox has a [folder that outlasts it](./sandboxes.md#keep-files-that-dont-belong-in-the-project).
T3 Code copies the text files in it to the thread's record after each save, up to 600 KB each, 300
files and 10 MB in all. They show up as notes that begin with `keep/`, with every earlier version, and
go to Cloudflare with the record. Secrets and email addresses in them are replaced there, not in the
sandbox.

Pictures, PDFs and other files that aren't text stay on the machine that runs T3 Code, because it
can't check those for secrets. So do files with unusual characters in their names. Once a record takes
up 800 MB with all its versions, no more files are copied, and the record says so.

## Look back at earlier versions

Nothing written in a record is overwritten for good. Every update, and every note an agent adds,
changes or deletes, is a version of its own. Ask an agent what a record said last week, or what was
in a note that is gone. T3 Code's tools let an agent add versions, never change or remove one. An agent
with access to your files could still edit the folder on the machine, so
[save records to Cloudflare](#save-records-to-cloudflare) to keep the history out of its reach.

## Save records to Cloudflare

Records and their earlier versions are stored on the machine that runs the thread, in T3 Code's data
folder. If that machine is lost, so are they, unless you have a backup. To also keep each record with
its history in its own [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/) repository:

1. In Cloudflare, create an API token with the **Artifacts Read** and **Artifacts Edit** permissions.
2. Open **Settings → Threads → Thread records** and choose the environment.
3. Enter your account ID and the token.

T3 Code only adds to that repository. If the machine's data is later restored from an older backup, a
record takes its newer version back from Cloudflare the next time it is saved, and both histories
are kept.

T3 Code removes email addresses and what looks like a password, key or token before it writes a
record, and tells the writer to leave out customer details. It cannot recognize every secret or
private detail, so do not connect Cloudflare if your threads must stay on your machine.

## Remove a thread's record

Because earlier versions stay, so does anything private that got into one. To delete a record with
its notes and whole history, copy the thread's link, open **Settings → Threads → Thread records**,
paste it under **Remove a thread's record**, and select **Remove**. This deletes it from the machine
and from Cloudflare, which can take a while to finish, and cannot be undone. A new record starts from that moment. The messages in the
thread itself stay. So do files in the thread's sandbox: those that were in the record aren't copied
there again unless they change, so delete a file with something private in it there too.

Agents have no tool for this. If the record was saved to a Cloudflare account that is no longer
connected, T3 Code removes it from the machine and tells you that a copy is left. Enter that
account's ID and token, then remove the record again.

## Turn records off

Turn off **Keep a record of each thread** in **Settings → Threads → Thread records**. Nothing
more is written or sent to Cloudflare, and existing records stay.

## When you delete a thread

Its record stays, with its history, and agents can still find and read it. They see that the thread
is deleted. T3 Code first adds the last messages to the record, then erases them. That usually takes
a few minutes, and at most about 30 hours while T3 Code runs. To delete the record too, use
[Remove a thread's record](#remove-a-threads-record). A full-access agent can give you the link of a
deleted thread.
