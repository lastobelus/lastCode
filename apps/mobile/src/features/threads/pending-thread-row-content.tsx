import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { SidebarRowLayout } from "@t3tools/client-runtime/thread-row-layout";
import { T } from "gt-react-native";
import { View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { getThreadListRowAppearance, selectedThreadRowColors } from "./thread-list-row-appearance";
import type { ThreadRowMetrics } from "./use-thread-row-appearance";
import { ThreadRowLines } from "./thread-row-lines";
import type { ThreadRowItemContent } from "./thread-row-item-nodes";

export function PendingThreadRowContent(props: {
  readonly pendingTask: PendingNewTask;
  readonly rowLayout: SidebarRowLayout;
  readonly selected: boolean;
  readonly project: EnvironmentProject | null;
  readonly projectDisplayName: string | null;
  readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind | undefined;
  readonly branch: string | null;
  readonly rowAppearance: ReturnType<typeof getThreadListRowAppearance>;
  readonly metrics: ThreadRowMetrics;
}) {
  const { pendingTask, rowLayout, selected, branch, rowAppearance, metrics } = props;
  const isDraft = pendingTask.kind === "draft";
  const rowItemContent: ThreadRowItemContent = {
    environmentId: pendingTask.environmentId,
    title: pendingTask.title,
    titleClassName: cn(
      "text-base font-t3-medium",
      selected ? selectedThreadRowColors.foregroundClassName : rowAppearance.foregroundClassName,
    ),
    project: props.project,
    projectDisplayName: props.projectDisplayName,
    projectIconFallbacks: props.projectIconFallbacks,
    branch: branch ?? null,
    isWorktree: false,
    issues: undefined,
    pr: null,
    environmentLabel: props.environmentLabel,
    environmentMachine: props.environmentMachine,
    agents: null,
    subagents: 0,
    timeLabel: "",
    metrics,
    tone: {
      text: selected
        ? selectedThreadRowColors.mutedForegroundClassName
        : rowAppearance.tertiaryForegroundClassName,
      icon: selected
        ? selectedThreadRowColors.mutedIconTintClassName
        : rowAppearance.tertiaryIconTintClassName,
      mutedIcon: rowAppearance.mutedIconTintClassName,
      time: selected
        ? selectedThreadRowColors.foregroundClassName
        : rowAppearance.tertiaryForegroundClassName,
      providerSurfaceColor: rowAppearance.providerIconSurfaceColor,
    },
  };
  const draftStatus = isDraft ? (
    <View className="flex-row items-center gap-1" style={{ minHeight: metrics.titleLineHeight }}>
      <SymbolView
        name="square.and.pencil"
        size={13}
        tintColorClassName={
          selected ? selectedThreadRowColors.iconTintClassName : "accent-adaptive-amber-700-300"
        }
        type="monochrome"
        weight="semibold"
      />
      <Text
        className={cn(
          "text-xs font-t3-bold",
          selected ? selectedThreadRowColors.foregroundClassName : "text-adaptive-amber-700-300",
        )}
      >
        <T>Draft</T>
      </Text>
    </View>
  ) : undefined;
  return (
    <ThreadRowLines
      content={rowItemContent}
      layout={rowLayout}
      status={draftStatus}
      belowTitle={
        !isDraft ? (
          <Text
            className={cn(
              "text-xs",
              selected
                ? selectedThreadRowColors.foregroundClassName
                : rowAppearance.tertiaryForegroundClassName,
            )}
          >
            <T>Sends on reconnect</T>
          </Text>
        ) : null
      }
    />
  );
}
