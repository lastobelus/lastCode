import * as Schema from "effect/Schema";
import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ClientActivityClientId } from "./background.ts";

export const OwnerRestartArmInput = Schema.Struct({
  sourceThreadId: ThreadId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(32_000)),
  requiredInstances: Schema.Array(ClientActivityClientId)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(32)),
});
export type OwnerRestartArmInput = typeof OwnerRestartArmInput.Type;

export const OwnerRestartUpdateInput = Schema.Struct({
  id: ClientActivityClientId,
  action: Schema.Literals(["approve", "cancel"]),
});
export type OwnerRestartUpdateInput = typeof OwnerRestartUpdateInput.Type;

export const OwnerRestartSummary = Schema.Struct({
  id: ClientActivityClientId,
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  prompt: Schema.optionalKey(TrimmedNonEmptyString),
  requestedAtMs: NonNegativeInt,
  state: Schema.Literals(["waiting", "approved", "cancelled", "launched", "failed"]),
  requiredInstances: Schema.Array(ClientActivityClientId),
});
export type OwnerRestartSummary = typeof OwnerRestartSummary.Type;

export class OwnerRestartError extends Schema.TaggedError<OwnerRestartError>()(
  "OwnerRestartError",
  { message: Schema.String },
) {}
