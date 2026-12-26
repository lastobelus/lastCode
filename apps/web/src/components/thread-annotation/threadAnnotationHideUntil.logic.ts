import type {
  AnnotationHideTrigger,
  AnnotationHideTriggerInput,
  AnnotationReveal,
  ThreadAnnotation,
} from "@t3tools/contracts/threadMetadata";
import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatLastCodeVersion, parseLastCodeVersion } from "@t3tools/shared/lastcodeVersionLabel";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { mSource, msg, part, n as gtPound, plural } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export interface AnnotationEdit {
  readonly body?: string;
  readonly bodyEdited?: true;
  readonly hideUntil?: AnnotationHideTriggerInput | null;
  readonly expectedHideTriggerId?: CommandId;
}

type PullRequestTrigger = Extract<AnnotationHideTriggerInput, { kind: "pull-request-merged" }>;
type CheckpointHideTrigger = Extract<AnnotationHideTrigger, { kind: "checkpoints" }>;
type ArchiveHideTrigger = Extract<AnnotationHideTrigger, { kind: "thread-archived" }>;

type CheckpointDraft = { kind: "checkpoints"; count: string; validateOnReveal?: true | undefined };
type ThreadArchivedDraft = { kind: "thread-archived"; threadId: ThreadId | null };
type PullRequestDraft = { kind: "pull-request-merged"; pullRequest: PullRequestTrigger | null };
type DateDraft = { kind: "date"; date: string; time: string; presetAt?: number };
export type HideUntilDraft =
  | { kind: "none" }
  | CheckpointDraft
  | ThreadArchivedDraft
  | PullRequestDraft
  | DateDraft;

interface LocalDateFields {
  readonly date: string;
  readonly time: string;
}

interface TriggerInputContext {
  readonly serverVersion: string | undefined;
  readonly now: number;
}

interface TriggerMessageContext {
  readonly targetTitle: string | undefined;
  readonly locale: string;
  readonly resolve: MessageResolver;
}

function localDateFields(value: string | number): LocalDateFields {
  const local = new Date(value);
  const year = String(local.getFullYear()).padStart(4, "0");
  const month = String(local.getMonth() + 1).padStart(2, "0");
  const day = String(local.getDate()).padStart(2, "0");
  const hours = String(local.getHours()).padStart(2, "0");
  const minutes = String(local.getMinutes()).padStart(2, "0");
  return {
    date: `${year}-${month}-${day}`,
    time: `${hours}:${minutes}`,
  };
}

function sameLocalDateFields(left: LocalDateFields, right: LocalDateFields): boolean {
  return left.date === right.date && left.time === right.time;
}

type CalendarPreset = "tomorrow" | "monday" | "week";
function calendarDatePreset(localDate: LocalDateFields, preset: CalendarPreset): DateDraft {
  const day = DateTime.makeUnsafe(`${localDate.date}T00:00:00Z`);
  const days =
    preset === "week" ? 7 : preset === "monday" ? (8 - DateTime.toParts(day).weekDay) % 7 || 7 : 1;
  return {
    kind: "date",
    date: DateTime.formatIsoDateUtc(DateTime.add(day, { days })),
    time: "09:00",
  };
}

export function annotationDatePreset(
  now: number,
  preset: CalendarPreset | "hour" | "afternoon" | "tonight",
): DateDraft | null {
  if (preset === "hour") {
    const presetAt = now + 60 * 60 * 1000;
    // The displayed minute cannot distinguish the two occurrences of a repeated local hour.
    return { kind: "date", ...localDateFields(presetAt), presetAt };
  }
  const localDate = localDateFields(now);
  if (preset === "afternoon" || preset === "tonight") {
    const draft: DateDraft = {
      kind: "date",
      date: localDate.date,
      time: preset === "afternoon" ? "13:00" : "19:00",
    };
    return futureLocalInstant(draft, { now }) === null ? null : draft;
  }
  return calendarDatePreset(localDate, preset);
}

export function makeHideUntilDraft(kind: HideUntilDraft["kind"], now: number): HideUntilDraft {
  switch (kind) {
    case "none":
      return { kind };
    case "checkpoints":
      return { kind, count: "1" };
    case "thread-archived":
      return { kind, threadId: null };
    case "pull-request-merged":
      return { kind, pullRequest: null };
    case "date":
      return calendarDatePreset(localDateFields(now), "tomorrow");
  }
}

export function storedHideUntilDraft(trigger: AnnotationHideTrigger | undefined): HideUntilDraft {
  if (!trigger) return { kind: "none" };
  switch (trigger.kind) {
    case "checkpoints":
      return {
        kind: trigger.kind,
        count: String(trigger.count),
        validateOnReveal: trigger.validateOnReveal,
      };
    case "thread-archived":
      return { kind: trigger.kind, threadId: trigger.threadId };
    case "pull-request-merged": {
      const { kind, repository, host, number } = trigger;
      return { kind, pullRequest: { kind, repository, host, number } };
    }
    case "date":
      return { kind: trigger.kind, ...localDateFields(trigger.at) };
  }
}

function futureLocalInstant(
  fields: LocalDateFields,
  clock: { readonly now: number },
): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(fields.date) || !/^\d{2}:\d{2}$/u.test(fields.time)) {
    return null;
  }
  const instant = DateTime.makeZoned(`${fields.date}T${fields.time}:00.000Z`, {
    timeZone: DateTime.zoneMakeLocal(),
    adjustForTimeZone: true,
    disambiguation: "reject",
  });
  if (Option.isNone(instant) || DateTime.toEpochMillis(instant.value) <= clock.now) return null;
  const resolved = localDateFields(DateTime.toEpochMillis(instant.value));
  return sameLocalDateFields(resolved, fields) ? DateTime.formatIso(instant.value) : null;
}

function parseCheckpointCount(draft: CheckpointDraft): number | null {
  if (!/^\d+$/u.test(draft.count)) return null;
  const count = Number(draft.count);
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}

function checkpointTriggerInput(
  draft: CheckpointDraft,
  context: TriggerInputContext,
): Extract<AnnotationHideTriggerInput, { kind: "checkpoints" }> | null {
  const count = parseCheckpointCount(draft);
  if (count === null || context.serverVersion === undefined) return null;
  if (parseLastCodeVersion(context.serverVersion) === null) return null;
  return draft.validateOnReveal
    ? { kind: draft.kind, count, validateOnReveal: true }
    : { kind: draft.kind, count };
}

function dateTriggerInput(
  draft: DateDraft,
  context: TriggerInputContext,
): Extract<AnnotationHideTriggerInput, { kind: "date" }> | null {
  if (draft.presetAt !== undefined) {
    return draft.presetAt > context.now
      ? { kind: draft.kind, at: new Date(draft.presetAt).toISOString() }
      : null;
  }
  const at = futureLocalInstant(draft, context);
  return at === null ? null : { kind: draft.kind, at };
}

export function annotationTriggerInput(
  draft: HideUntilDraft,
  serverVersion: string | undefined,
  now: number,
): AnnotationHideTriggerInput | null {
  const context: TriggerInputContext = { serverVersion, now };
  switch (draft.kind) {
    case "none":
      return null;
    case "checkpoints":
      return checkpointTriggerInput(draft, context);
    case "thread-archived":
      return draft.threadId === null ? null : { kind: draft.kind, threadId: draft.threadId };
    case "pull-request-merged":
      return draft.pullRequest;
    case "date":
      return dateTriggerInput(draft, context);
  }
}

function sameCheckpointDraft(left: CheckpointDraft, right: HideUntilDraft): boolean {
  if (right.kind !== "checkpoints") return false;
  return (
    Number(right.count) === Number(left.count) && right.validateOnReveal === left.validateOnReveal
  );
}

function samePullRequestDraft(left: PullRequestDraft, right: HideUntilDraft): boolean {
  if (right.kind !== "pull-request-merged") return false;
  if (left.pullRequest === null || right.pullRequest === null) {
    return left.pullRequest === right.pullRequest;
  }
  return (
    left.pullRequest.host === right.pullRequest.host &&
    left.pullRequest.repository === right.pullRequest.repository &&
    left.pullRequest.number === right.pullRequest.number
  );
}

function sameDateDraft(left: DateDraft, right: HideUntilDraft): boolean {
  return (
    right.kind === "date" && sameLocalDateFields(left, right) && right.presetAt === left.presetAt
  );
}

function sameHideUntilDraft(left: HideUntilDraft, right: HideUntilDraft): boolean {
  switch (left.kind) {
    case "none":
      return right.kind === "none";
    case "checkpoints":
      return sameCheckpointDraft(left, right);
    case "thread-archived":
      return right.kind === "thread-archived" && right.threadId === left.threadId;
    case "pull-request-merged":
      return samePullRequestDraft(left, right);
    case "date":
      return sameDateDraft(left, right);
  }
}

export function showThreadNow(trigger: AnnotationHideTrigger): AnnotationEdit {
  return { hideUntil: null, expectedHideTriggerId: trigger.id };
}

/** Null means the selected trigger is incomplete or invalid. */
export function annotationTriggerEdit(
  trigger: AnnotationHideTrigger | undefined,
  draft: HideUntilDraft,
  serverVersion: string | undefined,
  now: number,
): AnnotationEdit | null {
  if (sameHideUntilDraft(draft, storedHideUntilDraft(trigger))) return {};
  if (draft.kind === "none" && trigger) return showThreadNow(trigger);
  const hideUntil = annotationTriggerInput(draft, serverVersion, now);
  return hideUntil === null ? null : { hideUntil };
}

export function canSaveAnnotationEdit(
  hasBody: boolean,
  annotation: ThreadAnnotation | null,
  triggerEdit: AnnotationEdit | null,
): boolean {
  return (
    triggerEdit !== null &&
    (hasBody || Boolean(annotation?.hideUntil || annotation?.reveal || triggerEdit.hideUntil))
  );
}

/** An undefined edit is invalid. An omitted field preserves the server's current value. */
export function annotationEditorEdit(input: {
  body: string;
  originalBody: string;
  annotation: ThreadAnnotation | null;
  draft: HideUntilDraft;
  serverVersion: string | undefined;
  supportsHideUntil: boolean;
  now: number;
}): AnnotationEdit | undefined {
  const body = input.body.trim();
  if (!input.supportsHideUntil) return body === "" ? undefined : { body };

  const triggerEdit = annotationTriggerEdit(
    input.annotation?.hideUntil,
    input.draft,
    input.serverVersion,
    input.now,
  );
  if (!canSaveAnnotationEdit(body !== "", input.annotation, triggerEdit)) return undefined;
  const bodyEdit = body !== input.originalBody.trim() ? { body, bodyEdited: true as const } : {};
  return { ...triggerEdit, ...bodyEdit };
}

export function formatAnnotationDateTime(at: string, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    hourCycle: "h23",
  }).format(new Date(at));
}

function archiveTargetLabel(trigger: ArchiveHideTrigger, context: TriggerMessageContext): string {
  return context.targetTitle ?? trigger.targetTitle ?? context.resolve(msg("the selected thread"));
}

export function annotationTriggerSummary(
  trigger: AnnotationHideTrigger,
  targetTitle: string | undefined,
  locale: string,
  resolve: MessageResolver = mSource,
): string {
  const context: TriggerMessageContext = { targetTitle, locale, resolve };
  switch (trigger.kind) {
    case "checkpoints":
      return resolve(
        msg`${plural({ count: trigger.count }, { one: "until the next checkpoint is installed", other: part`until the next ${gtPound} checkpoints are installed` })}`,
      );
    case "thread-archived":
      return resolve(msg`until ${{ thread: archiveTargetLabel(trigger, context) }} is archived`);
    case "pull-request-merged":
      return resolve(msg`until PR #${{ number: trigger.number }} is merged`);
    case "date":
      return resolve(msg`until ${{ dateTime: formatAnnotationDateTime(trigger.at, locale) }}`);
  }
}

function manualRevealReason(
  trigger: AnnotationHideTrigger,
  context: TriggerMessageContext,
): string {
  const { locale, resolve } = context;
  switch (trigger.kind) {
    case "checkpoints":
      return resolve(
        msg`${plural({ count: trigger.count }, { one: "Was waiting for the next checkpoint to install", other: part`Was waiting for the next ${gtPound} checkpoints to install` })}`,
      );
    case "thread-archived":
      return resolve(
        msg`Was waiting for ${{ thread: archiveTargetLabel(trigger, context) }} to be archived`,
      );
    case "pull-request-merged":
      return resolve(msg`Was hidden until PR #${{ number: trigger.number }} merged`);
    case "date":
      return resolve(
        msg`Was hidden until ${{ dateTime: formatAnnotationDateTime(trigger.at, locale) }}`,
      );
  }
}

function checkpointRevealReason(
  trigger: CheckpointHideTrigger,
  reveal: AnnotationReveal,
  context: TriggerMessageContext,
): string {
  const { count } = trigger;
  const { installedVersion } = reveal;
  return installedVersion === undefined
    ? context.resolve(
        msg`${plural({ count }, { one: part`${gtPound} checkpoint installed`, other: part`${gtPound} checkpoints installed` })}`,
      )
    : context.resolve(
        msg`${plural({ count }, { one: part`${gtPound} checkpoint installed`, other: part`${gtPound} checkpoints installed` })}, now ${{ version: formatLastCodeVersion(installedVersion) }}`,
      );
}

function threadArchivedRevealReason(
  trigger: ArchiveHideTrigger,
  reveal: AnnotationReveal,
  context: TriggerMessageContext,
): string {
  const thread =
    context.targetTitle ?? trigger.targetTitle ?? context.resolve(msg("The selected thread"));
  return reveal.outcome === "deleted"
    ? context.resolve(msg`${{ thread }} was deleted`)
    : context.resolve(msg`${{ thread }} was archived`);
}

function automaticRevealReason(reveal: AnnotationReveal, context: TriggerMessageContext): string {
  const { trigger } = reveal;
  switch (trigger.kind) {
    case "checkpoints":
      return checkpointRevealReason(trigger, reveal, context);
    case "thread-archived":
      return threadArchivedRevealReason(trigger, reveal, context);
    case "pull-request-merged":
      return reveal.outcome === "closed-unmerged"
        ? context.resolve(msg`PR #${{ number: trigger.number }} was closed without merging`)
        : context.resolve(msg`PR #${{ number: trigger.number }} was merged`);
    case "date":
      return context.resolve(msg("Scheduled time reached"));
  }
}

export function annotationRevealReason(
  reveal: AnnotationReveal,
  targetTitle: string | undefined,
  locale: string,
  resolve: MessageResolver = mSource,
): string {
  const context: TriggerMessageContext = { targetTitle, locale, resolve };
  return reveal.by === "manual"
    ? manualRevealReason(reveal.trigger, context)
    : automaticRevealReason(reveal, context);
}

export function annotationRevealFailed(reveal: AnnotationReveal) {
  return reveal.outcome === "closed-unmerged" || reveal.outcome === "deleted";
}
