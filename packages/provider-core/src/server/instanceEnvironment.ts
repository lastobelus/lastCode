import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  LASTCODE_AGENT_STATE_DIR_ENV,
  isLastCodeAgentStateDirEnv,
} from "@t3tools/shared/lastcodeAgentEnvironment";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  localCiSettingsPath?: string,
) {
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  const { [LASTCODE_AGENT_STATE_DIR_ENV]: _agentStateDir, ...hostEnv } =
    stripAppImageRuntimeEnv(baseEnv);
  if ((!environment || environment.length === 0) && localCiSettingsPath === undefined) {
    return hostEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const next: NodeJS.ProcessEnv = { ...hostEnv };
  for (const variable of environment ?? []) {
    if (isLastCodeAgentStateDirEnv(variable.name)) continue;
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    if (typeof variable.value !== "string") delete next[name];
    else next[name] = expandHomeVariable(name, variable.value, home);
  }
  // Provider shells run CI for this server, including servers with a custom home.
  if (localCiSettingsPath !== undefined) {
    next.T3CODE_LOCAL_CI_SETTINGS_PATH = localCiSettingsPath;
    next.T3CODE_PR_WATCH_SETTINGS_PATH = localCiSettingsPath;
  }
  return next;
});
