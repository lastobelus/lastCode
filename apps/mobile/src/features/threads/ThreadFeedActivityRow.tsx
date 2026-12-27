import { msg, useMessages } from "gt-react-native";
import { ThreadContextDivider } from "./thread-context-divider";
import { ThreadHandoffRow } from "./thread-handoff-row";
import { LinkRequestCard } from "./LinkRequestCard";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { contextCompactionTokenCounts } from "@t3tools/client-runtime/work-log/presentation";
import {
  isContextCompactionActivityGroup,
  isContextHandoffActivityGroup,
  isLinkRequestActivityGroup,
  isFeedbackRequestActivityGroup,
  isHandoffRequestActivityGroup,
  isSecretRequestActivityGroup,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { ThreadSubagentGroup } from "./thread-subagent-group";
import { ThreadWorkLog } from "./thread-work-log";
import { type ThreadFeedRow } from "./pending-thread-feed";
import { type ThreadFeedRowRenderProps } from "./threadFeedRowRenderProps";

/** Leads with why T3 Code compacted, when it did so without being asked. */
function compactionLabel(
  label: string,
  title: string | undefined,
  item: OrchestrationV2ProjectedTurnItem["item"],
  m: ReturnType<typeof useMessages>,
  locale: string,
) {
  const compacted =
    item.type === "compaction" &&
    item.status !== "failed" &&
    item.status !== "cancelled" &&
    item.status !== "interrupted" &&
    !isOrchestrationV2WorkActive(item.status);
  const tokens = compacted ? contextCompactionTokenCounts(item, locale) : null;
  const text =
    title === undefined || !compacted
      ? label
      : tokens
        ? m(msg`${{ title }} ${{ before: tokens.before }} → ${{ after: tokens.after }} tokens`)
        : title;
  // Non-breaking spaces keep "549K → 16.8K tokens" on one line when the label wraps.
  return text.replace(/ (→|tokens)/g, "\u00A0$1").replace(/→ /g, "→\u00A0");
}

type ActivityGroup = Extract<ThreadFeedRow, { type: "activity-group" }>;

export function renderActivityGroup(entry: ActivityGroup, props: ThreadFeedRowRenderProps) {
  const { iconSubtleColor } = props;
  if (isContextHandoffActivityGroup(entry)) {
    return (
      <ThreadHandoffRow
        environmentId={props.environmentId}
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
        surfaceColor={props.screenColor}
      />
    );
  }

  if (isSecretRequestActivityGroup(entry)) {
    return (
      <SecretRequestCard
        environmentId={props.environmentId}
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
      />
    );
  }

  if (isFeedbackRequestActivityGroup(entry)) {
    return (
      <FeedbackRequestCard
        environmentId={props.environmentId}
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
      />
    );
  }

  if (isHandoffRequestActivityGroup(entry)) {
    return (
      <HandoffRequestCard
        environmentId={props.environmentId}
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
      />
    );
  }

  if (isLinkRequestActivityGroup(entry)) {
    return (
      <LinkRequestCard
        environmentId={props.environmentId}
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
      />
    );
  }
  if (isContextCompactionActivityGroup(entry)) return renderCompaction(entry, props);
  if (entry.activities[0]?.projectedItem.item.type === "subagent") {
    return (
      <ThreadSubagentGroup
        entry={entry}
        environmentId={props.environmentId}
        onToggle={props.onToggleWorkGroup}
      />
    );
  }
  return (
    <ThreadWorkLog
      onGroupResize={props.onWorkGroupResize}
      activities={entry.activities}
      continuesWorkLog={entry.continuesWorkLog}
      detailRef={props.detailRef}
      environmentId={props.environmentId}
      workspaceRoot={props.workspaceRoot}
      anchorKey={entry.id}
      copiedRowId={props.copiedRowId}
      expandedRows={props.expandedWorkRows}
      rowSizing={props.workRowSizing}
      scrollPositions={props.workGroupScrollPositions}
      expandedRowHeights={props.expandedWorkRowHeights}
      iconSubtleColor={iconSubtleColor}
      edgeFadeColor={props.screenColor}
      themeAppearance={props.themeAppearance}
      onCopyRow={props.onCopyWorkRow}
      onToggleRow={props.onToggleToolRow}
      renderImage={props.renderViewedImage}
      renderReasoning={props.renderReasoning}
      onPressPreview={props.onPressPreview}
    />
  );
}

function renderCompaction(entry: ActivityGroup, props: ThreadFeedRowRenderProps) {
  const { iconSubtleColor, m } = props;
  const label = entry.activities[0]!.summary;
  const item = entry.activities[0]!.projectedItem.item;
  const active =
    props.unsettledTurnId !== null &&
    entry.runId === props.unsettledTurnId &&
    item.status === "running";
  const labels = props.compactionLabelsByEntryId.get(entry.id);
  const failure =
    item.type === "compaction" && item.status === "failed" ? item.summary?.trim() : undefined;
  return (
    <ThreadContextDivider
      label={
        failure
          ? `${label} · ${failure}`
          : active && labels
            ? labels.compacting
            : compactionLabel(label, labels?.title, item, m, props.locale)
      }
      icon={
        item.status === "failed" ? "exclamationmark.circle" : "arrow.down.right.and.arrow.up.left"
      }
      iconColor={iconSubtleColor}
      active={active}
      failed={item.status === "failed"}
    />
  );
}
