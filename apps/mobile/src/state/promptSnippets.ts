import { createPromptSnippetsEnvironmentAtoms } from "@t3tools/client-runtime/state/promptSnippets";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";

export const promptSnippetsEnvironment = createPromptSnippetsEnvironmentAtoms(
  connectionAtomRuntime,
  environmentCatalog.catalogValueAtom,
);
