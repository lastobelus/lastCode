import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2InternalCommand,
} from "@t3tools/contracts/orchestrationV2";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  AnnotationHideTrigger,
  AnnotationHideTriggerInput,
  AnnotationReveal,
  AnnotationRevealOutcome,
  ThreadAnnotation,
} from "@t3tools/contracts/threadMetadata";
import {
  compareLastCodeBuilds,
  parseLastCodeBuildKey,
  parseLastCodeVersion,
} from "@t3tools/shared/lastcodeVersionLabel";
import {
  threadAnnotationAuthoredBody,
  threadAnnotationId,
  threadAnnotationOf,
} from "@t3tools/shared/threadAnnotation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import packageJson from "../../package.json" with { type: "json" };
import type { EventSinkV2Shape } from "./EventSink.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

type AnnotationCommand = Extract<
  OrchestrationV2Command,
  { type: "thread.annotation.upsert" | "thread.annotation.resolve" | "thread.annotation.reopen" }
>;
export type AnnotationTriggerCommand = Extract<
  OrchestrationV2InternalCommand,
  { type: "thread.annotation.reveal" | "thread.annotation.hide-progress" }
>;

const GENERATED_BODY = "Thread annotation";

function matchesHideTrigger(
  command: Extract<AnnotationCommand, { type: "thread.annotation.upsert" }>,
  previous: ThreadAnnotation | null,
) {
  return (
    previous?.resolvedAt === null &&
    previous.hideUntil !== undefined &&
    previous.hideUntil.id === command.expectedHideTriggerId
  );
}

export function isStaleStandaloneAnnotationReveal(
  command: AnnotationCommand,
  previous: ThreadAnnotation | null,
) {
  return (
    command.type === "thread.annotation.upsert" &&
    command.hideUntil === null &&
    command.body === undefined &&
    !matchesHideTrigger(command, previous)
  );
}

export function allowsUnchangedAnnotation(
  command: OrchestrationV2Command | OrchestrationV2InternalCommand,
) {
  return (
    command.type === "thread.annotation.reveal" ||
    command.type === "thread.annotation.hide-progress" ||
    (command.type === "thread.annotation.upsert" &&
      command.hideUntil === null &&
      command.body === undefined)
  );
}

type TriggerTargetLookup = Pick<EventSinkV2Shape, "latestSequence"> &
  Pick<ProjectionStoreV2Shape, "findThread">;

const armTrigger = Effect.fn("LastCodeAnnotationHide.armTrigger")(function* (
  input: AnnotationHideTriggerInput,
  command: Extract<AnnotationCommand, { type: "thread.annotation.upsert" }>,
  hiddenAt: string,
  lookup: TriggerTargetLookup,
  version: string,
  previous: AnnotationHideTrigger | undefined,
): Effect.fn.Return<
  AnnotationHideTrigger,
  | string
  | Effect.Error<ReturnType<TriggerTargetLookup["findThread"]>>
  | Effect.Error<ReturnType<TriggerTargetLookup["latestSequence"]>>
> {
  const common = { id: command.commandId, hiddenAt };
  switch (input.kind) {
    case "checkpoints":
      if (parseLastCodeVersion(version) === null) {
        return yield* Effect.fail(
          "This environment isn't running a LastCode checkpoint, so it can't count installs.",
        );
      }
      // Changing only the follow-up keeps the installs this wait has already counted.
      if (
        previous?.kind === "checkpoints" &&
        previous.count === input.count &&
        previous.validateOnReveal !== input.validateOnReveal
      ) {
        const { hiddenAt, baselineVersion, seenBuilds } = previous;
        return { ...common, ...input, hiddenAt, baselineVersion, seenBuilds };
      }
      return { ...common, ...input, baselineVersion: version, seenBuilds: [] };
    case "date":
      if (!(Date.parse(input.at) > Date.parse(hiddenAt))) {
        return yield* Effect.fail("Choose a future date to reveal this thread.");
      }
      return { ...common, ...input };
    case "thread-archived": {
      if (input.threadId === command.threadId) {
        return yield* Effect.fail(
          "A thread can't wait for itself to be archived. Choose another thread.",
        );
      }
      const afterTargetSequence = yield* lookup.latestSequence({ threadId: input.threadId });
      const target = yield* lookup.findThread(input.threadId);
      if (target === null || target.deletedAt !== null || target.archivedAt !== null) {
        return yield* Effect.fail(
          "That thread is already archived or no longer exists. Choose an active thread in this environment.",
        );
      }
      return { ...common, ...input, afterTargetSequence, targetTitle: target.title };
    }
    case "pull-request-merged":
      return { ...common, ...input };
  }
});

export const applyAnnotationEdit = Effect.fn("LastCodeAnnotationHide.applyAnnotationEdit")(
  function* (
    command: AnnotationCommand,
    note: Omit<ThreadAnnotation, "body">,
    previous: ThreadAnnotation | null,
    lookup: TriggerTargetLookup,
    version = packageJson.version,
  ) {
    const previousBody = threadAnnotationAuthoredBody(previous);
    if (command.type !== "thread.annotation.upsert") {
      return previousBody.trim() === "" ? null : { ...note, body: previousBody };
    }

    let hideUntil = previous?.hideUntil;
    let reveal = previous?.reveal;
    if (command.hideUntil && note.resolvedAt !== null) {
      return yield* Effect.fail("A resolved annotation can't hide its thread. Reopen it first.");
    }
    if (command.hideUntil) {
      hideUntil = yield* armTrigger(
        command.hideUntil,
        command,
        note.updatedAt,
        lookup,
        version,
        hideUntil,
      );
      reveal = undefined;
    } else if (command.hideUntil === null && matchesHideTrigger(command, previous) && hideUntil) {
      reveal = { at: note.updatedAt, by: "manual", trigger: hideUntil };
      hideUntil = undefined;
    }

    const isLegacyGeneratedEcho =
      previous?.bodyGenerated === true &&
      command.bodyEdited !== true &&
      command.body === previous.body;
    const body = command.body === undefined || isLegacyGeneratedEcho ? previousBody : command.body;
    const hasBody = body.trim().length > 0;
    if (!hasBody && hideUntil === undefined && reveal === undefined) {
      return yield* Effect.fail("Add a note, or choose when the thread should come back.");
    }
    return {
      ...note,
      body: hasBody ? body : GENERATED_BODY,
      ...(!hasBody ? { bodyGenerated: true as const } : {}),
      ...(hideUntil === undefined ? {} : { hideUntil }),
      ...(reveal === undefined ? {} : { reveal }),
    };
  },
);

export function updateAnnotationHistory(
  notes: readonly ThreadAnnotation[],
  note: ThreadAnnotation | null,
  editedId: string,
): ThreadAnnotation | null {
  const remaining = notes.filter((entry) => entry.id !== editedId);
  const [head, ...otherAnnotations] = (note === null ? remaining : [note, ...remaining]).toSorted(
    (a, b) =>
      Number(a.resolvedAt !== null) - Number(b.resolvedAt !== null) ||
      Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
  if (head === undefined) return null;
  return otherAnnotations.length === 0 ? head : { ...head, otherAnnotations };
}

function advanceCheckpoint(
  trigger: Extract<AnnotationHideTrigger, { kind: "checkpoints" }>,
  version: string,
) {
  const build = parseLastCodeVersion(version);
  const baseline = parseLastCodeVersion(trigger.baselineVersion);
  if (build === null || baseline === null || compareLastCodeBuilds(build, baseline) <= 0)
    return null;
  if (
    trigger.seenBuilds.some((key) => {
      const observed = parseLastCodeBuildKey(key);
      return observed !== null && compareLastCodeBuilds(build, observed) <= 0;
    })
  )
    return null;
  return { ...trigger, seenBuilds: [...trigger.seenBuilds, build.key] };
}

type TriggerTransition =
  | { readonly kind: "progress"; readonly hideUntil: AnnotationHideTrigger }
  | { readonly kind: "reveal"; readonly reveal: AnnotationReveal };

function findActiveHiddenAnnotation(
  thread: OrchestrationV2AppThread | null,
  command: AnnotationTriggerCommand,
) {
  if (thread === null || thread.deletedAt !== null) return null;
  const annotation = threadAnnotationOf(thread);
  if (annotation === null || annotation.resolvedAt !== null) return null;
  if (threadAnnotationId(annotation) !== command.annotationId) return null;
  const { hideUntil, ...note } = annotation;
  if (hideUntil === undefined || hideUntil.id !== command.triggerId) return null;
  return { thread, hideUntil, note };
}

function resolveCheckpointTransition(
  hideUntil: AnnotationHideTrigger,
  at: string,
  version: string,
): TriggerTransition | null {
  if (hideUntil.kind !== "checkpoints") return null;
  const progress = advanceCheckpoint(hideUntil, version);
  if (progress === null) return null;
  if (progress.seenBuilds.length < progress.count) {
    return { kind: "progress", hideUntil: progress };
  }
  return {
    kind: "reveal",
    reveal: {
      at,
      by: "trigger",
      trigger: progress,
      outcome: "installed",
      installedVersion: version,
    },
  };
}

function matchesRevealOutcome(
  hideUntil: AnnotationHideTrigger,
  outcome: AnnotationRevealOutcome,
  at: string,
): boolean {
  switch (hideUntil.kind) {
    case "date":
      return outcome === "due" && Date.parse(hideUntil.at) <= Date.parse(at);
    case "thread-archived":
      return outcome === "archived" || outcome === "deleted";
    case "pull-request-merged":
      return outcome === "merged" || outcome === "closed-unmerged";
    case "checkpoints":
      return false;
  }
}

function resolveRevealTransition(
  hideUntil: AnnotationHideTrigger,
  outcome: AnnotationRevealOutcome,
  at: string,
): TriggerTransition | null {
  if (!matchesRevealOutcome(hideUntil, outcome, at)) return null;
  return {
    kind: "reveal",
    reveal: { at, by: "trigger", trigger: hideUntil, outcome },
  };
}

export function applyAnnotationTriggerCommand(
  thread: OrchestrationV2AppThread | null,
  command: AnnotationTriggerCommand,
  now: DateTime.Utc,
  version = packageJson.version,
): OrchestrationV2AppThread | null {
  const active = findActiveHiddenAnnotation(thread, command);
  if (active === null) return null;
  const at = DateTime.formatIso(now);
  const transition =
    command.type === "thread.annotation.hide-progress"
      ? resolveCheckpointTransition(active.hideUntil, at, version)
      : resolveRevealTransition(active.hideUntil, command.outcome, at);
  if (transition === null) return null;
  if (transition.kind === "progress") {
    return { ...active.thread, annotation: { ...active.note, hideUntil: transition.hideUntil } };
  }
  return {
    ...active.thread,
    updatedAt: now,
    annotation: { ...active.note, updatedAt: at, reveal: transition.reveal },
  };
}

const CHECKPOINT_VALIDATION_MESSAGE_PREFIX = "checkpoint-validation:";

export function isCheckpointValidationMessage(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "id" | "creationSource" | "createdBy" | "notification"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    message.creationSource === "server" &&
    message.notification?.source.kind === "system" &&
    message.id.startsWith(CHECKPOINT_VALIDATION_MESSAGE_PREFIX)
  );
}

export function checkpointValidationMessage(
  command: AnnotationTriggerCommand,
  thread: OrchestrationV2AppThread,
):
  | Pick<
      OrchestrationV2ConversationMessage,
      "id" | "text" | "createdBy" | "creationSource" | "notification"
    >
  | undefined {
  const reveal = threadAnnotationOf(thread)?.reveal;
  if (
    command.type !== "thread.annotation.hide-progress" ||
    reveal?.trigger.kind !== "checkpoints" ||
    reveal.trigger.id !== command.triggerId ||
    !reveal.trigger.validateOnReveal ||
    reveal.installedVersion === undefined ||
    thread.archivedAt !== null ||
    thread.archivePending != null ||
    isProviderNativeSubagentThread(thread)
  ) {
    return undefined;
  }
  const version = reveal.installedVersion;
  return {
    id: MessageId.make(`${CHECKPOINT_VALIDATION_MESSAGE_PREFIX}${reveal.trigger.id}`),
    text: `This thread reappeared once this environment was running checkpoint ${version}. Check whether that checkpoint includes your changes, then validate your work on it and report what you find.`,
    createdBy: "agent",
    creationSource: "server",
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Checkpoint validation requested",
    },
  };
}
