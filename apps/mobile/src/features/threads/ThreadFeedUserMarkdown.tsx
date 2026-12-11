import { useGT, useMessages } from "gt-react-native";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import * as Dialog from "../../components/ui/Dialog";
import {
  enrichedContextLinkCustomization,
  withChipIcon,
} from "../../native/useEnrichedLinkVariants";
import * as Haptics from "expo-haptics";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type OrchestrationMessageContext, type EnvironmentId } from "@t3tools/contracts";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { hasThreadLinks } from "@t3tools/shared/threadLinks";
import {
  parseComposerContextHref,
  replaceComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import { ComposerContextSheet } from "../../components/ComposerContextSheet";
import { writeComposerContextClipboard } from "../../lib/composerContextClipboard";
import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { View } from "react-native";
import {
  SelectableMarkdownText,
  type MarkdownImageRenderer,
  type SelectableMarkdownSkill,
} from "../../native/SelectableMarkdownText";
import {
  parseReviewCommentMessageSegments,
  reviewCommentChipLabel,
} from "../review/reviewCommentSelection";
import { ReviewCommentCard, type ReviewCommentColors } from "../review/ReviewCommentCard";
import { useLiveThreadLinkLabels, useThreadChipIcons } from "../../state/entities";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useModelMentions } from "../../state/model-mentions";
import { composerDocumentAttachmentRecord } from "../../lib/composerContext";
import { useOpenThreadLink } from "./useOpenThreadLink";
import { linkedThreadEnvironmentIds } from "./ThreadFeedAssistantMarkdown";
import { type MarkdownLinkHandlers } from "./threadFeedMarkdownTypes";
import { type MarkdownStyleSet } from "./useThreadFeedMarkdownStyles";

type UserMessageContentProps = {
  readonly text: string;
  readonly environmentId: EnvironmentId;
  readonly context?: OrchestrationMessageContext;
  readonly markdownStyles: MarkdownStyleSet;
  readonly reviewCommentColors: ReviewCommentColors;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly linkHandlers: MarkdownLinkHandlers;
  readonly renderImage: MarkdownImageRenderer;
  readonly onCancelPendingWorkRowCopy: () => void;
};

export function UserMessageContent(props: UserMessageContentProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const [selected, setSelected] = useState<{ contextId: string; label: string } | null>(null);
  const navigation = useNavigation();
  const openThreadLink = useOpenThreadLink(props.environmentId);
  const { selectedThread } = useThreadSelection();
  const liveText = useLiveThreadLinkLabels(
    props.text,
    props.environmentId,
    useLinkedEnvironments(
      hasThreadLinks(props.text) ? props.environmentId : null,
      linkedThreadEnvironmentIds(props.text, props.environmentId),
    ),
  );
  const threadIcons = useThreadChipIcons(props.environmentId, liveText, props.context?.records);
  const displayLabel = (label: string, contextId: string) => {
    const record = props.context?.records.find((item) => item.contextId === contextId);
    return record?.kind === "review-comment" && "rangeLabel" in record
      ? reviewCommentChipLabel(label, record.rangeLabel, messages)
      : label;
  };
  const text = replaceComposerContextReferences(liveText, (ref) => {
    const available = props.context?.records.some((record) => record.contextId === ref.contextId);
    const label = available
      ? displayLabel(ref.label, ref.contextId)
      : gt`${{ label: ref.label }} (unavailable)`;
    return `[${label}](t3-context://v1/${ref.kind}/${ref.contextId})`;
  });
  const onLinkPress = (href: string) => {
    const reference = parseComposerContextHref(href);
    if (!reference) return props.linkHandlers.onLinkPress?.(href);
    const record = props.context?.records.find(
      (record) => record.contextId === reference.contextId,
    );
    if (record?.kind === "mention" && "path" in record) {
      props.linkHandlers.onLinkPress?.(record.path);
      return;
    }
    if (record?.kind === "thread" && "threadId" in record) {
      openThreadLink(scopeThreadRef(record.environmentId, record.threadId));
      return;
    }
    const document = composerDocumentAttachmentRecord(record);
    if (document) {
      navigation.navigate("ThreadAttachment", {
        environmentId: String(props.environmentId),
        ...(selectedThread ? { threadId: String(selectedThread.id) } : {}),
        attachmentId: document.attachmentId,
        name: document.name,
        mimeType: document.mimeType,
        sizeBytes: String(document.sizeBytes),
      });
      return;
    }
    setSelected({
      contextId: reference.contextId,
      label: record ? displayLabel(record.label, record.contextId) : gt`Context unavailable`,
    });
  };
  return (
    <>
      <UserMessageMarkdownContent
        {...props}
        text={text}
        linkHandlers={{
          ...props.linkHandlers,
          onLinkPress,
          fileContextMenu: (href) => {
            const reference = parseComposerContextHref(href);
            if (!reference) return props.linkHandlers.fileContextMenu(href);
            const record = props.context?.records.find(
              (item) => item.contextId === reference.contextId,
            );
            return {
              title: record?.label ?? gt`Context unavailable`,
              actions: [
                { id: "open-context", title: gt`Open context` },
                { id: "copy-context", title: gt`Copy context`, disabled: !record },
              ],
            };
          },
          onFileContextMenuAction: (href, actionId) => {
            const reference = parseComposerContextHref(href);
            if (!reference) return props.linkHandlers.onFileContextMenuAction(href, actionId);
            if (actionId === "open-context") return onLinkPress(href);
            const record = props.context?.records.find(
              (item) => item.contextId === reference.contextId,
            );
            if (actionId === "copy-context" && record) {
              props.onCancelPendingWorkRowCopy();
              void writeComposerContextClipboard(
                formatComposerContextReference({
                  ...reference,
                  label: record.label,
                }),
                {
                  version: 1,
                  source: { environmentId: props.environmentId },
                  records: [record],
                },
              )
                .then(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success))
                .catch(() => {
                  Dialog.alert(gt`Could not copy context`, gt`Try copying this context again.`);
                });
            }
          },
          linkCustomization: (href) =>
            withChipIcon(
              enrichedContextLinkCustomization(
                href,
                props.context?.records ?? [],
                messages,
                locale,
              ) ?? props.linkHandlers.linkCustomization?.(href),
              threadIcons.get(href),
            ),
        }}
      />
      {selected ? (
        <ComposerContextSheet
          label={selected.label}
          environmentId={props.environmentId}
          records={props.context?.records}
          record={props.context?.records.find((record) => record.contextId === selected.contextId)}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </>
  );
}

function UserMessageMarkdownContent(props: UserMessageContentProps) {
  const text = props.text;
  const models = useModelMentions(props.environmentId, text);
  const messages = useMessages();
  const segments = parseReviewCommentMessageSegments(text, messages);
  const hasReviewComment = segments.some((segment) => segment.kind === "review-comment");
  const contextClipboardFragment = props.context
    ? (encodeComposerContextFragment({
        version: 1,
        source: { environmentId: props.environmentId },
        records: props.context.records,
      }) ?? undefined)
    : undefined;
  if (!hasReviewComment) {
    return (
      <SelectableMarkdownText
        markdown={text}
        userMessage
        contextClipboardFragment={contextClipboardFragment}
        skills={props.skills}
        models={models}
        textStyle={props.markdownStyles.nativeTextStyle}
        preserveSoftBreaks
        {...props.linkHandlers}
        renderImage={props.renderImage}
      />
    );
  }

  return (
    <View className="w-full gap-2">
      {segments.map((segment) => {
        if (segment.kind === "review-comment") {
          return (
            <ReviewCommentCard
              key={segment.comment.id}
              comment={segment.comment}
              colors={props.reviewCommentColors}
            />
          );
        }

        const text = segment.text.trim();
        if (text.length === 0) {
          return null;
        }

        return (
          <SelectableMarkdownText
            key={segment.id}
            markdown={text}
            userMessage
            contextClipboardFragment={contextClipboardFragment}
            skills={props.skills}
            models={models}
            textStyle={props.markdownStyles.nativeTextStyle}
            preserveSoftBreaks
            {...props.linkHandlers}
            renderImage={props.renderImage}
          />
        );
      })}
    </View>
  );
}
