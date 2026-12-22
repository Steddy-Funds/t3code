# Thread records

T3 Code keeps a record of each thread you write in: the goal, everything you asked for with its
status, what you decided, and the questions still waiting for you. Agents read it to check
themselves, so an ask from early in a long thread is not forgotten.

## See a record

Ask the agent in the thread, for example "what is left from this thread?" or "show me the record".
It links the record as a Markdown file you can open.

Each ask is **not started**, **in progress**, **put off**, **built** or **dropped**, with your own
words and the date. An ask counts as built only with proof such as a pull request, and only your
words can drop one. If a record is wrong, say so in the thread and the next update corrects it.

## When it is written

A record starts with your second message, or your first when it is long. It is updated about a
minute after you write and a few minutes after the agent finishes. An older thread gets its record,
built from its history, the next time you write in it. Threads that agents start for themselves get
none unless you write in them.

T3 Code writes records with Claude Opus. When Claude is unavailable or at its limit it uses Gemini
through Antigravity or Cursor, then Codex. This counts toward those plans.

## Who can read it

An agent reads the record of its own thread and of the threads that started it. A full-access agent
can also search and read the records of your other threads. An agent can save notes, such as a design
or a checklist, beside its own thread's record.

## Save records to Cloudflare

Records are stored on the machine that runs the thread. To also keep each one, with every earlier
version, in its own [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/) repository:

1. In Cloudflare, create an API token with the **Artifacts Read** and **Artifacts Edit** permissions.
2. Open **Settings → Threads → Thread records** and choose the environment.
3. Enter your account ID and the token.

If the machine's data is later restored from an older backup, a record takes its newer version back
from Cloudflare the next time it is saved.

T3 Code removes email addresses and what looks like a password, key or token before it writes a
record, and tells the writer to leave out customer details. It cannot recognize every secret or
private detail, so do not connect Cloudflare if your threads must stay on your machine.

## Turn records off

Turn off **Keep a record of each thread** in **Settings → Threads → Thread records**. Nothing
more is written or sent to Cloudflare, and existing records stay. Deleting a thread hides its record from agents, but does not delete the record from
the machine or from Cloudflare.
