import { createEditPredictionEnvironmentAtoms } from "@t3tools/client-runtime/state/edit-prediction";

import { connectionAtomRuntime } from "../connection/runtime";

export const editPredictionEnvironment =
  createEditPredictionEnvironmentAtoms(connectionAtomRuntime);
