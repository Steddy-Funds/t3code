import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CodeIntel from "../codeIntel/CodeIntel.ts";
import * as EditPrediction from "../editPrediction/EditPrediction.ts";
import { handlerGroup } from "./handlerGroup.ts";

/** Code intelligence and Tab completion. Runs once per connection, in its scope. */
export const codeIntelHandlers = Effect.gen(function* () {
  const codeIntel = yield* CodeIntel.CodeIntel;
  // This connection's unsaved buffers: no other connection sees them, and they go with it.
  const client = yield* codeIntel.connect;
  const editPrediction = yield* EditPrediction.EditPrediction;
  const predictionClient = yield* editPrediction.connect(client);

  return handlerGroup<`codeIntel.${string}` | `editPrediction.${string}`>()({
    [WS_METHODS.codeIntelStatus]: (input) => codeIntel.status(input),
    [WS_METHODS.codeIntelDefinition]: (input) => codeIntel.definition(input, client),
    [WS_METHODS.codeIntelReferences]: (input) => codeIntel.references(input, client),
    [WS_METHODS.codeIntelDocumentHighlights]: (input) =>
      codeIntel.documentHighlights(input, client),
    [WS_METHODS.codeIntelHover]: (input) => codeIntel.hover(input, client),
    [WS_METHODS.codeIntelDocumentSymbols]: (input) => codeIntel.documentSymbols(input, client),
    [WS_METHODS.codeIntelWorkspaceSymbols]: (input) => codeIntel.workspaceSymbols(input),
    [WS_METHODS.codeIntelSemanticTokens]: (input) => codeIntel.semanticTokens(input, client),
    [WS_METHODS.codeIntelSyncBuffer]: (input) => codeIntel.syncBuffer(input, client),
    [WS_METHODS.codeIntelCompletion]: (input) => codeIntel.completion(input, client),
    [WS_METHODS.codeIntelCompletionItem]: (input) => codeIntel.completionItem(input, client),
    [WS_METHODS.codeIntelSignatureHelp]: (input) => codeIntel.signatureHelp(input, client),
    [WS_METHODS.codeIntelDiagnostics]: (input) => codeIntel.diagnostics(input, client),
    [WS_METHODS.codeIntelOnTypeFormatting]: (input) => codeIntel.onTypeFormatting(input, client),
    [WS_METHODS.codeIntelFormat]: (input) => codeIntel.format(input, client),
    [WS_METHODS.codeIntelScopes]: (input) => codeIntel.scopes(input, client),
    [WS_METHODS.codeIntelScopePeek]: (input) => codeIntel.scopePeek(input),
    [WS_METHODS.codeIntelInstallServer]: (input) => codeIntel.installServer(input),
    [WS_METHODS.codeIntelRestart]: (input) => codeIntel.restart(input),
    [WS_METHODS.editPredictionPrepare]: (input) => editPrediction.prepare(input, predictionClient),
    [WS_METHODS.editPredictionPredict]: (input) => editPrediction.predict(input, predictionClient),
    [WS_METHODS.editPredictionResolveScope]: (input) =>
      editPrediction.resolveScope(input, predictionClient),
    [WS_METHODS.editPredictionStatus]: (input) => editPrediction.status(input),
  });
});
