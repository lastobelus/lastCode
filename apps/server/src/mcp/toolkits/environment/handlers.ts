import { readEnvironmentCapacity } from "../../capacityRead.ts";
import * as PromptSnippets from "../../../promptSnippets/PromptSnippets.ts";
import {
  OrchestratorMcpFailure,
  type EnvironmentPauseError,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as EnvironmentPause from "../../../environment/EnvironmentPause.ts";
import { EnvironmentPauseCaller } from "../../../environment/EnvironmentPauseActivity.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const characters = Array.from(sourceControlWritingStyle.customInstructions);
  return {
    capacityMode: settings.capacityMode,
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: characters.slice(0, 4000).join(""),
      truncated: characters.length > 4000,
    },
  };
}
const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const machine = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(HostResources.HostResources);
  if (Option.isNone(service)) return undefined;
  const hostResources = service.value;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
const pauseFailure = (error: EnvironmentPauseError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
const pauseCaller = ({ caller, scope }: Caller) =>
  scope.thread === undefined || caller === undefined
    ? null
    : {
        threadId: scope.thread.threadId,
        runId: scope.thread.execution?.runId ?? caller.activeRunId,
        providerSessionId: scope.thread.providerSessionId,
      };
const pauseWrite = (operation: "start" | "retry" | "resume") =>
  McpToolAccess.writesEnvironment((_input, check) =>
    Effect.gen(function* () {
      const context = yield* access;
      yield* check;
      const pause = yield* EnvironmentPause.EnvironmentPause;
      // Fanout dispatch acquires each recipient's lock, including the caller's.
      return yield* pause[operation].pipe(
        Effect.provideService(EnvironmentPauseCaller, pauseCaller(context)),
        Effect.mapError(pauseFailure),
      );
    }),
  );
export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  prompt_snippets_save: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      yield* access;
      yield* check;
      return yield* (yield* PromptSnippets.PromptSnippets)
        .save(input)
        .pipe(Effect.mapError(unavailable));
    }),
  ),
  prompt_snippets_restore: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      yield* access;
      yield* check;
      yield* (yield* PromptSnippets.PromptSnippets)
        .restore(input)
        .pipe(Effect.mapError(unavailable));
    }),
  ),
  prompt_snippets_dismiss: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      yield* access;
      yield* check;
      yield* (yield* PromptSnippets.PromptSnippets)
        .dismiss(input)
        .pipe(Effect.mapError(unavailable));
    }),
  ),
  prompt_snippets_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      yield* access;
      return yield* (yield* PromptSnippets.PromptSnippets).list;
    }),
  ),
  prompt_snippets_discover: McpToolAccess.writesEnvironment((_input, check) =>
    Effect.gen(function* () {
      yield* access;
      yield* check;
      return yield* (yield* PromptSnippets.PromptSnippets)
        .discover()
        .pipe(Effect.mapError(unavailable));
    }),
  ),
  prompt_snippets_record_use: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      yield* access;
      yield* check;
      yield* (yield* PromptSnippets.PromptSnippets)
        .recordUse(input)
        .pipe(Effect.mapError(unavailable));
    }),
  ),
  t3_environment_pause_status: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const context = yield* access;
      const pause = yield* EnvironmentPause.EnvironmentPause;
      return yield* pause.status.pipe(
        Effect.provideService(EnvironmentPauseCaller, pauseCaller(context)),
        Effect.mapError(pauseFailure),
      );
    }),
  ),
  t3_environment_pause_start: pauseWrite("start"),
  t3_environment_pause_retry: pauseWrite("retry"),
  t3_environment_pause_resume: pauseWrite("resume"),
  t3_environment_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      const load = yield* machine;
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        ...(load === undefined ? {} : { machine: load }),
        capacity: yield* readEnvironmentCapacity(input.includeLinked),
      };
    }),
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
