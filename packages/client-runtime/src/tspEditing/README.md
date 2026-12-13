# TSP typing rules

TSP's own typing module and rules, vendored. T3 ships them; nothing is fetched at run time.

| File                 | In TSP                       | sha256                                                             |
| -------------------- | ---------------------------- | ------------------------------------------------------------------ |
| `tsp-editing.mjs`    | `grammar/tsp-editing.mjs`    | `5a337312aacaff669a132af3923552688aa3472067fa405624f45ea98d10e7f5` |
| `tsp-editing.json`   | `grammar/tsp-editing.json`   | `7fdafb51eedfdcdf2eba434b45280266b3335387092fcf62ac0af6e92e76e56d` |
| `editing.cases.json` | `editors/smoke/editing.json` | `cd987e5c8965522874e016d0a46972c33a6fc5b5f79ee83b56dbd0c6fb01d046` |

Source: the TSP repository (github.com/SirCoolness/tsp), main at `8708c1d3bd0bc17841019027103ba231e754cab8` (TSP #73). The rules last changed at `9587c005153c6d1c04f51f4efb95e5d03c6fb7bf`. The module and the rules are TSP's release assets `tsp-editing.mjs` and `tsp-editing.json` (rule format version 1), which ship with a `checksums.txt`; the sha256 above is of the files at this commit. `docs/editing.md` in TSP is the contract they follow.

The files stay byte for byte as TSP ships them, so `vp fmt` and lint skip them (`vite.config.ts`). `tsp-editing.d.mts` is T3's, typing the module's `createKeyHandler`. `../tspTyping.ts` adapts the editor's `typing` option to it.

To refresh, copy the three files from a newer TSP commit, check their sha256 against its release, update the table and commit above, and run `tspTyping.test.ts` and `useFileTypingRules.browser.test.tsx`. Change them in TSP, never here.
