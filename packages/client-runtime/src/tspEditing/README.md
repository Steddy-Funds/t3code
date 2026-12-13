# TSP typing rules

Vendored typing rules for TSP (Type-Safe Prototyping). T3 ships them; nothing is fetched at run time.

| File                  | In TSP                        | What                                                                       |
| --------------------- | ----------------------------- | -------------------------------------------------------------------------- |
| `tsp-editing.json`    | `grammar/tsp-editing.json`    | Enter rules, pairs, indentation and the pipe-break and comma parameters     |
| `editing.cases.json`  | `editors/smoke/editing.json`  | The shared typing cases every TSP editor runs: text, key, text and caret   |

Source: the TSP repository (github.com/SirCoolness/tsp), E0b's branch `pkg/e0b` (PR #42, not merged yet) at `eec7c83c0892d636d0929b4cb255317d65acdf32`. The cases last changed there at `6ab16becb0776f68ed0efba584c0d102d43798ed`. Re-pin when PR #42 merges.

`../editing/typingRules.ts` interprets the rules; `../tspTyping.ts` ports the two local edits (`breakPipe`, `trailingComma`) from `editors/vscode/src/typing.ts`, since that file imports `vscode`.

To refresh, copy both files from a newer TSP commit, run `vp fmt` on them, update the commits above, and run `typingRules.test.ts` and the editor's typing browser test. Change the rules and cases in TSP, never here.
