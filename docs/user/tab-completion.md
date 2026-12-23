# Tab completion

In a TSP file in the file viewer, T3 Code can guess what you write next and show it as grey text
after the caret: the rest of the line, or up to three lines. Press `Tab` to write it, or keep typing
what it says and it stays. `Esc` drops it. It is a Labs feature, off until you turn it on, on web
and desktop. The mobile app has no file editor, and a phone browser shows no guesses, since it has
no `Tab` key.

## Turn it on

1. Add a model API in **Settings → Providers**: an OpenAI-compatible one, such as a proxy you run.
   Tab completion uses that server's model API; it has no key of its own.
2. In **Settings → Labs**, turn on **Tab completion** for the server that hosts the project. It
   starts with GPT 6.3 Astra; choose another model under it. Each model shows how long it usually
   takes on that server once it has been used there.

The setting belongs to the server, so a project hosted on another machine uses that machine's
model API, whichever device you type on.

## Jumps

Sometimes the next edit is elsewhere in the file: you added an enum member, and its `switch` needs
an arm. A chip after the line names where (**Tab ↓ line 47**). The first `Tab` takes you there,
with the edit shown in grey, and the second writes it. Accept one guess and the next is often
ready, so `Tab`, `Tab`, `Tab` keeps going.

Characters a guess would replace are underlined, with the new text in grey after them; characters
it would remove are struck through.

When the completion list is open, `Tab` still takes a grey guess; `Enter` picks from the list.

## What is sent to the model

While it is on, for files it covers (`.tsp` and `.tspx`), each pause in typing sends the model API:

- the code round the caret, from a dozen lines above it to about forty below
- your recent edits to the file
- outlines (names and signatures, no bodies) of up to three files you opened lately
- the last four messages, yours and the agent's, of the thread whose panel shows the file
- what the TSP language server knows at the caret: its namespace, the names in scope, the type
  expected there

Files whose names look secret (`.env`, keys, a `secrets` folder) are never sent. Nothing is sent
while it is off.

## When it stops working

If the model API can't be reached, refuses the key, or no longer serves the chosen model, a
**Tab completion paused** chip appears at the top of the file. Open it to see why and where to fix
it. It tries again on its own, and the chip goes away with the first guess that works.
