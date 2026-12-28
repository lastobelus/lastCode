import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { ReadAloudMarkdownText } from "../read-aloud/ReadAloudMarkdownText";
import { useGT, useMessages } from "gt-react-native";
import { Sheet } from "../../components/ui/Sheet";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { collectMobileAssistantTextSelectors } from "../../lib/assistantCitationSelection";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { withChipIcon } from "../../native/useEnrichedLinkVariants";
import * as Haptics from "expo-haptics";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { hasThreadLinks, threadLinkRefs } from "@t3tools/shared/threadLinks";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { codexArtifactTemplatePresentationLabel } from "@t3tools/shared/codexArtifactTemplatesCopy";
import {
  renderCodexInlineDirectivesAsMarkdown,
  splitCodexArtifactTemplateMarkdown,
} from "@t3tools/shared/codexMarkdownDirectives";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { textDirection } from "@t3tools/shared/textDirection";
import { memo, useMemo, useState, type ReactNode } from "react";
import { type ColorValue, Pressable, ScrollView, View } from "react-native";
import { useFilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { splitMarkdownDetails } from "../../lib/markdownDetails";
import { markdownReferenceDefinitions, withReferenceDefinitions } from "../../lib/markdownDocument";
import {
  SelectableMarkdownText,
  type MarkdownImageRenderer,
  type SelectableMarkdownSkill,
} from "../../native/SelectableMarkdownText";
import { AppText as Text } from "../../components/ui/AppText";
import { ThreadDisclosureChevron } from "./thread-work-log";
import { useLiveThreadLinkLabels } from "../../state/entities";
import { useThreadChipIcons } from "./useThreadChipIcons";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useModelMentions } from "../../state/model-mentions";
import { type MarkdownLinkReply, type MarkdownLinkHandlers } from "./threadFeedMarkdownTypes";
import { type MarkdownStyleSet } from "./useThreadFeedMarkdownStyles";

export const linkedThreadEnvironmentIds = (markdown: string, environmentId: EnvironmentId) =>
  hasThreadLinks(markdown)
    ? threadLinkRefs(markdown, environmentId).map((ref) => ref.environmentId)
    : [];

const ARTIFACT_TEMPLATE_SYMBOL_BY_KIND: Record<
  CodexArtifactTemplate["artifactKind"],
  AppSymbolName
> = {
  document: "doc.text",
  presentation: "chart.bar.xaxis",
  spreadsheet: "chart.bar.xaxis",
  site: "safari",
  "google-docs": "doc.text",
  "google-slides": "chart.bar.xaxis",
  "google-sheets": "chart.bar.xaxis",
  image: "camera",
  email: "text.bubble",
  slack: "text.bubble",
};

function ArtifactTemplateCard(props: {
  readonly template: CodexArtifactTemplate;
  readonly onUse?: ((template: CodexArtifactTemplate) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const direction = textDirection(props.template.displayName);
  return (
    <View
      className="my-2 min-w-0 flex-row items-center gap-3 rounded-2xl border border-border bg-card px-3 py-3"
      style={direction ? { direction } : undefined}
    >
      <View className="h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-subtle">
        <SymbolView
          name={ARTIFACT_TEMPLATE_SYMBOL_BY_KIND[props.template.artifactKind]}
          size={20}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </View>
      <View className="min-w-0 flex-1">
        <Text className="font-t3-bold text-sm text-foreground" numberOfLines={1}>
          {props.template.displayName}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {codexArtifactTemplatePresentationLabel(props.template.artifactKind, messages)}
        </Text>
      </View>
      {props.onUse ? (
        <Button
          label={gt`Use template`}
          tone="secondary"
          accessibilityLabel={gt`Use ${{ name: props.template.displayName }} template`}
          onPress={() => props.onUse?.(props.template)}
        />
      ) : null}
    </View>
  );
}

const NO_CHECKPOINT_SUMMARIES_ATOM = Atom.make<ReadonlyArray<ThreadCheckpointSummary>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:thread-feed:checkpoint-summaries:null"),
);

/**
 * A turn's checkpoint lands after the message that names its file; iOS builds link menus on
 * render, so Open diff follows it here. Only text that can hold a file link (inline, reference
 * or code) subscribes; other text gets undefined and the menu reads the checkpoints itself.
 */
export function useFileLinkCheckpoints(
  markdown: string,
  linkHandlers: MarkdownLinkHandlers,
  reply: MarkdownLinkReply | undefined,
) {
  const atom =
    /\]\(|\]:|`/.test(markdown) && linkHandlers.checkpointSummariesAtom
      ? linkHandlers.checkpointSummariesAtom(reply)
      : null;
  const checkpoints = useAtomValue(atom ?? NO_CHECKPOINT_SUMMARIES_ATOM);
  return atom === null ? undefined : checkpoints;
}

export const AssistantMarkdownContent = memo(function AssistantMarkdownContent(props: {
  readonly markdown: string;
  readonly readAloudId?: string | undefined;
  readonly readAloudReadable?: boolean;
  readonly environmentId: EnvironmentId;
  readonly onCopyThought?: (() => void) | undefined;
  readonly citationSource?: Pick<AssistantCitation, "threadId" | "messageId">;
  readonly onCiteAssistantText?: (citation: AssistantCitation) => void;
  readonly markdownStyles: MarkdownStyleSet;
  readonly iconSubtleColor: ColorValue;
  readonly linkHandlers: MarkdownLinkHandlers;
  readonly reply?: MarkdownLinkReply | undefined;
  readonly onUseArtifactTemplate?: ((template: CodexArtifactTemplate) => void) | undefined;
  readonly renderImage: MarkdownImageRenderer;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill> | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const liveMarkdown = useLiveThreadLinkLabels(
    props.markdown,
    props.environmentId,
    useLinkedEnvironments(
      hasThreadLinks(props.markdown) ? props.environmentId : null,
      linkedThreadEnvironmentIds(props.markdown, props.environmentId),
    ),
  );
  const [quoteSelection, setQuoteSelection] = useState<{
    markdown: string;
    selectors: ReturnType<typeof collectMobileAssistantTextSelectors>;
  } | null>(null);
  if (quoteSelection !== null && quoteSelection.markdown !== liveMarkdown) setQuoteSelection(null);
  const quoteChoices = quoteSelection?.selectors ?? [];
  const cite = ({ selector }: (typeof quoteChoices)[number]) => {
    if (!props.citationSource || !props.onCiteAssistantText) return;
    setQuoteSelection(null);
    props.onCiteAssistantText({
      version: 1,
      environmentId: props.environmentId,
      ...props.citationSource,
      ...selector,
    });
  };
  const models = useModelMentions(props.environmentId, props.markdown);
  const threadIcons = useThreadChipIcons(props.environmentId, liveMarkdown);
  const withGallery = useFilePreviewGallery();
  const checkpoints = useFileLinkCheckpoints(props.markdown, props.linkHandlers, props.reply);
  const onImagePress = props.linkHandlers.onImagePress;
  const linkHandlers: MarkdownLinkHandlers = {
    ...props.linkHandlers,
    fileContextMenu: (href) => props.linkHandlers.fileContextMenu(href, checkpoints, props.reply),
    ...(onImagePress ? { onImagePress: (href: string) => onImagePress(href, withGallery) } : {}),
    onLinkPress: (href) => props.linkHandlers.onLinkPress(href, props.reply),
    onFileContextMenuAction: (href, actionId) =>
      props.linkHandlers.onFileContextMenuAction(href, actionId, props.reply),
    linkCustomization: (href) =>
      withChipIcon(props.linkHandlers.linkCustomization?.(href), threadIcons.get(href)),
  };

  return (
    <>
      <AssistantMarkdownBlocks
        markdown={liveMarkdown}
        onCopyThought={props.onCopyThought}
        onCiteText={
          props.onCiteAssistantText && props.citationSource
            ? (text, path) => {
                if (!text.trim()) return;
                if (text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
                  Dialog.alert(
                    gt`Quote is too long`,
                    gt`Select up to ${{ max: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString(locale) }} characters to cite.`,
                  );
                  return;
                }
                const selectors = collectMobileAssistantTextSelectors(liveMarkdown, path, text, m);
                if (selectors.length === 0) {
                  Dialog.alert(
                    gt`Unable to locate quote`,
                    gt`Select more surrounding text to cite its source accurately.`,
                  );
                  return;
                }
                if (selectors.length === 1) cite(selectors[0]!);
                else setQuoteSelection({ markdown: liveMarkdown, selectors });
              }
            : undefined
        }
        markdownStyles={props.markdownStyles}
        iconSubtleColor={props.iconSubtleColor}
        linkHandlers={linkHandlers}
        onUseArtifactTemplate={props.onUseArtifactTemplate}
        renderImage={props.renderImage}
        skills={props.skills}
        models={models}
        readAloud={
          props.readAloudId
            ? {
                id: props.readAloudId,
                markdown: props.markdown,
                readable: props.readAloudReadable ?? false,
              }
            : undefined
        }
      />
      {quoteChoices.length > 0 && props.onCiteAssistantText ? (
        <Sheet title={gt`Choose quote source`} onClose={() => setQuoteSelection(null)}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ padding: 20 }}
          >
            <ListSection
              title={gt`This text appears more than once. Choose the passage you selected.`}
            >
              {quoteChoices.map((choice) => (
                <ListActionRow
                  key={choice.selector.start}
                  label={gt`Occurrence ${{ index: choice.index + 1 }} of ${{ count: choice.count }}`}
                  description={`${choice.selector.prefix}${choice.selector.text}${choice.selector.suffix}`}
                  onPress={() => cite(choice)}
                />
              ))}
            </ListSection>
          </ScrollView>
        </Sheet>
      ) : null}
    </>
  );
});

// Folds split first, so an artifact card inside a fold stays inside it.

function AssistantMarkdownBlocks(props: {
  readonly markdown: string;
  readonly citationPath?: string;
  readonly onCiteText?: (text: string, path: string) => void;
  readonly onCopyThought?: (() => void) | undefined;
  /** The reply's reference definitions, passed down by the enclosing fold. */
  readonly definitions?: ReadonlyArray<string> | undefined;
  readonly markdownStyles: MarkdownStyleSet;
  readonly iconSubtleColor: ColorValue;
  readonly linkHandlers: MarkdownLinkHandlers;
  readonly onUseArtifactTemplate?: ((template: CodexArtifactTemplate) => void) | undefined;
  readonly renderImage: MarkdownImageRenderer;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill> | undefined;
  readonly models: ReturnType<typeof useModelMentions>;
  readonly readAloud?:
    | { readonly id: string; readonly markdown: string; readonly readable: boolean }
    | undefined;
}) {
  const m = useMessages();
  const { blocks, definitions } = useMemo(() => {
    const blocks = splitMarkdownDetails(props.markdown, m).map((block) =>
      block.kind === "details"
        ? block
        : { ...block, segments: splitCodexArtifactTemplateMarkdown(block.markdown) },
    );
    const [first] = blocks;
    // A reply rendered as one document resolves its own references; skip the extra parse.
    const whole = blocks.length === 1 && first?.kind === "markdown" && first.segments.length === 1;
    return {
      blocks,
      definitions: props.definitions ?? (whole ? [] : markdownReferenceDefinitions(props.markdown)),
    };
  }, [m, props.markdown, props.definitions]);
  return blocks.map((block, blockIndex) => {
    if (block.kind === "details") {
      return (
        <MarkdownDetailsFold
          key={`details:${block.sourceOffset}`}
          summary={block.summary}
          initiallyOpen={block.open}
          iconSubtleColor={props.iconSubtleColor}
        >
          <AssistantMarkdownBlocks
            {...props}
            markdown={block.body}
            definitions={definitions}
            citationPath={`${props.citationPath ?? ""}${blockIndex}/`}
          />
        </MarkdownDetailsFold>
      );
    }
    return block.segments.map((segment, segmentIndex) => {
      const offset = block.sourceOffset + segment.sourceOffset;
      if (segment.kind === "artifact-template") {
        return (
          <ArtifactTemplateCard
            key={`artifact-template:${offset}`}
            template={segment.template}
            onUse={props.onUseArtifactTemplate}
          />
        );
      }
      if (segment.markdown.trim().length === 0) return null;
      const markdownProps = {
        markdown: renderCodexInlineDirectivesAsMarkdown(
          withReferenceDefinitions(segment.markdown, definitions),
        ),
        skills: props.skills,
        models: props.models,
        textStyle: props.markdownStyles.nativeTextStyle,
        onCopyThought: props.onCopyThought,
        onCiteText: props.onCiteText
          ? (text: string) =>
              props.onCiteText?.(text, `${props.citationPath ?? ""}${blockIndex}:${segmentIndex}`)
          : undefined,
        ...props.linkHandlers,
        renderImage: props.renderImage,
      };
      return props.readAloud ? (
        <ReadAloudMarkdownText
          key={`markdown:${offset}`}
          {...markdownProps}
          readAloud={props.readAloud}
        />
      ) : (
        <SelectableMarkdownText key={`markdown:${offset}`} {...markdownProps} />
      );
    });
  });
}

function MarkdownDetailsFold(props: {
  readonly summary: string;
  readonly initiallyOpen: boolean;
  readonly iconSubtleColor: ColorValue;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(props.initiallyOpen);
  return (
    <View className="my-2 border-y border-border">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.summary}
        accessibilityState={{ expanded }}
        hitSlop={4}
        className="min-h-10 flex-row items-center gap-2 py-2"
        onPress={() => {
          void Haptics.selectionAsync();
          setExpanded((value) => !value);
        }}
      >
        <ThreadDisclosureChevron
          expanded={expanded}
          collapsedDirection="right"
          size={12}
          tintColor={props.iconSubtleColor}
        />
        <Text className="min-w-0 shrink font-t3-medium text-sm text-foreground">
          {props.summary}
        </Text>
      </Pressable>
      {expanded ? <View className="pb-3 pl-5">{props.children}</View> : null}
    </View>
  );
}
