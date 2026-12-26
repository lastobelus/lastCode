import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { memo, useContext, useMemo } from "react";
import { FilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { environmentThreadDetails } from "../../state/threads";
import { messageImageGallery } from "./messageImageGallery";
import { msg, useMessages } from "gt-react-native";
import { ThreadContextDivider } from "./thread-context-divider";
import { ThreadMovedDivider } from "./thread-handoff-row";
import {
  IDLE_COMPACTING_LABELS,
  resolveUserMessagePresentation,
} from "@t3tools/client-runtime/user-message";
import { idleCompactionOf } from "@t3tools/contracts/orchestrationV2";
import { isThreadMoveMessage } from "@t3tools/contracts/orchestratorMcp";
import { feedReplyIsInProgress } from "@t3tools/client-runtime/work-log/thread-feed";
import { blankCodexQuestionFences } from "@t3tools/shared/codexQuestionBlocks";
import { actionResultDetails, actionResultPresentation } from "@t3tools/shared/actionResume";
import { Platform, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { AppText as Text } from "../../components/ui/AppText";
import { ReadAloudButton } from "../read-aloud/ReadAloudButton";
import { CopyTextButton } from "./CopyTextButton";
import { cn } from "../../lib/cn";
import { parseActionResumeResultMessage } from "./actionResumeResultMessage";
import { isCompactionCommandFeedEntry, type GroupedThreadFeedRow } from "./pending-thread-feed";
import { ThreadWorkflowOpening } from "./thread-workflow-opening";
import { MarkdownImageAvailableWidthContext } from "./ThreadMarkdownImage";
import { ActionFollowUpCard } from "./ThreadFeedActionFollowUp";
import { AssistantMarkdownContent } from "./ThreadFeedAssistantMarkdown";
import { MessageAttachmentList } from "./ThreadFeedAttachments";
import { ThreadAutomationMessageRow } from "./ThreadFeedAttributedMessages";
import { AssistantForkButton, AssistantShareButton } from "./ThreadFeedMessageActions";
import {
  renderUserMessage,
  userMessageDeliveryBadge,
  USER_BUBBLE_HORIZONTAL_PADDING,
} from "./ThreadFeedUserMessageRow";
import { type ThreadFeedRowRenderProps } from "./threadFeedRowRenderProps";
import { hasWideThreadMessageBlock, isFreshTimestamp } from "./threadFeedUserMessagePresentation";

type MessageRow = Extract<GroupedThreadFeedRow, { type: "message" }>;

export function renderMessageRow(entry: MessageRow, props: ThreadFeedRowRenderProps) {
  const { iconSubtleColor } = props;
  const { message } = entry;
  const actionFollowUp = parseActionResumeResultMessage(message);
  if (actionFollowUp) {
    const presentation = actionResultPresentation(actionFollowUp);
    return (
      <ActionFollowUpCard
        actionName={actionFollowUp.actionName}
        outcome={presentation.outcome}
        outcomeLabel={presentation.label}
        summary={presentation.summary}
        output={actionFollowUp.output}
        detailedOutputAvailable={actionFollowUp.detailedOutputAvailable}
        details={actionResultDetails(actionFollowUp.report)}
        iconColor={iconSubtleColor}
        expanded={props.expandedActionRows[entry.id] ?? false}
        onToggle={() => props.onToggleActionFollowUp(entry.id)}
      />
    );
  }
  const isUser = message.role === "user";
  const presentation = resolveUserMessagePresentation(message);
  const openingRow = isUser ? renderThreadOpeningRow(message, props) : null;
  if (openingRow !== null) return openingRow;
  if (isCompactionCommandFeedEntry(entry)) {
    return renderCompactionCommandRow(message, props);
  }
  if (isUser && presentation.attribution === "automation") {
    return renderAutomationMessage(entry, props, presentation);
  }
  if (isUser) return renderUserMessage(entry, props, presentation);
  return renderAssistantMessage(entry, props, presentation.text);
}

function renderThreadOpeningRow(message: MessageRow["message"], props: ThreadFeedRowRenderProps) {
  const { workflowOpening, environmentId, threadId, iconSubtleColor } = props;
  if (workflowOpening?.messageId === message.id) {
    return (
      <ThreadWorkflowOpening
        environmentId={environmentId}
        threadId={threadId}
        opening={workflowOpening}
      />
    );
  }
  if (isThreadMoveMessage(message)) {
    return (
      <ThreadMovedDivider
        fromEnvironmentId={message.linkedSender?.environmentId}
        toEnvironmentId={environmentId}
        iconColor={iconSubtleColor}
      />
    );
  }
  return null;
}

function renderAutomationMessage(
  entry: MessageRow,
  props: ThreadFeedRowRenderProps,
  presentation: ReturnType<typeof resolveUserMessagePresentation>,
) {
  const { markdownStyles, iconSubtleColor, userBubbleColor } = props;
  const { message } = entry;
  const rowId = `automation:${message.id}`;
  return (
    <ThreadAutomationMessageRow
      environmentId={props.environmentId}
      text={presentation.text}
      context={message.context}
      scheduledTaskId={presentation.scheduledTaskId}
      timestampLabel={props.formatMessageTime(message.createdAt)}
      expanded={props.expandedWorkRows[rowId] ?? false}
      onToggle={() => props.onToggleWorkRow(rowId, entry.id)}
      bubbleColor={userBubbleColor}
      bubbleMaxWidth={props.duoColumns ? "85%" : props.userBubbleMaxWidth}
      contentMaxWidth={props.userBubbleMaxWidth - USER_BUBBLE_HORIZONTAL_PADDING * 2}
      iconSubtleColor={iconSubtleColor}
      markdownStyles={markdownStyles.user}
      reviewCommentColors={props.reviewCommentColors}
      skills={props.skills}
      linkHandlers={props.markdownLinkHandlers}
      renderImage={props.renderMarkdownImage}
      onCancelPendingWorkRowCopy={props.onCancelPendingWorkRowCopy}
      note={userMessageDeliveryBadge(entry, props)?.problem}
    />
  );
}

// Stands in for the compaction item until the provider reports it.
function renderCompactionCommandRow(
  message: MessageRow["message"],
  props: ThreadFeedRowRenderProps,
) {
  const { iconSubtleColor, m, unsettledTurnId } = props;
  const active = unsettledTurnId !== null && message.runId === unsettledTurnId;
  const reason = idleCompactionOf(message);
  let label;
  if (!active) {
    label = m(msg("Context compaction"));
  } else if (reason === undefined) {
    label = m(msg("Compacting context"));
  } else {
    label = m(IDLE_COMPACTING_LABELS[reason]);
  }

  return (
    <ThreadContextDivider
      label={label}
      icon="arrow.down.right.and.arrow.up.left"
      iconColor={iconSubtleColor}
      active={active}
    />
  );
}

function renderAssistantMessage(
  entry: MessageRow,
  props: ThreadFeedRowRenderProps,
  fallbackText: string,
) {
  const { message } = entry;
  const showAssistantMeta =
    entry.terminalAssistant &&
    !feedReplyIsInProgress(message, {
      unsettledRunId: props.unsettledTurnId,
      runlessWorkActive: props.runlessWorkActive,
    });
  return (
    <AssistantMessageRow
      message={message}
      detailRef={props.detailRef}
      fallbackText={fallbackText}
      showAssistantMeta={showAssistantMeta}
      failedRun={entry.failedRun}
      environmentId={props.environmentId}
      threadId={props.threadId}
      threadTitle={props.threadTitle}
      workspaceRoot={props.workspaceRoot}
      markdownContentWidth={props.markdownContentWidth}
      markdownStyles={props.markdownStyles.assistant}
      markdownLinkHandlers={props.markdownLinkHandlers}
      renderMarkdownImage={props.renderMarkdownImage}
      skills={props.skills}
      onCiteAssistantText={props.onCiteAssistantText}
      onUseArtifactTemplate={props.onUseArtifactTemplate}
      onPressPreview={props.onPressPreview}
      onPlaybackStart={props.onPlaybackStart}
      onCancelPendingWorkRowCopy={props.onCancelPendingWorkRowCopy}
      formatMessageTime={props.formatMessageTime}
      iconSubtleColor={props.iconSubtleColor}
      replyActionSize={props.replyActionSize}
    />
  );
}

const EMPTY_ASSISTANT_MESSAGE_TEXT_ATOM = Atom.make<string | null>(null).pipe(
  Atom.withLabel("mobile-assistant-message-text:empty"),
);

function useAssistantMessageLiveText(
  message: MessageRow["message"],
  detailRef: ThreadFeedRowRenderProps["detailRef"],
) {
  const itemId = message.projectedItem?.item.id;
  const textAtom =
    message.streaming && detailRef !== null && itemId !== undefined
      ? environmentThreadDetails.assistantMessageTextAtom(detailRef, itemId)
      : EMPTY_ASSISTANT_MESSAGE_TEXT_ATOM;
  return useAtomValue(textAtom);
}

type AssistantMessageRowProps = Pick<
  ThreadFeedRowRenderProps,
  | "detailRef"
  | "environmentId"
  | "threadId"
  | "threadTitle"
  | "workspaceRoot"
  | "markdownContentWidth"
  | "markdownLinkHandlers"
  | "renderMarkdownImage"
  | "skills"
  | "onCiteAssistantText"
  | "onUseArtifactTemplate"
  | "onPressPreview"
  | "onPlaybackStart"
  | "onCancelPendingWorkRowCopy"
  | "formatMessageTime"
  | "iconSubtleColor"
  | "replyActionSize"
> & {
  readonly message: MessageRow["message"];
  readonly fallbackText: string;
  readonly showAssistantMeta: boolean;
  readonly failedRun: boolean;
  readonly markdownStyles: ThreadFeedRowRenderProps["markdownStyles"]["assistant"];
};

/** Keep streaming text updates inside this row so the rest of the feed stays quiet. */
const AssistantMessageRow = memo(function AssistantMessageRow(props: AssistantMessageRowProps) {
  const { message, detailRef, showAssistantMeta, failedRun, iconSubtleColor } = props;
  const m = useMessages();
  const parentGallery = useContext(FilePreviewGallery);
  const liveText = useAssistantMessageLiveText(message, detailRef);
  const renderedText = liveText ?? props.fallbackText;
  const shownMarkdown = useMemo(() => blankCodexQuestionFences(renderedText), [renderedText]);
  const attachments = message.attachments ?? [];
  if (renderedText.trim().length === 0 && attachments.length === 0) {
    return null;
  }

  const readAloudId = `${props.environmentId}:${props.threadId}:${message.id}`;
  const enterAnimated = isFreshTimestamp(message.createdAt);
  const hasWideBlock = hasWideThreadMessageBlock(renderedText, Platform.OS);
  const content = (
    <Animated.View
      className={cn(
        showAssistantMeta && !failedRun ? "mb-5 px-1" : "mb-1 px-1",
        hasWideBlock && "w-full",
      )}
      {...(enterAnimated ? { entering: FadeIn.duration(220) } : {})}
    >
      {renderedText.trim().length > 0 ? (
        <MarkdownImageAvailableWidthContext value={props.markdownContentWidth}>
          <AssistantMarkdownContent
            markdown={shownMarkdown}
            environmentId={props.environmentId}
            citationSource={{ threadId: props.threadId, messageId: message.id }}
            onCiteAssistantText={props.onCiteAssistantText}
            iconSubtleColor={iconSubtleColor}
            markdownStyles={props.markdownStyles}
            linkHandlers={props.markdownLinkHandlers}
            reply={message.projectedItem}
            onUseArtifactTemplate={props.onUseArtifactTemplate}
            renderImage={props.renderMarkdownImage}
            skills={props.skills}
            readAloudId={readAloudId}
            readAloudReadable={showAssistantMeta}
          />
        </MarkdownImageAvailableWidthContext>
      ) : null}
      <MessageAttachmentList
        attachments={attachments}
        environmentId={props.environmentId}
        onPressPreview={props.onPressPreview}
        onPlaybackStart={props.onPlaybackStart}
      />
      {showAssistantMeta ? renderAssistantMessageFooter(props, renderedText, readAloudId, m) : null}
    </Animated.View>
  );

  const gallery = liveAssistantMessageGallery(message, liveText, props) ?? parentGallery;
  return <FilePreviewGallery value={gallery}>{content}</FilePreviewGallery>;
});

function liveAssistantMessageGallery(
  message: MessageRow["message"],
  liveText: string | null,
  scope: Pick<ThreadFeedRowRenderProps, "environmentId" | "threadId" | "workspaceRoot">,
) {
  if (liveText === null || liveText === message.text) return undefined;
  const { environmentId, threadId, workspaceRoot } = scope;
  return messageImageGallery(
    { ...message, text: liveText },
    { environmentId, threadId, workspaceRoot },
  );
}

function renderAssistantMessageFooter(
  props: AssistantMessageRowProps,
  renderedText: string,
  readAloudId: string,
  m: ReturnType<typeof useMessages>,
) {
  const { message, iconSubtleColor, replyActionSize } = props;
  const { button: buttonSize, icon: iconSize } = replyActionSize;
  return (
    <View className="mt-1 flex-row items-center gap-1">
      <CopyTextButton
        accessibilityLabel={m(msg("Copy message"))}
        text={renderedText}
        onBeforeCopy={props.onCancelPendingWorkRowCopy}
        tintColor={iconSubtleColor}
        buttonSize={buttonSize}
        iconSize={iconSize}
      />
      <AssistantShareButton
        text={renderedText}
        iconColor={iconSubtleColor}
        buttonSize={buttonSize}
        iconSize={iconSize}
      />
      {message.projectedItem ? (
        <AssistantForkButton
          environmentId={props.environmentId}
          iconColor={iconSubtleColor}
          buttonSize={buttonSize}
          iconSize={iconSize}
          projectedItem={message.projectedItem}
          sourceTitle={props.threadTitle}
        />
      ) : null}
      <ReadAloudButton
        id={readAloudId}
        text={renderedText}
        buttonSize={buttonSize}
        iconSize={iconSize}
        windowsDrivePaths={props.markdownLinkHandlers.windowsDrivePaths}
      />
      <Text className="font-t3-medium text-xs tabular-nums text-foreground-secondary">
        {props.formatMessageTime(message.updatedAt)}
      </Text>
    </View>
  );
}
