import { msg, useGT, useMessages, plural, part } from "gt-react-native";
import { memo } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  ProjectFolderDot,
  ThreadListV2ProjectFolderListItem,
  ThreadListV2ProjectFolderMoreListItem,
} from "@t3tools/client-runtime/state/thread-list";
import type { HomeProjectScope } from "../home/homeThreadList";
import { cn } from "../../lib/cn";
import {
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  threadListV2ShowMoreAccessibilityLabel,
} from "./threadListV2";

function ThreadListV2Section(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  const sidebarPane = props.pane === "sidebar";
  return (
    <View
      className={cn("mb-1.5 mt-4 flex-row items-center gap-2.5", sidebarPane ? "px-3" : "px-5")}
    >
      <Text
        className={cn(
          "text-xs font-t3-medium",
          sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
        )}
      >
        {props.label}
      </Text>
      <View className={cn("h-px flex-1", sidebarPane ? "bg-drawer-border" : "bg-border")} />
    </View>
  );
}

export const ThreadListV2SectionDivider = memo(function ThreadListV2SectionDivider(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  return <ThreadListV2Section {...props} />;
});

type ThreadListV2ShelfHeaderProps = {
  readonly count: number;
  readonly disabled?: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly pane?: "screen" | "sidebar";
};

const SHELF_COPY = {
  working: {
    label: msg({ context: "thread list section" })`Working`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} working thread`,
          other: part`${{ count }} working threads`,
        },
      )}`,
    collapse: msg("Collapses the working threads."),
    expand: msg("Expands the working threads."),
  },
  snoozed: {
    label: msg({ context: "thread list section" })`Snoozed`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} snoozed thread`,
          other: part`${{ count }} snoozed threads`,
        },
      )}`,
    collapse: msg("Collapses the snoozed threads."),
    expand: msg("Expands the snoozed threads."),
  },
  settled: {
    label: msg({ context: "thread list section" })`Settled`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} settled thread`,
          other: part`${{ count }} settled threads`,
        },
      )}`,
    collapse: msg("Collapses the settled threads."),
    expand: msg("Expands the settled threads."),
  },
} as const;

function ThreadListV2ShelfHeader(
  props: ThreadListV2ShelfHeaderProps & { readonly kind: keyof typeof SHELF_COPY },
) {
  const m = useMessages();
  const copy = SHELF_COPY[props.kind];
  const sidebarPane = props.pane === "sidebar";
  const textToneClassName = sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  return (
    <Pressable
      accessibilityHint={m(props.expanded ? copy.collapse : copy.expand)}
      accessibilityLabel={m(copy.count({ count: props.count }))}
      accessibilityRole="button"
      accessibilityState={{
        disabled: props.disabled,
        expanded: props.expanded,
      }}
      className={cn("min-h-8 flex-row items-center gap-2", sidebarPane ? "px-3" : "px-5")}
      disabled={props.disabled}
      onPress={props.onToggle}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text
        className={cn("min-w-0 flex-1 text-xs font-t3-medium", textToneClassName)}
        numberOfLines={1}
      >
        {m(copy.label)}
      </Text>
      <Text className={cn("shrink-0 text-xs tabular-nums", textToneClassName)}>{props.count}</Text>
      <SymbolView
        name="chevron.down"
        size={12}
        tintColorClassName={
          sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
        style={{ transform: [{ rotate: props.expanded ? "0deg" : "-90deg" }] }}
      />
    </Pressable>
  );
}

export const ThreadListV2WorkingShelfHeader = memo(function ThreadListV2WorkingShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="working" />;
});

export const ThreadListV2SnoozedShelfHeader = memo(function ThreadListV2SnoozedShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="snoozed" />;
});

export const ThreadListV2SettledShelfHeader = memo(function ThreadListV2SettledShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="settled" />;
});

const FOLDER_DOT_CLASS_NAME: Record<ProjectFolderDot, string> = {
  attention: "bg-warning-foreground",
  failed: "bg-danger-foreground",
  unread: "bg-adaptive-emerald-600-400",
  working: "bg-adaptive-sky-600-400",
};

const ThreadListV2ProjectFolderHeader = memo(function ThreadListV2ProjectFolderHeader(props: {
  readonly scope: HomeProjectScope;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly disabled?: boolean;
  readonly pane?: "screen" | "sidebar";
  readonly onToggle: (folderKey: string) => void;
  readonly targetProject?: EnvironmentProject | undefined;
  readonly onNewThreadInProject?: ((project: EnvironmentProject) => void) | undefined;
}) {
  const gt = useGT();
  const { scope, targetProject, onNewThreadInProject } = props;
  const project = scope.representative;
  const sidebarPane = props.pane === "sidebar";
  const mutedText = sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const mutedTint = sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted";
  const folderLabel =
    props.dot === "attention"
      ? gt`${{ project: scope.title }}, needs you`
      : props.dot === "failed"
        ? gt`${{ project: scope.title }}, failed`
        : props.dot === "unread"
          ? gt`${{ project: scope.title }}, done`
          : props.dot === "working"
            ? gt`${{ project: scope.title }}, working`
            : scope.title;
  return (
    <View className={cn("mt-2 flex-row items-center", sidebarPane ? "pl-3 pr-1" : "pl-5 pr-3")}>
      <Pressable
        accessibilityLabel={folderLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: props.disabled, expanded: !props.collapsed }}
        className="min-h-10 flex-1 flex-row items-center gap-2 pr-2"
        disabled={props.disabled}
        onPress={() => props.onToggle(scope.key)}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <ProjectFavicon
          environmentId={project.environmentId}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={20}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          fallbackProjects={groupIconFallbacks(scope.projects, project)}
        />
        <Text
          className={cn(
            "min-w-0 flex-1 text-base font-t3-medium",
            sidebarPane ? "text-drawer-foreground" : "text-foreground",
          )}
          numberOfLines={1}
        >
          {scope.title}
        </Text>
        {props.dot ? (
          <View className={cn("h-1.5 w-1.5 rounded-full", FOLDER_DOT_CLASS_NAME[props.dot])} />
        ) : null}
        {props.collapsed && props.hiddenCount > 0 ? (
          <Text className={cn("shrink-0 text-xs tabular-nums", mutedText)}>
            {props.hiddenCount}
          </Text>
        ) : null}
      </Pressable>
      {targetProject && onNewThreadInProject ? (
        <Pressable
          accessibilityLabel={gt`New thread in ${{ project: scope.title }}`}
          accessibilityRole="button"
          className="h-10 w-8 items-center justify-center"
          onPress={() => onNewThreadInProject(targetProject)}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <SymbolView name="plus" size={14} tintColorClassName={mutedTint} type="monochrome" />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityElementsHidden
        importantForAccessibility="no"
        className="h-10 w-7 items-center justify-center"
        disabled={props.disabled}
        onPress={() => props.onToggle(scope.key)}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName={mutedTint}
          type="monochrome"
          style={{ transform: [{ rotate: props.collapsed ? "-90deg" : "0deg" }] }}
        />
      </Pressable>
    </View>
  );
});

const ThreadListV2ProjectFolderMoreRow = memo(function ThreadListV2ProjectFolderMoreRow(props: {
  readonly folderKey: string;
  readonly hiddenCount: number;
  readonly pane?: "screen" | "sidebar";
  readonly onPress: (folderKey: string) => void;
}) {
  const gt = useGT();
  const sidebarPane = props.pane === "sidebar";
  const count = props.hiddenCount;
  const label =
    count > 0
      ? gt`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`
      : gt`Show less`;
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={() => props.onPress(props.folderKey)}
      className={cn(
        "min-h-9 flex-row items-center gap-2",
        sidebarPane ? "pl-[38px] pr-3" : "pl-[45px] pr-5",
      )}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <SymbolView
        name="chevron.down"
        size={13}
        tintColorClassName={
          sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
        style={{ transform: [{ rotate: count === 0 ? "180deg" : "0deg" }] }}
      />
      <Text
        className={cn(
          "text-sm",
          sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted",
        )}
      >
        {label}
      </Text>
    </Pressable>
  );
});

export function renderThreadListV2ProjectFolderRow(input: {
  readonly item: ThreadListV2ProjectFolderListItem | ThreadListV2ProjectFolderMoreListItem;
  readonly scopeByKey: ReadonlyMap<string, HomeProjectScope>;
  readonly resolveNewThreadProject: (scope: HomeProjectScope) => EnvironmentProject | undefined;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onToggle: (folderKey: string) => void;
  readonly onToggleShowAll: (folderKey: string) => void;
  readonly pane: "screen" | "sidebar";
}) {
  if (input.item.type === "v2-project-folder-more") {
    return (
      <ThreadListV2ProjectFolderMoreRow
        folderKey={input.item.folderKey}
        hiddenCount={input.item.hiddenCount}
        onPress={input.onToggleShowAll}
        pane={input.pane}
      />
    );
  }
  const scope = input.scopeByKey.get(input.item.folderKey);
  if (scope === undefined) return null;
  const targetProject = input.resolveNewThreadProject(scope);
  return (
    <ThreadListV2ProjectFolderHeader
      scope={scope}
      collapsed={input.item.collapsed}
      hiddenCount={input.item.hiddenCount}
      dot={input.item.dot}
      disabled={input.item.disabled}
      onToggle={input.onToggle}
      targetProject={targetProject}
      onNewThreadInProject={input.onNewThreadInProject}
      pane={input.pane}
    />
  );
}

export const ThreadListV2ShowMoreRow = memo(function ThreadListV2ShowMoreRow(props: {
  readonly pane?: "screen" | "sidebar";
  readonly hiddenCount: number;
  /** Older settled threads are loading, or their last read failed. */
  readonly state?: "loading" | "failed";
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sidebarPane = props.pane === "sidebar";
  const nextPageCount = Math.min(props.hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT);
  const label =
    props.state === "loading"
      ? gt({ context: "older threads are loading" })`Loading`
      : props.state === "failed"
        ? gt`Could not load older threads. Retry`
        : gt`${plural(
            { count: nextPageCount },
            {
              one: part`Show ${{ count: nextPageCount }} more`,
              other: part`Show ${{ count: nextPageCount }} more`,
            },
          )}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        props.state === undefined
          ? threadListV2ShowMoreAccessibilityLabel(props.hiddenCount, messages)
          : label
      }
      disabled={props.state === "loading"}
      onPress={props.onPress}
      className={cn("min-h-9 flex-row items-center gap-2.5", sidebarPane ? "px-3" : "px-5")}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <SymbolView
        name="chevron.down"
        size={14}
        tintColorClassName={
          sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
      />
      <Text
        className={cn(
          "min-w-0 flex-1 text-sm",
          sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted",
        )}
      >
        {label}
      </Text>
    </Pressable>
  );
});
