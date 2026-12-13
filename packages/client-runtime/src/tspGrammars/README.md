# TSP grammars

Vendored TextMate grammars for TSP (Type-Safe Prototyping). T3 ships them; nothing is fetched at run time.

| File                           | Scope        | Files   |
| ------------------------------ | ------------ | ------- |
| `tsp.tmLanguage.json`          | `source.tsp` | `.tsp`  |
| `tsp-template.tmLanguage.json` | `text.tspx`  | `.tspx` |

Source: `grammar/` in the TSP repository (github.com/SirCoolness/tsp), development main at `1856f75eb5b5da45c574ce3a851bc44ff4644418`. The grammars last changed there at `3f6bed79392790951caed95005b87e3a015bbfbd`.

To refresh, copy both files from a newer TSP commit, run `vp fmt` on them, and update the commits above. Change the grammars in TSP, never here.

TypeSpec's grammar also uses the scope name `source.tsp`. T3 maps `.tsp` to TSP, so TypeSpec is never loaded beside it.
