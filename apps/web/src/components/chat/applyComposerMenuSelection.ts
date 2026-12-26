import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import { formatComposerModelMention } from "@t3tools/client-runtime/composer-model-mentions";
import {
  environmentContextRecord,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";

import {
  extendReplacementRangeForTrailingSpace,
  isPathSuggestionCurrent,
  type ComposerTrigger,
  type ComposerSlashCommand,
} from "../../composer-logic";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  environmentContextReference,
  reviewCommentContextReference,
  threadContextReference,
} from "../../lib/composerContextRecords";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { buildPullRequestReferenceContext } from "../pullRequest/pullRequestDetail.logic";
import type { ComposerCommandItem } from "./ComposerCommandMenu";

interface Selection {
  value: string;
  trigger: ComposerTrigger;
  environmentId: EnvironmentId;
  gitCwd: string | null;
  items: readonly ComposerCommandItem[];
  replace: (
    start: number,
    end: number,
    text: string,
    options: { expectedText: string; focusEditorAfterReplace?: boolean },
  ) => boolean;
  clearHighlight: () => void;
  openModelPicker: () => void;
  openAnnotation: () => void;
  canAnnotate: () => boolean;
  sideChatDisabled: boolean;
  onFreshSession: (() => void) | undefined;
  onUsageLimitsCommand: (() => void) | undefined;
  addReview: (comment: ReviewCommentContext) => void;
  addThread: (record: ThreadContextRecord) => void;
  addEnvironment: (record: EnvironmentContextRecord) => void;
}

function applyReplacement(
  selection: Selection,
  text: string,
  options: {
    extend?: boolean;
    focusEditorAfterReplace?: boolean;
    addContext?: () => void;
  } = {},
) {
  const { value, trigger, replace } = selection;
  const end = options.extend
    ? extendReplacementRangeForTrailingSpace(value, trigger.rangeEnd, text)
    : trigger.rangeEnd;
  const expectedText = value.slice(trigger.rangeStart, end);
  if (
    !replace(trigger.rangeStart, end, text, {
      expectedText,
      ...(options.focusEditorAfterReplace === false ? { focusEditorAfterReplace: false } : {}),
    })
  )
    return false;
  options.addContext?.();
  selection.clearHighlight();
  return true;
}

function selectSlashCommand(command: ComposerSlashCommand, selection: Selection) {
  switch (command) {
    case "fork":
      return;
    case "model":
      if (applyReplacement(selection, "", { focusEditorAfterReplace: false }))
        selection.openModelPicker();
      return;
    case "clear":
      if (applyReplacement(selection, "")) selection.onFreshSession?.();
      return;
    case "btw":
    case "side":
      if (!selection.sideChatDisabled) applyReplacement(selection, `/${command} `);
      return;
    case "annotate":
      if (
        selection.canAnnotate() &&
        applyReplacement(selection, "", { focusEditorAfterReplace: false })
      )
        selection.openAnnotation();
      return;
  }
}

function selectPathMention(
  item: Extract<ComposerCommandItem, { type: "thread" | "model" | "environment" }>,
  selection: Selection,
) {
  if (selection.trigger.kind !== "path") return;
  switch (item.type) {
    case "model":
      applyReplacement(selection, `${formatComposerModelMention(item.instanceId, item.model)} `, {
        extend: true,
      });
      return;
    case "thread": {
      const record = threadContextRecord(item.thread, item.label);
      applyReplacement(
        selection,
        `${formatInlineContextReference(threadContextReference(record))} `,
        { extend: true, addContext: () => selection.addThread(record) },
      );
      return;
    }
    case "environment": {
      const record = environmentContextRecord(item.environmentId, item.label);
      applyReplacement(
        selection,
        `${formatInlineContextReference(environmentContextReference(record))} `,
        { extend: true, addContext: () => selection.addEnvironment(record) },
      );
      return;
    }
  }
}

function selectPullRequest(
  item: Extract<ComposerCommandItem, { type: "pull-request" }>,
  selection: Selection,
) {
  if (
    selection.trigger.kind !== "pull-request" ||
    !selection.items.some((candidate) => candidate.id === item.id)
  )
    return;
  const comment = buildPullRequestReferenceContext(item.pullRequest);
  applyReplacement(
    selection,
    `${formatInlineContextReference(reviewCommentContextReference(comment))} `,
    { extend: true, addContext: () => selection.addReview(comment) },
  );
}

function selectProviderCommand(name: string, selection: Selection) {
  if (name === USAGE_LIMITS_COMMAND.name && selection.onUsageLimitsCommand) {
    if (applyReplacement(selection, "", { focusEditorAfterReplace: false }))
      selection.onUsageLimitsCommand();
    return;
  }
  applyReplacement(selection, `/${name} `, { extend: true });
}

export function applyComposerMenuSelection(item: ComposerCommandItem, selection: Selection) {
  switch (item.type) {
    case "path":
      if (
        isPathSuggestionCurrent(
          item.searchTarget,
          selection.trigger,
          selection.environmentId,
          selection.gitCwd,
        )
      ) {
        applyReplacement(selection, `${serializeComposerFileLink(item.path)} `, { extend: true });
      }
      return;
    case "slash-command":
      return selectSlashCommand(item.command, selection);
    case "provider-slash-command":
      return selectProviderCommand(item.command.name, selection);
    case "skill":
      applyReplacement(selection, `$${item.skill.name} `, { extend: true });
      return;
    case "pull-request":
      return selectPullRequest(item, selection);
    default:
      return selectPathMention(item, selection);
  }
}
