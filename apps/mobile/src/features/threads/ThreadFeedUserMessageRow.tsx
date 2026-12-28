import type { ReactNode } from "react";
import { CollapsibleUserMessageBody } from "./CollapsibleUserMessageBody";
import { msg } from "gt-react-native";
import { GuestBubbleTint, GuestMessageName } from "./guestMessageStyle";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveIncomingMessagePreview,
  resolveUserMessageDelivery,
  resolveUserMessagePresentation,
} from "@t3tools/client-runtime/user-message";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { hasThreadLinks } from "@t3tools/shared/threadLinks";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { writeComposerContextClipboard } from "../../lib/composerContextClipboard";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Image, Platform, Pressable, View } from "react-native";
import { composerImageGallery } from "../../lib/composerImageGallery";
import Animated, { FadeInDown } from "react-native-reanimated";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { type ThreadFeedRow } from "./pending-thread-feed";
import { resolveUserMessageIntentBadge } from "./userMessageIntentBadge";
import { IncomingMessageDisclosure } from "./incoming-message-disclosure";
import { MarkdownImageAvailableWidthContext } from "./ThreadMarkdownImage";
import { ThreadInlineFilePreview } from "./ThreadInlineFilePreview";
import { MessageAttachmentFile } from "./ThreadFeedAttachmentFile";
import { MessageAttachmentImage } from "./ThreadFeedAttachmentImage";
import { MessageAttachmentUnknown } from "./ThreadFeedAttachments";
import { isImageAttachment, isFileAttachment } from "./threadFeedAttachmentKinds";
import { AgentMessageFoldHeader, OpenSenderThreadButton } from "./ThreadFeedAttributedMessages";
import { UserMessageCopyButton } from "./ThreadFeedMessageActions";
import { UserMessageContent } from "./ThreadFeedUserMarkdown";
import { UserMessageMedia } from "./ThreadFeedUserMedia";
import { type ThreadFeedRowRenderProps } from "./threadFeedRowRenderProps";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  hasWideThreadMessageBlock,
  isFreshTimestamp,
  userMessageAttachments,
} from "./threadFeedUserMessagePresentation";

export const USER_BUBBLE_HORIZONTAL_PADDING = 3.5 * 3.5;

type MessageRow = Extract<ThreadFeedRow, { type: "message" }>;
type UserPresentation = ReturnType<typeof resolveUserMessagePresentation>;
type IncomingPreview = ReturnType<typeof resolveIncomingMessagePreview>;

export function renderUserMessage(
  entry: MessageRow,
  props: ThreadFeedRowRenderProps,
  presentation: UserPresentation,
) {
  const { message } = entry;
  const { m } = props;
  const enterAnimated = isFreshTimestamp(message.createdAt);
  const attachments = message.attachments ?? [];
  const incomingPreview = resolveIncomingMessagePreview(message);
  const foldRowId =
    presentation.attribution === "agent" && !incomingPreview.isIncoming
      ? `agent:${message.id}`
      : null;
  const foldExpanded = foldRowId !== null && (props.expandedWorkRows[foldRowId] ?? false);
  const bubbleBodyVisible = foldRowId === null || foldExpanded;
  // A linked environment's agent sent it from a thread there.
  const senderRef =
    message.linkedSender ??
    (message.senderThreadId ? scopeThreadRef(props.environmentId, message.senderThreadId) : null);
  const media = userMessageAttachments(entry, {
    presentation,
    attachments,
    incoming: incomingPreview.isIncoming,
    folded: foldRowId !== null,
  });
  const { hasBubble, mediaAttachments, pendingMedia } = media;
  const delivery = userMessageDeliveryBadge(entry, props);
  return (
    <Animated.View
      // A prompt sits close to its own response; the answer's margin separates turns.
      className={cn("items-end", props.userMessageGrouping.groupedWithNext ? "mb-1" : "mb-2")}
      {...(enterAnimated ? { entering: FadeInDown.duration(220) } : {})}
    >
      {presentation.attribution === "t3code" ? (
        <Text className="mb-1 pr-1 font-t3-medium text-2xs text-foreground-muted opacity-60">
          {m(msg("Sent by T3 Code"))}
        </Text>
      ) : null}
      {presentation.guestName !== undefined ? (
        <GuestMessageName name={presentation.guestName} />
      ) : null}
      {mediaAttachments.length + pendingMedia.length > 0 ? (
        <View
          className={hasBubble ? "mb-2" : undefined}
          style={{ width: props.duoColumns ? "85%" : props.userBubbleMaxWidth }}
        >
          <UserMessageMedia
            messageId={message.id}
            attachments={mediaAttachments}
            pendingAttachments={pendingMedia}
            environmentId={props.environmentId}
            maxWidth={props.userBubbleMaxWidth}
            onPressPreview={props.onPressPreview}
            onPlaybackStart={props.onPlaybackStart}
          />
        </View>
      ) : null}

      {media.fileCards ? renderFileCards(media.fileCards, media.pendingAttachments, props) : null}
      {hasBubble
        ? renderUserBubble(entry, props, presentation, {
            attachments,
            incomingPreview,
            foldRowId,
            foldExpanded,
            senderRef,
            bubbleBodyVisible,
            media,
          })
        : null}
      {bubbleBodyVisible
        ? renderUserFooter(
            entry,
            props,
            presentation,
            {
              foldRowId,
              senderRef,
              incomingPreview,
              renderedText: media.renderedText,
            },
            delivery?.badge ?? null,
          )
        : (delivery?.problem ?? null)}
    </Animated.View>
  );
}

type Fold = {
  readonly foldRowId: string | null;
  readonly senderRef: ScopedThreadRef | null;
  readonly incomingPreview: IncomingPreview;
};

function renderUserBubble(
  entry: MessageRow,
  props: ThreadFeedRowRenderProps,
  presentation: UserPresentation,
  bubble: Fold & {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly foldExpanded: boolean;
    readonly bubbleBodyVisible: boolean;
    readonly media: ReturnType<typeof userMessageAttachments>;
  },
) {
  const { message } = entry;
  const { iconSubtleColor, userBubbleColor, markdownStyles } = props;
  const {
    attachments,
    foldRowId,
    foldExpanded,
    senderRef,
    bubbleBodyVisible,
    incomingPreview,
    media,
  } = bubble;
  const { renderedText, voiceOnly } = media;
  const hasWideBlock = hasWideThreadMessageBlock(renderedText, Platform.OS);
  const styles = incomingPreview.isIncoming ? markdownStyles.assistant : markdownStyles.user;
  const hasReviewCommentContext = presentation.text.includes("<review_comment");
  const resolvedUserBubbleMaxWidth = props.duoColumns ? "85%" : props.userBubbleMaxWidth;
  const messageAttachments = renderBubbleAttachments(entry, props, media);
  const bubbleContentMaxWidth = props.userBubbleMaxWidth - USER_BUBBLE_HORIZONTAL_PADDING * 2;
  const messageContent = (
    <>
      {renderedText.trim().length > 0 ? (
        <MarkdownImageAvailableWidthContext value={bubbleContentMaxWidth}>
          <CollapsibleUserMessageBody
            foldKey={
              // Linked titles can change the line count without updating the message.
              hasThreadLinks(renderedText)
                ? null
                : `${props.environmentId}\0${message.id}\0${message.updatedAt}\0${renderedText.length}\0${message.context?.records.length ?? 0}`
            }
            availableWidth={bubbleContentMaxWidth}
            typographyKey={`${props.workRowSizing.textSizeKey}:${styles.nativeTextStyle.fontFamily ?? ""}:${styles.nativeTextStyle.monoFontFamily}`}
            collapsible={foldRowId === null && !incomingPreview.isIncoming}
            expanded={props.expandedWorkRows[`message:${message.id}`] ?? false}
            onToggle={() => props.onToggleUserMessage(`message:${message.id}`, entry.id)}
            bubbleColor={userBubbleColor}
          >
            <UserMessageContent
              text={renderedText}
              environmentId={props.environmentId}
              context={message.context}
              markdownStyles={styles}
              reviewCommentColors={props.reviewCommentColors}
              skills={props.skills}
              linkHandlers={props.markdownLinkHandlers}
              renderImage={props.renderMarkdownImage}
              onCancelPendingWorkRowCopy={props.onCancelPendingWorkRowCopy}
              reply={message.projectedItem}
            />
          </CollapsibleUserMessageBody>
        </MarkdownImageAvailableWidthContext>
      ) : null}
    </>
  );
  return (
    <View
      className={cn(
        "min-w-0",
        incomingPreview.isIncoming ? "rounded-xl bg-subtle" : "rounded-[20px]",
      )}
      style={{
        backgroundColor: voiceOnly || incomingPreview.isIncoming ? undefined : userBubbleColor,
        maxWidth: props.duoColumns ? "85%" : props.userBubbleMaxWidth,
        ...(incomingPreview.isIncoming
          ? { width: resolvedUserBubbleMaxWidth }
          : !bubbleBodyVisible
            ? null
            : hasReviewCommentContext
              ? { width: props.reviewCommentBubbleWidth }
              : hasWideBlock || foldExpanded
                ? { width: resolvedUserBubbleMaxWidth }
                : null),
      }}
    >
      {presentation.attribution === "guest" ? <GuestBubbleTint /> : null}
      {foldRowId !== null ? (
        <AgentMessageFoldHeader
          environmentId={senderRef?.environmentId ?? props.environmentId}
          senderThreadId={senderRef?.threadId}
          {...(message.linkedSender ? { senderTitle: message.linkedSender.title } : {})}
          summary={composerFileLinksToPlainText(
            replaceComposerContextReferences(renderedText, (ref) => ref.label)
              .split(/\r?\n/)
              .find((line) => line.trim().length > 0)
              ?.trim() ?? "",
          ).trim()}
          expanded={foldExpanded}
          onToggle={() => props.onToggleWorkRow(foldRowId, entry.id)}
          iconSubtleColor={iconSubtleColor}
        />
      ) : null}
      {bubbleBodyVisible ? (
        <View
          className={
            voiceOnly ? "gap-2" : cn("gap-2 px-3.5 pb-2.5", foldRowId === null && "pt-2.5")
          }
        >
          {incomingPreview.isIncoming ? (
            <IncomingMessageDisclosure
              key={message.id}
              preview={incomingPreview}
              attachmentCount={attachments.length}
              attachments={messageAttachments}
            >
              {messageContent}
            </IncomingMessageDisclosure>
          ) : (
            <>
              {messageAttachments}
              {messageContent}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function userMessageDeliveryBadge(entry: MessageRow, props: ThreadFeedRowRenderProps) {
  const { message } = entry;
  const intentBadge = resolveUserMessageIntentBadge(
    message.inputIntent,
    resolveUserMessageDelivery({
      intent: message.inputIntent,
      status: message.projectedItem?.item.status,
      continuesSteer: props.userMessageGrouping.continuesSteer,
    }),
    props.m,
  );
  if (!intentBadge) return null;
  const badge = (
    <View
      accessible
      accessibilityLabel={intentBadge.accessibilityLabel}
      className="flex-row items-center gap-1"
    >
      {intentBadge.label ? (
        <SymbolView name="arrow.uturn.forward" size={12} tintColor={props.iconSubtleColor} />
      ) : null}
      <Text className="font-t3-medium text-xs text-foreground-secondary">
        {intentBadge.label}
        {intentBadge.problemLabel ? (
          <>
            {intentBadge.label ? " · " : null}
            <Text className="font-t3-medium text-xs text-danger-foreground">
              {intentBadge.problemLabel}
            </Text>
          </>
        ) : null}
      </Text>
    </View>
  );
  return {
    badge,
    problem: intentBadge.problemLabel ? (
      <View className="mt-1 flex-row justify-end pr-0.5">{badge}</View>
    ) : null,
  };
}

function renderUserFooter(
  entry: MessageRow,
  props: ThreadFeedRowRenderProps,
  presentation: UserPresentation,
  fold: Fold & { readonly renderedText: string },
  deliveryBadge: ReactNode,
) {
  const { message } = entry;
  const { foldRowId, senderRef, incomingPreview, renderedText } = fold;
  const { iconSubtleColor, m } = props;
  return (
    <View className="mt-1 flex-row items-center justify-end gap-1 pr-0.5">
      {foldRowId !== null && senderRef ? (
        <OpenSenderThreadButton
          environmentId={senderRef.environmentId}
          senderThreadId={senderRef.threadId}
          linked={message.linkedSender !== undefined}
        />
      ) : null}
      {deliveryBadge}
      {deliveryBadge ? (
        <Text
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no"
          className="font-t3-medium text-xs text-foreground-secondary"
        >
          ·
        </Text>
      ) : null}
      <Text className="font-t3-medium text-xs tabular-nums text-foreground-secondary">
        {entry.pendingMessage && !entry.acknowledged && entry.id !== props.pendingFoldMessageId
          ? m(msg({ context: "message not yet sent" })`Pending`)
          : props.formatMessageTime(message.createdAt)}
      </Text>
      {props.onEditPendingMessage !== null &&
      entry.pendingMessage &&
      !entry.acknowledged &&
      !entry.pendingMessage.creation &&
      entry.pendingMessage.messageId !== props.dispatchingMessageId ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(msg("Edit pending message"))}
          hitSlop={8}
          className="size-7 items-center justify-center"
          onPress={() => {
            if (entry.pendingMessage && props.onEditPendingMessage) {
              props.onEditPendingMessage(entry.pendingMessage);
            }
          }}
        >
          <SymbolView name="pencil" size={14} tintColor={iconSubtleColor} />
        </Pressable>
      ) : null}
      {renderedText.trim().length > 0 ? (
        <UserMessageCopyButton
          onBeforeCopy={props.onCancelPendingWorkRowCopy}
          accessibilityLabel={
            incomingPreview.isIncoming ? m(msg("Copy original message")) : m(msg("Copy message"))
          }
          text={incomingPreview.isIncoming ? presentation.text : renderedText}
          onCopy={
            message.context && presentation.attribution !== "guest"
              ? () =>
                  writeComposerContextClipboard(message.text, {
                    version: 1,
                    source: { environmentId: props.environmentId, messageId: message.id },
                    records: message.context!.records,
                  })
              : undefined
          }
          tintColor={iconSubtleColor}
        />
      ) : null}
    </View>
  );
}

function renderBubbleAttachments(
  entry: MessageRow,
  props: ThreadFeedRowRenderProps,
  {
    pendingBubbleAttachments,
    visibleAttachments,
    inlineAttachmentIds,
  }: ReturnType<typeof userMessageAttachments>,
) {
  const { m } = props;
  return (
    <>
      {pendingBubbleAttachments.map((attachment) =>
        attachment.type === "image" && attachment.uploadedAttachmentId ? (
          <MessageAttachmentImage
            key={attachment.id}
            environmentId={props.environmentId}
            attachmentId={attachment.uploadedAttachmentId}
            name={attachment.name}
            mimeType={attachment.mimeType}
            className="h-[140px] w-[180px] rounded-[14px]"
            onPressPreview={props.onPressPreview}
          />
        ) : attachment.type === "image" ? (
          <Pressable
            key={attachment.id}
            accessibilityRole="imagebutton"
            accessibilityLabel={m(msg`Open ${{ name: attachment.name }}`)}
            onPress={() => {
              const source = composerImageGallery([attachment])[0];
              if (source)
                props.onPressPreview({
                  ...source,
                  gallery: composerImageGallery(
                    entry.pendingMessage?.attachments ?? [],
                    props.environmentId,
                  ),
                });
            }}
          >
            <Image
              source={{ uri: attachment.previewUri }}
              style={{ width: 180, height: 140, borderRadius: 14 }}
            />
          </Pressable>
        ) : attachment.type === "file" && voiceMessageDuration(attachment) !== null ? (
          <ThreadInlineFilePreview
            key={attachment.id}
            source={{ kind: "document", attachment }}
            voiceDuration={voiceMessageDuration(attachment)}
            onPlaybackStart={props.onPlaybackStart}
          />
        ) : (
          <MessageAttachmentUnknown key={attachment.id} name={attachment.name} />
        ),
      )}
      {/* An empty container still takes a gap, which pads every attachment-free bubble. */}
      {visibleAttachments.length > 0 ? (
        <View className={inlineAttachmentIds.size ? "flex-row flex-wrap gap-2" : "gap-2"}>
          {visibleAttachments.map((attachment) => {
            return isImageAttachment(attachment) ? (
              <MessageAttachmentImage
                key={attachment.id}
                environmentId={props.environmentId}
                attachmentId={attachment.id}
                name={attachment.name}
                mimeType={attachment.mimeType}
                className={
                  inlineAttachmentIds.size
                    ? "h-24 w-24 rounded-[14px] bg-user-bubble-foreground/15"
                    : "aspect-[1.3] w-full rounded-[14px] bg-user-bubble-foreground/15"
                }
                onPressPreview={props.onPressPreview}
              />
            ) : isFileAttachment(attachment) ? (
              <MessageAttachmentFile
                key={attachment.id}
                environmentId={props.environmentId}
                attachment={attachment}
                onPressPreview={props.onPressPreview}
                onPlaybackStart={props.onPlaybackStart}
              />
            ) : (
              <MessageAttachmentUnknown key={attachment.id} name={attachment.name} />
            );
          })}
        </View>
      ) : null}
    </>
  );
}

function renderFileCards(
  fileCards: NonNullable<ReturnType<typeof userMessageAttachments>["fileCards"]>,
  pendingAttachments: ReturnType<typeof userMessageAttachments>["pendingAttachments"],
  props: ThreadFeedRowRenderProps,
) {
  return (
    <View
      className="items-end"
      style={{ maxWidth: props.duoColumns ? "85%" : props.userBubbleMaxWidth }}
    >
      {fileCards.map((file) => {
        const pendingFile = pendingAttachments.find((attachment) => attachment.id === file.id);
        return (
          <MessageAttachmentFile
            key={file.id}
            environmentId={props.environmentId}
            attachment={
              pendingFile?.uploadedAttachmentId
                ? { ...file, id: pendingFile.uploadedAttachmentId }
                : file
            }
            available={pendingFile === undefined || pendingFile.uploadedAttachmentId !== undefined}
            onPressPreview={props.onPressPreview}
            onPlaybackStart={props.onPlaybackStart}
            standaloneFile
          />
        );
      })}
    </View>
  );
}
