# TSP typing rules

TSP's own typing module and rules, vendored. T3 ships them; nothing is fetched at run time.

| File                 | In TSP                       | sha256                                                             |
| -------------------- | ---------------------------- | ------------------------------------------------------------------ |
| `tsp-editing.mjs`    | `grammar/tsp-editing.mjs`    | `08e3bf83ce94a1cd9d36d434f6d45f1fde06feae03bd7354afc9753f1c3b8298` |
| `tsp-editing.json`   | `grammar/tsp-editing.json`   | `7fdafb51eedfdcdf2eba434b45280266b3335387092fcf62ac0af6e92e76e56d` |
| `editing.cases.json` | `editors/smoke/editing.json` | `ac4201e7ee3a0b8688fa509460b7ad56ab44ffed25b7ec10a0729c68d57c194e` |

Source: the TSP repository (github.com/SirCoolness/tsp), main at `9587c005153c6d1c04f51f4efb95e5d03c6fb7bf`, where all three last changed. The module and the rules are TSP's release assets `tsp-editing.mjs` and `tsp-editing.json` (rule format version 1); the release's `checksums.txt` lists the same sha256. `docs/editing.md` in TSP is the contract they follow.

The files stay byte for byte as TSP ships them, so `vp fmt` and lint skip them (`vite.config.ts`). `tsp-editing.d.mts` is T3's, typing the module's `createKeyHandler`. `../tspTyping.ts` adapts the editor's `typing` option to it.

To refresh, copy the three files from a newer TSP commit, check their sha256 against its release, update the table and commit above, and run `tspTyping.test.ts` and `useFileTypingRules.browser.test.tsx`. Change them in TSP, never here.
