import { msg, mSource, type M } from "gt-react-native";
import { Pressable, View } from "react-native";
import type { ComponentProps, ReactNode } from "react";
import type { SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { cn } from "../../lib/cn";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { pullRequestStatus } from "../pull-requests/pullRequestStatus";
import type { ThreadRowProviderInstance } from "./thread-provider-instance";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ThreadListProvider } from "../../state/thread-list-environments";
import { type ThreadPrPresentation } from "../../state/thread-pr-presentation";
import type { ThreadRowMetrics } from "./use-thread-row-appearance";

/** What a thread row shows for each layout item, so the list and the settings preview match. */
export interface ThreadRowItemContent {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly titleClassName: string;
  readonly titleLeading?: ReactNode;
  readonly project:
    | (Pick<
        ComponentProps<typeof ProjectFavicon>,
        "faviconPath" | "projectIcon" | "workspaceRoot"
      > & {
        readonly title: string;
      })
    | null;
  readonly projectDisplayName: string | null;
  readonly projectIconFallbacks?: ReadonlyArray<EnvironmentProject> | undefined;
  readonly branch: string | null;
  readonly isWorktree?: boolean;
  readonly issues: ReadonlyArray<{ readonly displayKey: string }> | undefined;
  readonly issueAction?: { readonly label: string; readonly onPress: () => void } | null;
  readonly pr: ThreadPrPresentation | null;
  /** Makes the pull request badge a button; the settings preview leaves it inert. */
  readonly pullRequestAction?: { readonly label: string; readonly onPress: () => void } | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind | undefined;
  readonly agents: {
    readonly instance: ThreadRowProviderInstance;
    readonly iconUrl: string | null | undefined;
    readonly nameLabel: string | null;
    /** Providers the thread was handed off from, oldest first. */
    readonly earlier?: ReadonlyArray<ThreadListProvider>;
  } | null;
  /** Subagents the thread is running. */
  readonly subagents: number;
  readonly timeLabel: string;
  readonly metrics: ThreadRowMetrics;
  readonly tone: {
    readonly text: string;
    readonly icon: string;
    readonly mutedIcon: string;
    readonly time: string;
    readonly providerSurfaceColor: string | undefined;
  };
}

function renderTitle(content: ThreadRowItemContent, token: SidebarRowToken) {
  const { metrics } = content;
  const title = (
    <Text
      className={cn(content.titleClassName, content.titleLeading != null && "min-w-0 shrink")}
      numberOfLines={token.form === "truncate" ? 1 : 2}
      onTextLayout={metrics.onTitleTextLayout}
    >
      {content.title}
    </Text>
  );
  return content.titleLeading != null ? (
    <View className="flex-row items-start gap-2">
      {content.titleLeading}
      {title}
    </View>
  ) : (
    title
  );
}

function renderProjectIcon(content: ThreadRowItemContent) {
  const { metrics, project } = content;
  if (!project) return null;
  return (
    <ProjectFavicon
      environmentId={content.environmentId}
      faviconPath={project.faviconPath}
      projectIcon={project.projectIcon}
      size={metrics.projectIconSize}
      projectTitle={project.title}
      workspaceRoot={project.workspaceRoot}
      fallbackProjects={content.projectIconFallbacks ?? []}
    />
  );
}

function renderProjectName(content: ThreadRowItemContent) {
  const { tone, projectDisplayName } = content;
  return projectDisplayName ? (
    <Text className={cn("text-xs", tone.text)} numberOfLines={1}>
      {projectDisplayName}
    </Text>
  ) : null;
}

function renderEnvironment(content: ThreadRowItemContent, token: SidebarRowToken) {
  const { metrics, tone } = content;
  return content.environmentLabel ? (
    <View className="min-w-0 flex-row items-center gap-1">
      {content.environmentMachine ? (
        <EnvironmentMachineSymbol
          kind={content.environmentMachine}
          size={metrics.machineIconSize}
          tintColorClassName={tone.icon}
        />
      ) : null}
      {/* Icon only needs an icon: a machine of unknown kind shows its name instead. */}
      {token.form === "compact" && content.environmentMachine ? null : (
        <Text className={cn("shrink text-xs", tone.text)} numberOfLines={1}>
          {content.environmentLabel}
        </Text>
      )}
    </View>
  ) : null;
}

function ThreadWorktreeSymbol(props: {
  readonly size: number;
  readonly tintColorClassName: string;
}) {
  const badgeSize = Math.max(7, Math.round((9 * props.size) / 16));
  return (
    <View style={{ width: props.size, height: props.size }}>
      <SymbolView
        name="folder"
        size={props.size}
        tintColorClassName={props.tintColorClassName}
        type="monochrome"
      />
      <View
        className="absolute"
        style={{ right: -Math.round(props.size / 6), bottom: -Math.round(props.size / 6) }}
      >
        <SymbolView
          name="arrow.triangle.branch"
          size={badgeSize}
          tintColorClassName={props.tintColorClassName}
          type="monochrome"
        />
      </View>
    </View>
  );
}

function renderBranch(content: ThreadRowItemContent, token: SidebarRowToken, m: M) {
  const { metrics, tone } = content;
  const branchLabel = content.branch || (content.isWorktree ? m(msg("Detached HEAD")) : null);
  return branchLabel ? (
    <View className="min-w-0 flex-row items-center gap-1">
      {content.isWorktree ? (
        <ThreadWorktreeSymbol size={metrics.machineIconSize} tintColorClassName={tone.icon} />
      ) : (
        <SymbolView
          name="arrow.triangle.branch"
          size={metrics.machineIconSize}
          tintColorClassName={tone.icon}
        />
      )}
      {token.form === "compact" ? null : (
        <Text className={cn("shrink text-xs", tone.text)} ellipsizeMode="middle" numberOfLines={1}>
          {branchLabel}
        </Text>
      )}
    </View>
  ) : null;
}

export function renderThreadIssueBadge(
  content: Pick<ThreadRowItemContent, "issues" | "issueAction"> & {
    readonly tone: Pick<ThreadRowItemContent["tone"], "text" | "icon">;
  },
) {
  const { tone } = content;
  if (!content.issues?.[0]) return null;
  const badge = (
    <>
      <SymbolView name="git.issue" size={12} tintColorClassName={tone.icon} />
      <Text className={cn("font-mono text-xs", tone.text)}>
        {content.issues.length === 1
          ? content.issues[0].displayKey.replace(/^#/, "")
          : `+${content.issues.length}`}
      </Text>
    </>
  );
  return content.issueAction ? (
    <Pressable
      className="-m-2.5 flex-row items-center gap-1 p-2.5"
      accessibilityRole="button"
      accessibilityLabel={content.issueAction.label}
      onPress={content.issueAction.onPress}
      onLongPress={() => undefined}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {badge}
    </Pressable>
  ) : (
    <View className="flex-row items-center gap-1">{badge}</View>
  );
}

const pullRequestTint = {
  open: "accent-adaptive-emerald-600-400",
  closed: "accent-adaptive-rose-600-400",
  merged: "accent-adaptive-violet-600-400",
};

function renderPullRequest(content: ThreadRowItemContent, m: M) {
  const { tone, pr } = content;
  if (!pr) return null;
  const badge = (
    <>
      <SymbolView
        name={
          pr.kind === "stack"
            ? PullRequestGlyph.stack
            : pr.state === null
              ? PullRequestGlyph.pullRequest
              : pullRequestStatus({ state: pr.state, isDraft: pr.isDraft }, m).icon
        }
        size={12}
        tintColorClassName={
          pr.state === null || pr.isDraft ? tone.mutedIcon : pullRequestTint[pr.state]
        }
      />
      <Text
        accessibilityLabel={pr.accessibilityLabel}
        className={cn("font-mono text-xs", pr.textClassName)}
      >
        {pr.label}
      </Text>
    </>
  );
  return content.pullRequestAction ? (
    <Pressable
      // Padding cancelled by negative margin grows the touch target into
      // the row padding without moving the badge.
      className="-m-2.5 flex-row items-center gap-1 p-2.5"
      accessibilityRole="button"
      accessibilityLabel={content.pullRequestAction.label}
      onPress={content.pullRequestAction.onPress}
      // Handle long-press so opening the iOS row menu cannot also open the PR on release.
      onLongPress={() => undefined}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {badge}
    </Pressable>
  ) : (
    <View className="flex-row items-center gap-1">{badge}</View>
  );
}

function renderAgents(content: ThreadRowItemContent) {
  const { tone, agents } = content;
  return agents ? (
    <View className="flex-row items-center">
      {agents.earlier?.map((provider) => (
        // Clipped, not covered: the next logo starts 6px in, and a clip holds on any row
        // background, including the hover one.
        <View key={provider.instanceId} className="mr-px w-[5px] overflow-hidden opacity-30">
          <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={12} />
        </View>
      ))}
      <ProviderInstanceIcon
        iconUrl={agents.iconUrl}
        provider={agents.instance.driverKind}
        size={14}
        displayName={agents.instance.displayName}
        accentColor={agents.instance.accentColor}
        showBadge={agents.instance.showBadge}
        surfaceColor={tone.providerSurfaceColor}
      />
      {agents.nameLabel ? (
        <Text
          className={cn("ml-1.5 text-xs", tone.text)}
          ellipsizeMode="middle"
          numberOfLines={1}
          style={{ maxWidth: 140 }}
        >
          {agents.nameLabel}
        </Text>
      ) : null}
    </View>
  ) : null;
}

function renderSubagents(content: ThreadRowItemContent) {
  const { tone } = content;
  return content.subagents > 0 ? (
    <View className="flex-row items-center gap-1">
      <SymbolView name="person.2" size={12} tintColorClassName={tone.icon} />
      <Text className={cn("font-mono text-xs", tone.text)}>{content.subagents}</Text>
    </View>
  ) : null;
}

function renderTime(content: ThreadRowItemContent) {
  const { tone } = content;
  return content.timeLabel ? (
    <Text className={cn("text-xs tabular-nums", tone.time)}>{content.timeLabel}</Text>
  ) : null;
}

const itemRenderers = {
  title: renderTitle,
  projectName: renderProjectName,
  environment: renderEnvironment,
  issues: renderThreadIssueBadge,
  agents: renderAgents,
  subagents: renderSubagents,
  time: renderTime,
  spacer: () => <View className="flex-1" />,
  terminals: () => null,
};

/** Null when the thread has nothing to show for the item. */
export function threadRowItemNode(
  token: SidebarRowToken,
  content: ThreadRowItemContent,
  m: M = mSource,
): ReactNode {
  if (token.id === "projectIcon") return renderProjectIcon(content);
  if (token.id === "pullRequest") return renderPullRequest(content, m);
  if (token.id === "branch") return renderBranch(content, token, m);
  return itemRenderers[token.id](content, token);
}
