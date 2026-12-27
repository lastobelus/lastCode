import {
  linkPastedSecretReferences,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import { useGT, useMessages } from "gt-react-native";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import * as Dialog from "../../components/ui/Dialog";
import {
  enrichedContextLinkCustomization,
  withChipIcon,
} from "../../native/useEnrichedLinkVariants";
import * as Haptics from "expo-haptics";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { fileQuotePreview, splitUserMessageFileQuotes } from "@t3tools/client-runtime/user-message";
import type {
  OrchestrationMessageContext,
  ReviewCommentContextRecord,
} from "@t3tools/contracts/composerContext";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
import { Pressable, Text as RNText, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { resolveHighlightLanguage } from "../../lib/highlightLanguage";
import { highlightCode, withTokenStarts } from "../../lib/highlights";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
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
import { useLiveThreadLinkLabels } from "../../state/entities";
import { useThreadChipIcons } from "./useThreadChipIcons";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useModelMentions } from "../../state/model-mentions";
import { composerDocumentAttachmentRecord } from "../../lib/composerContext";
import { useOpenThreadLink } from "./useOpenThreadLink";
import { linkedThreadEnvironmentIds, useFileLinkCheckpoints } from "./ThreadFeedAssistantMarkdown";
import type { MarkdownLinkHandlers, MarkdownLinkReply } from "./threadFeedMarkdownTypes";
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
  readonly reply?: MarkdownLinkReply;
};

function FileQuotePreview({ record }: { readonly record: ReviewCommentContextRecord }) {
  const { themeAppearance } = useAppearancePreferences();
  const { lines, code } = fileQuotePreview(record);
  const language = resolveHighlightLanguage({ path: record.filePath });
  const tokens =
    code && language !== "text"
      ? withTokenStarts(highlightCode(code, language, themeAppearance))
      : null;
  return (
    <View className="flex-row gap-3">
      <Text className="text-right font-mono text-xs text-user-bubble-foreground/55">
        {lines.map((line) => line.number).join("\n")}
      </Text>
      <View className="min-w-0 shrink">
        {lines.map((line, index) => (
          <Text
            key={line.number}
            className="font-mono text-xs text-user-bubble-foreground-muted"
            numberOfLines={1}
          >
            {tokens?.[index]?.map(({ token, start }) => (
              <RNText key={start} style={token.color ? { color: token.color } : undefined}>
                {token.content}
              </RNText>
            )) ?? line.text}
          </Text>
        ))}
      </View>
    </View>
  );
}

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
  const checkpoints = useFileLinkCheckpoints(props.text, props.linkHandlers, props.reply);
  const displayLabel = (label: string, contextId: string) => {
    const record = props.context?.records.find((item) => item.contextId === contextId);
    return record?.kind === "review-comment" && "rangeLabel" in record
      ? reviewCommentChipLabel(label, record.rangeLabel, messages)
      : label;
  };
  const body = splitUserMessageFileQuotes(liveText, props.context?.records);
  const { text, secrets } = linkPastedSecretReferences(
    replaceComposerContextReferences(body.text, (ref) => {
      const available = props.context?.records.some((record) => record.contextId === ref.contextId);
      const label = available
        ? displayLabel(ref.label, ref.contextId)
        : gt`${{ label: ref.label }} (unavailable)`;
      return `[${label}](t3-context://v1/${ref.kind}/${ref.contextId})`;
    }),
  );
  const onLinkPress = (href: string) => {
    const reference = parseComposerContextHref(href);
    if (!reference) return props.linkHandlers.onLinkPress(href, props.reply);
    if (reference.kind === "secret") {
      const secret = secrets[Number(reference.contextId)];
      if (secret)
        Dialog.alert(secret.name, secretRequestPrivacyNote({ delivery: "file" }, messages));
      return;
    }
    const record = props.context?.records.find(
      (record) => record.contextId === reference.contextId,
    );
    if (record?.kind === "mention" && "path" in record) {
      props.linkHandlers.onLinkPress(record.path, props.reply);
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
            if (!reference)
              return props.linkHandlers.fileContextMenu(href, checkpoints, props.reply);
            if (reference.kind === "secret") return undefined;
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
            if (!reference)
              return props.linkHandlers.onFileContextMenuAction(href, actionId, props.reply);
            if (reference.kind === "secret") return;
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
      {body.quotes.map(({ record, start }, index) => {
        const label = displayLabel(record.label, record.contextId);
        return (
          <Pressable
            key={start}
            accessibilityRole="button"
            accessibilityLabel={label}
            onPress={() => setSelected({ contextId: record.contextId, label })}
            className={cn(
              "min-w-0 rounded-lg bg-user-bubble-foreground/10 px-2.5 py-1.5",
              (text || index > 0) && "mt-2.5",
            )}
          >
            <Text className="text-xs font-t3-medium text-user-bubble-foreground" numberOfLines={1}>
              {label}
            </Text>
            <FileQuotePreview record={record} />
          </Pressable>
        );
      })}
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
  if (!text) return null;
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
