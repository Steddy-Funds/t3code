# Keybindings

Customize keyboard shortcuts in **Settings → Keybindings** on web and desktop. That page lists every available command ID and default binding.

To free a default shortcut, choose **Unassign** from its row menu (**Reset to default** restores it).

## Quick reference

On a thread, hold Command on macOS or Ctrl on Windows and Linux for a moment to list the
shortcuts that work where the keyboard is: the composer, a terminal, code, a diff, or the
Project pane. Shortcuts on exactly the keys you hold stand out; add Shift or Alt to see theirs.
Any other key, a click, or moving the pointer hides the list until you hold the key again. It
does not open while the pointer rests on code, where the held key starts a `mod+click`, or while
the command palette is open. Turn it off with **Show shortcuts while Cmd is held** (**Ctrl** on
Windows and Linux) in **Settings → Keybindings**.

## Composer controls

## Common composer shortcuts

| Action                      | Default         | Notes                                                                                                                                    |
| --------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Start / finish dictation    | `mod+shift+d`   | `Esc` discards. See [Voice input](./voice-input.md).                                                                                     |
| Opposite queue/steer action | `mod+Enter`     | Uses the non-default follow-up behavior while a turn runs.                                                                               |
| Start thread in background  | `mod+Alt+Enter` | Also `mod+Enter` in a new thread; opens a fresh draft immediately.                                                                       |
| Send and go to next thread  | `mod+Enter`     | In an idle thread. Add `Shift` if sending needs `mod+Enter`.                                                                             |
| Send first queued message   | `Ctrl+Enter`    | Empty or unfocused composer on Windows/Linux; `mod+Shift+Enter` also works while typing. Steers if running, or starts a turn if stopped. |
| Pick model                  | `mod+shift+m`   | `mod+shift+up/down` switches providers inside the picker.                                                                                |
| Pick host / environment     | `mod+shift+h`   | Bind **Composer: Cycle Host** to step without a menu.                                                                                    |
| Pick effort                 | `mod+shift+e`   | Bind **Increase/Decrease Effort** to step without a menu.                                                                                |
| Pick permissions            | `mod+shift+a`   |                                                                                                                                          |
| Pick workspace mode         | `mod+shift+x`   | `mod+shift+l` reuses the previous worktree directly.                                                                                     |
| Pick Git branch             | `mod+shift+g`   |                                                                                                                                          |

Configure whether `Enter` sends or requires `mod+Enter` in **Settings → Chat → Send shortcut** (`Shift+Enter` always inserts a newline).

In the model picker, use `Left`/`Shift+Tab` to move to the provider list, `Right` to return to search or move into effort levels, and `Up`/`Down`/`Enter` to select.

## Copy pull request and thread references

- `mod+shift+c`: Copies the open PR's URL (or copies a thread chip link when no PR is open).
- `mod+shift+k`: Copies the open PR's `#number`.

Remap under **Copy Link or Thread** and **Copy Number** in **Settings → Keybindings**.

## Find

- **Current thread** (`chat.find`, default `mod+f` outside terminals/previews): Searches all messages and plans in the thread (requires an up-to-date server). Use `Enter` / `Shift+Enter` to step through matches and `Esc` to close.
- **Diffs** (`mod+f` inside a diff or PR Code tab): Searches all loaded files in the diff, unfolding matching files. Not configurable. Very large uncommitted diffs only search files loaded so far.
- **PDF** (`preview.find`, default `mod+f`): Search the loaded document with the PDF pane focused. Press Esc to close Find.
- **Browser page** (`preview.find`, default `mod+f` in a desktop browser tab): Searches the open page. If a page handles `mod+f` itself, use the browser's **⋮** menu. Not supported in web clients or streamed browser tabs.

## Hardware keyboards on iPad and Android

## Find in a diff

Click into a diff in the Diff panel or a pull request's Code tab, then press
`mod+f` to search every file in it, including folded files and unchanged lines
hidden between changes. Enter and `Shift+Enter` move between matches, and a
match in a folded file opens it. Escape closes the search. This shortcut is not
configurable. A very large uncommitted diff loads its files as you scroll, and
find only searches the files loaded so far.

The side-by-side layout finds in one side of one file instead: the side the
keyboard is in. That one is the `diff.find` command, which you can rebind.

## Code, diffs, and the Project pane

Code navigation, the side-by-side diff, and the Project pane use the shortcuts of JetBrains
IDEs. Each runs only where it applies, and the key keeps its other command everywhere else:
`mod+b` goes to a declaration while the keyboard is in code or a turn's side-by-side diff, and
toggles the sidebar anywhere else. The features are described in
[Code and the Project pane](./code.md) and [Side-by-side diff](./source-control.md#side-by-side-diff).

| Shortcut                                     | Command                                  | Runs while the keyboard is in        |
| -------------------------------------------- | ---------------------------------------- | ------------------------------------ |
| `mod+b`                                      | Go to Declaration or Usages              | code or a turn's side-by-side diff   |
| `mod+shift+b`                                | Go to Type Declaration                   | code                                 |
| `mod+alt+b`                                  | Go to Implementation                     | code                                 |
| `alt+f7`, `mod+alt+f7`                       | Find Usages                              | code                                 |
| `mod+shift+f7`                               | Highlight Usages in File                 | code                                 |
| `f1`                                         | Quick Documentation                      | code                                 |
| `alt+space`                                  | Quick Definition                         | code                                 |
| `mod+l`                                      | Go to Line                               | code                                 |
| `mod+o`                                      | Go to Class                              | code or the Project pane             |
| `mod+alt+o`                                  | Go to Symbol                             | anything but a terminal              |
| `mod+shift+o`                                | Open the file picker                     | code or the Project pane             |
| `mod+e`                                      | Recent Files                             | anything but a terminal              |
| `mod+f12`                                    | File Structure                           | code                                 |
| `ctrl+shift+arrowdown`, `ctrl+shift+arrowup` | Next Method, Previous Method             | code                                 |
| `f7`, `shift+f7`                             | Next Change, Previous Change             | a side-by-side diff                  |
| `f4`, `mod+arrowdown`                        | Jump to Source                           | a turn's side-by-side diff           |
| `mod+f`                                      | Find in that side of the diff            | a side-by-side diff                  |
| `mod+1`                                      | Show the Project pane, or return to code | code or the Project pane, on desktop |
| `alt+f1`                                     | Select Opened File in the Project pane   | code                                 |
| `mod+alt+arrowleft`, `mod+alt+arrowright`    | Back, Forward                            | anything but a terminal, on desktop  |

A comment box or a find field inside code or a diff is a text field, so these shortcuts leave
its typing alone. Where a feature does not work, such as code navigation in a thread on a
machine whose server lacks it, its keys keep their other command. In a browser tab, `mod+1`
and `mod+alt+arrowleft` / `mod+alt+arrowright` stay with the browser. To keep one of these
keys for its other command everywhere, give the command in this table another shortcut in
**Settings → Keybindings**.

Go to Declaration has two rows there, one for code and one for the side-by-side diff, so give a
new shortcut to both. If you had already moved it off `mod+b` before the side-by-side diff had
its own row, you have only the code row: add your shortcut with the conditions `diffFocus` and
`codeNavigation`.

Shortcuts come from your primary environment. If its server is older than this app,
`mod+shift+o`, `mod+alt+arrowleft` / `mod+alt+arrowright`, and `mod+b` in a side-by-side diff
are missing until you update it; the rest of the table works.

## iPad

With a hardware keyboard, use `Cmd+1` through `Cmd+9` to open the first nine
displayed threads. The shortcuts follow the current list filters and order.
`Cmd+K` opens the command palette to search commands, projects, and threads.
Use the arrow keys and Return to choose a result, or `Cmd+1` through `Cmd+9` to
choose directly. Escape or `Cmd+K` closes the palette. Start a search with `>`
to show only actions.

In a new thread, `Cmd+Shift+H` moves the draft to the next machine.

In the composer, Return sends and `Shift+Return` inserts a new line. While a
turn is running, `Cmd+Return` sends with the other follow-up action. To make
Return insert a new line instead, change the Return key behavior in Settings →
Keyboard; `Cmd+Return` then sends.

## Android

With a hardware keyboard, the composer handles Return as on iPad, with `Ctrl` in
place of `Cmd`. The on-screen keyboard's Return always inserts a new line.

## Edit the configuration file

Keybindings are stored on the environment's machine at `~/.t3/userdata/keybindings.json` as a JSON array:

```json
[
  { "key": "mod+g", "command": "terminal.toggle" },
  { "key": "mod+shift+g", "command": "terminal.new", "when": "terminalFocus" }
]
```

T3 Code creates the file with its defaults and adds new defaults on later startups.
New defaults do not replace commands you customized, and your rules stay where they are.
A new default that shares a shortcut with older defaults goes right after them, and before
the first rule of yours that comes after one of them. By [rule order](#precedence) it refines
the older defaults, and your rule still wins.
Invalid rules are ignored, and T3 Code adds nothing to the file while it has one; if the
file cannot be parsed, T3 Code uses defaults. T3 Code rewrites the file when it adds defaults
or saves a change from Settings, so comments in it are not kept.

### Rule shape and key syntax

Each rule requires `key` and `command`, plus an optional `when` condition. Project scripts use `script.{id}.run` (e.g. `script.test.run`).

Join modifiers and keys with `+` (`mod`, `cmd`/`meta`, `ctrl`/`control`, `alt`/`option`, `shift`).

### When conditions

Available context keys: `terminalFocus`, `terminalOpen`, `previewFocus`, `previewOpen`, `rightPanelOpen`, `modelPickerOpen`, `usagePageOpen`, `composerFocus`, `draftThreadRoute`, `turnRunning`, `composerEmpty`, `editableFocus`, `isMac`, `isWeb`, `isDesktop`. Unknown keys evaluate to `false`.

## When conditions

Available context keys are `terminalFocus`, `terminalOpen`, `previewFocus`,
`previewOpen`, `rightPanelOpen`, `modelPickerOpen`, `usagePageOpen`, `composerFocus`,
`draftThreadRoute`, `turnRunning`, `composerEmpty`, `editableFocus`, `codeFocus`, `diffFocus`,
`projectTreeFocus`, `codeNavigation`, `codeSymbols`, `projectPane`, `isWeb`, and `isDesktop`.
In a thread, `rightPanelOpen` is true while its right panel is open; the default
`mod+t` uses it to open the panel's new-tab menu.
`draftThreadRoute` is true on a draft thread, including a restored draft, until it is first sent.
`composerEmpty` is true while the composer has no text, attachments, or context, and is not
editing a queued message or answering a question.
`editableFocus` is true while a text field, the composer, or another editor has
the keyboard. `codeFocus` is true while the keyboard is in code, such as an open file.
`diffFocus` is true in the side-by-side diff. `projectTreeFocus` is true in the Project pane,
including its search field. A text field inside code or a diff, such as a comment box, turns
`codeFocus` and `diffFocus` off. `codeNavigation`, `codeSymbols` and `projectPane` are true
where code navigation, symbol search and the Project pane work: code navigation, for one,
needs the thread's machine to run a server that has it. `isWeb` is true in a browser tab. `isDesktop` is true in
the desktop app. Unknown keys evaluate to `false`.

`mod+1` through `mod+9` jump to the first nine threads, and to models while the
model picker is open. The thread jumps do not run while the model picker is open.
Those defaults use `isDesktop` so they do not steal the
browser's tab-switch shortcuts. Remove that condition in Settings if you want
the same jumps in a browser.

Combine keys with `!` for not, `&&` for and, `||` for or, and parentheses:

```json
{ "key": "mod+j", "command": "terminal.toggle", "when": "terminalOpen && !terminalFocus" }
```

> Tip: `mod+1`–`mod+9` default to `isDesktop` so they don't hijack browser tabs. Remove that condition in Settings if you want thread jumps on web.

## Precedence

The last matching rule in `keybindings.json` wins, even across different commands. Place more specific rules after general ones.

## Commands with special behavior

- `thread.stop` (`Escape`): Interrupts the running turn when no dialog, menu, Find bar, or text input (except an empty composer) has focus.
- `thread.popout` (desktop only) opens the thread in its own window or returns it to the main window. Enable **Settings → Labs → Thread pop-out windows** and assign a shortcut to use it.
- `thread.regenerateTitle`: Regenerates the focused thread's title (unbound by default).
- `chat.citeSelection`: Cites the text selected in an assistant message, like clicking **Cite** (unbound by default).
- `thread.undo` (`mod+z`): Undoes recent sidebar actions (unpin, settle, snooze, archive, discard draft) within 5 seconds, including consecutive actions of the same kind.
- `navigation.back` (`mod+[`) / `navigation.forward` (`mod+]`): Moves through visited pages.
- `chat.new` / `chat.newLocal` / `chat.newWithoutProject` (`mod+alt+n`): Start new threads using your [new-thread defaults](./thread-sidebar.md#start-a-thread) or [without a project](./thread-sidebar.md#start-without-a-project).

## Reserved and platform shortcuts

- `mod+w` (desktop) closes the focused terminal, the selected range of right-panel tabs, or the active tab if there is no range. On web, browsers intercept `mod+w`. Rebind `rightPanel.close` and `terminal.close` to a shortcut such as `alt+w`.
- `mod+shift+t`: Reopens the last closed panel tab (files, diffs, PRs, browsers, devices) in order. Browser tabs reopen as fresh sessions. Rebind on web if your browser intercepts it.
- Keep `!terminalFocus` when remapping shortcuts that shouldn't intercept terminal input. `sidebar.toggle` ignores `Ctrl+B` inside terminals so `tmux` keeps its prefix (`Cmd+B` still works on macOS).

## Desktop quit shortcut

`Cmd+Q` (macOS) or `Ctrl+Q` (Windows/Linux) defaults to **Hold** mode: hold for 1.2 seconds or press twice within 500 ms. Change this in **Settings → General → Confirmations → Quit shortcut** to **Direct** or **Double press**. Quitting from the application menu always exits immediately.
