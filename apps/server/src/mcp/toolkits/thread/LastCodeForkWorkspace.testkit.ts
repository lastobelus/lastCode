import * as Layer from "effect/Layer";

import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";

export const layerUnusedForkPreparation = Layer.mergeAll(
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
);
