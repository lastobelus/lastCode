import {
  selectedThreadRowColors,
  getThreadListV2RowAppearance,
} from "./thread-list-v2-row-appearance";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type EnvironmentMachineKind } from "@t3tools/contracts";
import { T } from "gt-react-native";
import { View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { cn } from "../../lib/cn";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import type { ThreadRowMetrics } from "./use-thread-row-appearance";

export function PendingThreadRowTitle(props: {
  readonly pendingTask: PendingNewTask;
  readonly project: EnvironmentProject | null;
  readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
  readonly selected: boolean;
  readonly rowAppearance: ReturnType<typeof getThreadListV2RowAppearance>;

  readonly metrics: ThreadRowMetrics;
}) {
  const { pendingTask, selected, rowAppearance } = props;
  const { projectIconSize, titleLineHeight, onTitleTextLayout } = props.metrics;
  return (
    <View className="flex-row items-start gap-2">
      {props.project ? (
        <View className="justify-center" style={{ height: titleLineHeight }}>
          <ProjectFavicon
            environmentId={pendingTask.environmentId}
            faviconPath={props.project.faviconPath}
            projectIcon={props.project.projectIcon}
            size={projectIconSize}
            projectTitle={props.project.title}
            workspaceRoot={props.project.workspaceRoot}
            fallbackProjects={props.projectIconFallbacks ?? []}
          />
        </View>
      ) : null}
      <Text
        className={cn(
          "flex-1 text-base font-t3-medium",
          selected
            ? selectedThreadRowColors.foregroundClassName
            : rowAppearance.foregroundClassName,
        )}
        numberOfLines={2}
        onTextLayout={onTitleTextLayout}
      >
        {pendingTask.title}
      </Text>
      {pendingTask.kind === "draft" ? (
        <View className="flex-row items-center gap-1" style={{ minHeight: titleLineHeight }}>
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
              selected
                ? selectedThreadRowColors.foregroundClassName
                : "text-adaptive-amber-700-300",
            )}
          >
            <T>Draft</T>
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function PendingThreadRowMetadata(props: {
  readonly branch: string | null;
  readonly isDraft: boolean;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly machineIconSize: number;
  readonly titleTextInset: number;
  readonly rowAppearance: ReturnType<typeof getThreadListV2RowAppearance>;
  readonly selected: boolean;
}) {
  const { branch, isDraft, machineIconSize, rowAppearance, selected, titleTextInset } = props;
  return (
    <>
      {!isDraft ? (
        <View className="mt-1" style={{ paddingLeft: titleTextInset }}>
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
        </View>
      ) : null}
      {branch || props.environmentLabel ? (
        <View className="mt-1 flex-row items-center gap-1" style={{ paddingLeft: titleTextInset }}>
          {props.environmentLabel && props.environmentMachine ? (
            <EnvironmentMachineSymbol
              kind={props.environmentMachine}
              size={machineIconSize}
              tintColorClassName={
                selected
                  ? selectedThreadRowColors.mutedIconTintClassName
                  : rowAppearance.tertiaryIconTintClassName
              }
            />
          ) : null}
          <Text
            className={cn(
              "shrink text-xs text-foreground-muted",
              selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : rowAppearance.mutedForegroundClassName,
            )}
            numberOfLines={1}
          >
            {branch ? (
              <Text
                className={cn(
                  "font-mono text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.mutedForegroundClassName,
                )}
              >
                {branch}
              </Text>
            ) : null}
            {branch && props.environmentLabel ? "  ·  " : null}
            {props.environmentLabel ? (
              <Text
                className={cn(
                  "text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.tertiaryForegroundClassName,
                )}
              >
                {props.environmentLabel}
              </Text>
            ) : null}
          </Text>
        </View>
      ) : null}
    </>
  );
}
