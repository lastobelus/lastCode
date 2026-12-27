import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LASTCODE_AGENT_STATE_DIR_ENV } from "@t3tools/shared/lastcodeAgentEnvironment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const callingAgentThreadForStateDir = Effect.fn("LastCodeCli.callingAgentThread")(function* (
  stateDir: string,
) {
  const environment = yield* HostProcess.Environment;
  const marker = environment[LASTCODE_AGENT_STATE_DIR_ENV];
  const threadId = environment.T3CODE_THREAD_ID?.trim();
  if (marker === undefined || !threadId) return undefined;

  const path = yield* Path.Path;
  if (!path.isAbsolute(marker)) return undefined;
  const providerStateDir = path.resolve(marker);
  const selectedStateDir = path.resolve(stateDir);
  if (providerStateDir === selectedStateDir) return ThreadId.make(threadId);

  const fileSystem = yield* FileSystem.FileSystem;
  const canonicalPath = (directory: string) =>
    fileSystem.realPath(directory).pipe(Effect.orElseSucceed(() => directory));
  const [provider, selected] = yield* Effect.all([
    canonicalPath(providerStateDir),
    canonicalPath(selectedStateDir),
  ]);
  return provider === selected ? ThreadId.make(threadId) : undefined;
});
