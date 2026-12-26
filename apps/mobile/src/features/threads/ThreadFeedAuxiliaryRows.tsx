import { msg, part, plural, T, useGT, useMessages } from "gt-react-native";
import { CopyTextButton } from "./CopyTextButton";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { ThreadGuestPendingMessage } from "./ThreadGuestShareBar";
import { WorktreeSetupFoldChip } from "./worktree-setup-card";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  MessageId,
  type ThreadId,
  type EnvironmentId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useState } from "react";
import { Pressable, type ColorValue, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { deriveThreadWorkLogSizing } from "../../lib/layout";
import { type ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import {
  ThreadDisclosureChevron,
  ThreadWorkGroupToggle,
  ThreadThinkingRow,
} from "./thread-work-log";
import { type ThreadFeedRow } from "./pending-thread-feed";
import { ThreadHtmlRender } from "./HtmlRenderWebView";
import { ThreadMcpApp } from "./McpAppWebView";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { MarkdownImageAvailableWidthContext, ThreadMarkdownImageView } from "./ThreadMarkdownImage";
import { AssistantMarkdownContent } from "./ThreadFeedAssistantMarkdown";
import { MessageAttachmentList } from "./ThreadFeedAttachments";
import { type ThreadFeedRowRenderProps } from "./threadFeedRowRenderProps";

const TURN_FOLD_HEIGHT = 42;

const VIEWED_IMAGE_GAP = 8;

function RunFoldWorking(props: {
  environmentId: EnvironmentId;
  startedAt: string;
  rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
}) {
  const nowMs = toServerClock(props.environmentId, useVisibleSecondClock(true));
  const seconds = Math.floor((nowMs - Date.parse(props.startedAt)) / 1_000);
  const gt = useGT();
  const messages = useMessages();
  return (
    <Text
      key={props.rowSizing.textSizeKey}
      numberOfLines={1}
      className="shrink font-t3-medium text-sm tabular-nums text-foreground-muted"
    >
      {gt`Working for ${{
        duration: seconds > 0 ? formatDuration(seconds * 1_000, messages) : gt`${{ seconds: 0 }}s`,
      }}`}
    </Text>
  );
}

function RunFoldButton({
  entry,
  environmentId,
  threadId,
  onToggle,
  rowSizing,
  iconColor,
}: {
  entry: Extract<ThreadFeedEntry, { type: "run-fold" }>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onToggle: (runId: RunId) => void;
  rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  iconColor: ColorValue;
}) {
  const gt = useGT();
  const loadWork = useAtomCommand(threadEnvironment.loadEarlierHistory, { reportFailure: false });
  const anchorsKey = entry.deferredWorkItemIds?.join("\n") ?? "";
  const [failed, setFailed] = useState(false);
  const load = () => {
    if (!anchorsKey) return;
    void Promise.all(
      anchorsKey
        .split("\n")
        .map((workAnchorId) => loadWork({ environmentId, input: { threadId, workAnchorId } })),
    ).then((results) =>
      setFailed(
        results.some((result) => result._tag === "Failure" || result.value._tag === "error"),
      ),
    );
  };
  const loadOnExpand = useEffectEvent(load);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restored expanded folds load their deferred server history on mount.
  useEffect(() => {
    if (entry.expanded && anchorsKey && environmentId && threadId) loadOnExpand();
  }, [entry.expanded, anchorsKey, environmentId, threadId]);
  const error = anchorsKey && failed ? gt`Couldn't load work. Tap to retry.` : null;
  const loading = entry.expanded && anchorsKey !== "" && !failed;
  const toggle = () => {
    setFailed(false);
    if (error && entry.expanded) load();
    else onToggle(entry.runId);
  };

  return (
    <View className="min-w-0 flex-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: entry.expanded, busy: loading }}
        onPress={toggle}
        hitSlop={4}
        className="min-w-0 flex-1 flex-row items-center gap-2"
        style={{
          minHeight: Math.max(
            entry.agents ? 44 : TURN_FOLD_HEIGHT - 3.5,
            rowSizing.estimatedRowHeight,
          ),
        }}
      >
        {entry.workingSince ? (
          <RunFoldWorking
            environmentId={environmentId}
            startedAt={entry.workingSince}
            rowSizing={rowSizing}
          />
        ) : (
          <Text
            key={rowSizing.textSizeKey}
            numberOfLines={1}
            className="shrink font-t3-medium text-sm tabular-nums text-foreground-muted"
          >
            {entry.label}
            {error ? ` · ${error}` : ""}
          </Text>
        )}
        <ThreadDisclosureChevron
          expanded={entry.expanded}
          collapsedDirection="right"
          size={15}
          tintColor={iconColor}
        />
      </Pressable>
      {loading ? (
        <View
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          className="gap-2 px-1 pb-2"
        >
          {(["40%", "60%", "33%"] as const).map((width) => (
            <View key={width} className="flex-row items-center gap-2">
              <View className="size-3 rounded bg-subtle-strong" />
              <View className="h-2.5 rounded-full bg-subtle-strong" style={{ width }} />
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function renderAuxiliaryFeedRow(
  entry: Exclude<ThreadFeedRow, { type: "message" | "activity-group" }>,
  props: ThreadFeedRowRenderProps,
) {
  switch (entry.type) {
    case "home-widget":
      return (
        <View className="mb-3 gap-1 rounded-[20px] border border-border bg-card-alt p-4">
          <Text className="font-t3-medium text-sm text-foreground">
            <T>Home Screen widget</T>
          </Text>
          <Text className="text-xs text-foreground-secondary">
            <T>Home Screen widgets aren't supported in this app.</T>
          </Text>
        </View>
      );
    case "guest-pending":
      return renderGuestPending(entry, props);
    case "pending-fold":
      return renderPendingFold(entry, props);
    case "run-fold":
      return renderRunFold(entry, props);
    case "thinking":
      return renderThinking(entry, props);
    case "html-render":
      return renderHtmlRender(entry, props);
    case "sent-message":
      return renderSentMessage(entry, props);
    case "viewed-images":
      return renderViewedImages(entry, props);
    case "mcp-app":
      return renderMcpApp(entry, props);
    case "work-toggle":
      return renderWorkToggle(entry, props);
  }
}

function renderGuestPending(
  entry: Extract<ThreadFeedRow, { type: "guest-pending" }>,
  props: ThreadFeedRowRenderProps,
) {
  return (
    <ThreadGuestPendingMessage
      threadRef={scopeThreadRef(props.environmentId, props.threadId)}
      guestName={entry.guestName}
      message={entry.message}
      bubbleMaxWidth={props.duoColumns ? "85%" : props.userBubbleMaxWidth}
      renderAttachments={(attachments) => (
        <MessageAttachmentList
          attachments={attachments}
          environmentId={props.environmentId}
          onPressPreview={props.onPressPreview}
          onPlaybackStart={props.onPlaybackStart}
        />
      )}
    />
  );
}

function renderPendingFold(
  _entry: Extract<ThreadFeedRow, { type: "pending-fold" }>,
  props: ThreadFeedRowRenderProps,
) {
  const { m } = props;
  return (
    <View className="mb-1 flex-row items-center border-b border-border-subtle px-2">
      <View
        className="min-h-11 min-w-0 flex-1 flex-row items-center"
        style={{
          minHeight: Math.max(TURN_FOLD_HEIGHT - 3.5, props.workRowSizing.estimatedRowHeight),
        }}
      >
        <Text
          key={props.workRowSizing.textSizeKey}
          numberOfLines={1}
          className="shrink font-t3-medium text-sm text-foreground-muted"
        >
          {m(msg({ context: "message not yet sent" })`Pending`)}
        </Text>
      </View>
    </View>
  );
}

function renderRunFold(
  entry: Extract<ThreadFeedRow, { type: "run-fold" }>,
  props: ThreadFeedRowRenderProps,
) {
  const { iconSubtleColor, m } = props;
  const active = !entry.expanded && entry.agents?.active;
  const count = !entry.expanded && (active || entry.agents?.total);
  const agentsLabel = entry.agentsOnly
    ? entry.label
    : !count
      ? null
      : active
        ? m(
            msg`${plural({ count }, { one: part`${{ count }} active agent`, other: part`${{ count }} active agents` })}`,
          )
        : m(
            msg`${plural({ count }, { one: part`${{ count }} agent`, other: part`${{ count }} agents` })}`,
          );
  return (
    <View className="mb-1 flex-row items-center border-b border-border-subtle px-2">
      {entry.agentsOnly ? null : entry.workingSince && !entry.agents ? (
        <View className="min-h-11 min-w-0 flex-1 flex-row items-center">
          <RunFoldWorking
            environmentId={props.environmentId}
            startedAt={entry.workingSince}
            rowSizing={props.workRowSizing}
          />
        </View>
      ) : (
        <RunFoldButton
          key={entry.id}
          entry={entry}
          environmentId={props.environmentId}
          threadId={props.threadId}
          onToggle={props.onToggleTurnFold}
          rowSizing={props.workRowSizing}
          iconColor={iconSubtleColor}
        />
      )}
      {agentsLabel ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(msg`Open agents, ${{ agents: agentsLabel }}`)}
          accessibilityHint={m(msg("Opens this turn's subagents"))}
          onPress={props.onOpenAgents}
          className="min-h-[44px] max-w-[52%] flex-row items-center gap-1 pl-2 active:opacity-70"
        >
          <Text numberOfLines={1} className="shrink font-t3-medium text-sm text-foreground-muted">
            {agentsLabel}
          </Text>
          <SymbolView name="chevron.right" size={12} tintColor={iconSubtleColor} />
        </Pressable>
      ) : null}
      {props.worktreeSetup && entry.id === props.setupFoldRowId ? (
        <WorktreeSetupFoldChip
          {...props.worktreeSetup}
          detailsOpen={props.setupDetailsOpen}
          onOpenDetails={props.onOpenSetupDetails}
        />
      ) : null}
    </View>
  );
}

function renderThinking(
  entry: Extract<ThreadFeedRow, { type: "thinking" }>,
  props: ThreadFeedRowRenderProps,
) {
  const { iconSubtleColor } = props;
  return (
    <ThreadThinkingRow
      detailRef={props.detailRef}
      streamingSource={entry.streamingSource}
      rowSizing={props.workRowSizing}
      iconSubtleColor={iconSubtleColor}
      label={entry.label}
      waitingOnSubagents={entry.waitingOnSubagents}
      providerStartingLabel={entry.providerStartingLabel}
      providerStartingDriver={entry.providerStartingDriver}
    />
  );
}

function renderHtmlRender(
  entry: Extract<ThreadFeedRow, { type: "html-render" }>,
  props: ThreadFeedRowRenderProps,
) {
  const { iconSubtleColor } = props;
  return (
    <ThreadHtmlRender
      citeItemId={props.canCiteInThread ? entry.itemId : undefined}
      onCite={
        props.onCiteAssistantText &&
        ((text) =>
          props.onCiteAssistantText?.(htmlRenderCitation(props, entry.itemId, text)) ?? false)
      }
      environmentId={props.environmentId}
      threadId={props.threadId}
      render={entry.render}
      frameWidth={props.contentWidth}
      iconColor={iconSubtleColor}
    />
  );
}

function renderSentMessage(
  entry: Extract<ThreadFeedRow, { type: "sent-message" }>,
  props: ThreadFeedRowRenderProps,
) {
  const { markdownStyles } = props;
  const { m } = props;
  return (
    <View className="mb-1 px-1">
      <MarkdownImageAvailableWidthContext value={props.markdownContentWidth}>
        <AssistantMarkdownContent
          markdown={entry.text}
          environmentId={props.environmentId}
          citationSource={{ threadId: props.threadId, messageId: MessageId.make(entry.itemId) }}
          onCiteAssistantText={props.onCiteAssistantText}
          iconSubtleColor={props.iconSubtleColor}
          markdownStyles={markdownStyles.assistant}
          linkHandlers={props.markdownLinkHandlers}
          onUseArtifactTemplate={props.onUseArtifactTemplate}
          renderImage={props.renderMarkdownImage}
          skills={props.skills}
        />
      </MarkdownImageAvailableWidthContext>
      {entry.text.trim().length > 0 ? (
        <View className="mt-1 flex-row items-center gap-1">
          <CopyTextButton
            accessibilityLabel={m(msg("Copy message"))}
            text={entry.text}
            onBeforeCopy={props.onCancelPendingWorkRowCopy}
            tintColor={props.iconSubtleColor}
            buttonSize={props.replyActionSize.button}
            iconSize={props.replyActionSize.icon}
          />
        </View>
      ) : null}
    </View>
  );
}

function renderViewedImages(
  entry: Extract<ThreadFeedRow, { type: "viewed-images" }>,
  props: ThreadFeedRowRenderProps,
) {
  const thumbnailWidth = Math.floor((props.contentWidth - VIEWED_IMAGE_GAP) / 2);
  return (
    <View className="flex-row flex-wrap pb-2" style={{ gap: VIEWED_IMAGE_GAP }}>
      {entry.images.map(({ path, pending, dimensions }) => (
        <View key={path} style={{ width: thumbnailWidth }}>
          {pending ? (
            // The running Read may not have written the file yet, so hold its frame unrequested.
            <ThreadMarkdownImageView
              uri={null}
              sourceKey={path}
              unavailable={false}
              alt={null}
              onPressPreview={props.onPressPreview}
            />
          ) : (
            props.renderViewedImage(path, dimensions, thumbnailWidth)
          )}
        </View>
      ))}
    </View>
  );
}

function renderMcpApp(
  entry: Extract<ThreadFeedRow, { type: "mcp-app" }>,
  props: ThreadFeedRowRenderProps,
) {
  return (
    <ThreadMcpApp
      key={entry.app.attachmentId}
      environmentId={props.environmentId}
      threadId={entry.sourceThreadId}
      conversationThreadId={props.threadId}
      itemId={entry.itemId}
      revision={entry.revision}
      app={entry.app}
      width={props.contentWidth}
    />
  );
}

function renderWorkToggle(
  entry: Extract<ThreadFeedRow, { type: "work-toggle" }>,
  props: ThreadFeedRowRenderProps,
) {
  const { iconSubtleColor } = props;
  return (
    <ThreadWorkGroupToggle
      detailRef={props.detailRef}
      streamingThoughtItemId={entry.streamingThoughtItemId}
      environmentId={props.environmentId}
      rowSizing={props.workRowSizing}
      expanded={entry.expanded}
      hiddenCount={entry.hiddenCount}
      iconSubtleColor={iconSubtleColor}
      summary={entry.summary}
      summaryKind={entry.summaryKind}
      themeAppearance={props.themeAppearance}
      toolSurface={entry.toolSurface}
      toolIcon={entry.toolIcon}
      toolSourceKey={entry.toolSourceKey}
      summaryToolIcon={entry.summaryToolIcon}
      hasFailure={entry.hasFailure}
      shimmer={entry.shimmer}
      thought={entry.thought}
      onToggle={() => props.onToggleWorkGroup(entry.groupId, entry.id)}
    />
  );
}
