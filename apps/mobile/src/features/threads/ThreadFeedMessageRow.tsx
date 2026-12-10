import { msg } from "gt-react-native";
import { ThreadContextDivider } from "./thread-context-divider";
import { ThreadMovedDivider } from "./thread-handoff-row";
import {
  IDLE_COMPACTING_LABELS,
  resolveUserMessagePresentation,
} from "@t3tools/client-runtime/user-message";
import { idleCompactionOf, isThreadMoveMessage } from "@t3tools/contracts";
import { actionResultDetails, actionResultPresentation } from "@t3tools/shared/actionResume";
import { Platform, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { hasWideMarkdownBlock } from "../../lib/wideMarkdownBlocks";
import { AppText as Text } from "../../components/ui/AppText";
import { ReadAloudButton } from "../read-aloud/ReadAloudButton";
import { CopyTextButton } from "./CopyTextButton";
import { cn } from "../../lib/cn";
import { parseActionResumeResultMessage } from "./actionResumeResultMessage";
import { isCompactionCommandFeedEntry, type ThreadFeedRow } from "./pending-thread-feed";
import { ThreadWorkflowOpening } from "./thread-workflow-opening";
import { MarkdownImageAvailableWidthContext } from "./ThreadMarkdownImage";
import { ActionFollowUpCard } from "./ThreadFeedActionFollowUp";
import { AssistantMarkdownContent } from "./ThreadFeedAssistantMarkdown";
import { MessageAttachmentList } from "./ThreadFeedAttachments";
import { ThreadAutomationMessageRow } from "./ThreadFeedAttributedMessages";
import { AssistantForkButton, AssistantShareButton } from "./ThreadFeedMessageActions";
import { renderUserMessage, USER_BUBBLE_HORIZONTAL_PADDING } from "./ThreadFeedUserMessageRow";
import { type ThreadFeedRowRenderProps } from "./threadFeedRowRenderProps";
import { isFreshTimestamp } from "./threadFeedUserMessagePresentation";

const WIDE_MARKDOWN_BLOCK_OPTIONS = {
  // iOS blockquotes and selectable text measure separately; definite bubble width matches UIKit's drawing width.
  includeBlockquotes: Platform.OS === "ios",
  includeOrderedLists: Platform.OS === "android",
} as const;

type MessageRow = Extract<ThreadFeedRow, { type: "message" }>;

export function renderMessageRow(entry: MessageRow, props: ThreadFeedRowRenderProps) {
  const { markdownStyles, iconSubtleColor, userBubbleColor, m } = props;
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
  if (isUser && props.workflowOpening?.messageId === message.id) {
    return (
      <ThreadWorkflowOpening
        environmentId={props.environmentId}
        threadId={props.threadId}
        opening={props.workflowOpening}
      />
    );
  }
  if (isUser && isThreadMoveMessage(message)) {
    return (
      <ThreadMovedDivider
        fromEnvironmentId={message.linkedSender?.environmentId}
        toEnvironmentId={props.environmentId}
        iconColor={iconSubtleColor}
      />
    );
  }
  if (isCompactionCommandFeedEntry(entry)) {
    // Stands in for the compaction item until the provider reports it.
    const active = props.unsettledTurnId !== null && message.runId === props.unsettledTurnId;
    const reason = idleCompactionOf(message);
    return (
      <ThreadContextDivider
        label={
          !active
            ? m(msg("Context compaction"))
            : reason === undefined
              ? m(msg("Compacting context"))
              : props.m(IDLE_COMPACTING_LABELS[reason])
        }
        icon="arrow.down.right.and.arrow.up.left"
        iconColor={iconSubtleColor}
        active={active}
      />
    );
  }
  if (isUser && presentation.attribution === "automation") {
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
      />
    );
  }
  const hasWideBlock = hasWideMarkdownBlock(presentation.text, WIDE_MARKDOWN_BLOCK_OPTIONS);
  return isUser
    ? renderUserMessage(entry, props, presentation, hasWideBlock)
    : renderAssistantMessage(entry, props, presentation.text, hasWideBlock);
}

function renderAssistantMessage(
  entry: MessageRow,
  props: ThreadFeedRowRenderProps,
  renderedText: string,
  hasWideBlock: boolean,
) {
  const { message } = entry;
  const { m, iconSubtleColor } = props;
  const styles = props.markdownStyles.assistant;
  const attachments = message.attachments ?? [];
  const assistantTurnStillInProgress =
    message.role === "assistant" &&
    props.unsettledTurnId !== null &&
    message.runId === props.unsettledTurnId;
  const showAssistantMeta =
    message.role === "assistant" &&
    props.terminalAssistantMessageIds.has(message.id) &&
    !assistantTurnStillInProgress &&
    !message.streaming;
  if (renderedText.trim().length === 0 && attachments.length === 0) {
    return null;
  }

  const readAloudId = `${props.environmentId}:${props.threadId}:${message.id}`;
  const enterAnimated = isFreshTimestamp(message.createdAt);
  return (
    <Animated.View
      className={cn(
        showAssistantMeta && !(message.runId && props.failedRunIds.has(message.runId))
          ? "mb-5 px-1"
          : "mb-1 px-1",
        hasWideBlock && "w-full",
      )}
      {...(enterAnimated ? { entering: FadeIn.duration(220) } : {})}
    >
      {renderedText.trim().length > 0 ? (
        <MarkdownImageAvailableWidthContext value={props.markdownContentWidth}>
          <AssistantMarkdownContent
            markdown={renderedText}
            environmentId={props.environmentId}
            citationSource={{ threadId: props.threadId, messageId: message.id }}
            onCiteAssistantText={props.onCiteAssistantText}
            iconSubtleColor={iconSubtleColor}
            markdownStyles={styles}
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
      {showAssistantMeta ? (
        <View className="mt-1 flex-row items-center gap-1">
          <CopyTextButton
            accessibilityLabel={m(msg("Copy message"))}
            text={renderedText}
            onBeforeCopy={props.onCancelPendingWorkRowCopy}
            tintColor={iconSubtleColor}
            buttonSize={props.replyActionSize.button}
            iconSize={props.replyActionSize.icon}
          />
          <AssistantShareButton
            text={renderedText}
            iconColor={iconSubtleColor}
            buttonSize={props.replyActionSize.button}
            iconSize={props.replyActionSize.icon}
          />
          {message.projectedItem ? (
            <AssistantForkButton
              environmentId={props.environmentId}
              iconColor={iconSubtleColor}
              buttonSize={props.replyActionSize.button}
              iconSize={props.replyActionSize.icon}
              projectedItem={message.projectedItem}
              sourceTitle={props.threadTitle}
            />
          ) : null}
          <ReadAloudButton
            id={readAloudId}
            text={renderedText}
            buttonSize={props.replyActionSize.button}
            iconSize={props.replyActionSize.icon}
          />
          <Text className="font-t3-medium text-xs tabular-nums text-foreground-secondary">
            {props.formatMessageTime(message.updatedAt)}
          </Text>
        </View>
      ) : null}
    </Animated.View>
  );
}
