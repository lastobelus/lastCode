import * as Schema from "effect/Schema";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "./baseSchemas.ts";

export const SettleThreadLaunchInput = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  environmentId: EnvironmentId,
});
export type SettleThreadLaunchInput = typeof SettleThreadLaunchInput.Type;

export const SettleThreadLaunchResult = Schema.Struct({
  ...SettleThreadLaunchInput.fields,
  state: Schema.Literals(["created", "cancelled"]),
});
export type SettleThreadLaunchResult = typeof SettleThreadLaunchResult.Type;

export class SettleThreadLaunchError extends Schema.TaggedError<
  SettleThreadLaunchError,
  { readonly brand: unique symbol }
>()("SettleThreadLaunchError", { message: Schema.String }) {}
