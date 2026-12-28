import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { resolveMobileMarkdownMediaSource } from "../../lib/markdownMediaSource";
import { getBrowseDirectoryPath } from "@t3tools/client-runtime/state/projects";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { View, Alert } from "react-native";
import { LegendList } from "@legendapp/list/react-native";
import { splitMarkdown, withMarkdownDefinitions } from "@t3tools/shared/markdownChunks";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { resolveNativeMarkdownTypography } from "../../lib/appearancePreferences";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import {
  ThreadMarkdownImage,
  ThreadMarkdownImageView,
  ThreadMarkdownImageUnavailable,
  ThreadMarkdownPreparedUri,
} from "../threads/ThreadMarkdownImage";
import { ThreadMarkdownVideo } from "../threads/ThreadMarkdownVideo";
import { markdownFileEmbedLabel, resolveMarkdownMediaPreview } from "../../lib/markdownMedia";
import {
  normalizeNativeMarkdownUrl,
  resolveMarkdownLinkPresentation,
} from "../../lib/markdownLinks";
import { AppText as Text } from "../../components/ui/AppText";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { useMarkdownImageSource } from "../../native/useMarkdownImageSource";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  SelectableMarkdownText,
  type MarkdownImageRenderer,
  type NativeMarkdownTextStyle,
  type MarkdownImageSourceResolver,
} from "../../native/SelectableMarkdownText";
import {
  fileRoutePathSegments,
  resolveMarkdownFileLinkPath,
  resolveWorkspaceFilePath,
} from "./filePath";
import { SourceFileSurface } from "./SourceFileSurface";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import type { PreviewHostingLeaseSummary } from "@t3tools/contracts/previewHosting";
import * as Option from "effect/Option";
import { MediaVideoPlayer } from "../../components/MediaVideoPlayer";
import {
  openThreadFeedMarkdownUrl,
  preparedThreadFeedMediaActionsSource,
} from "../../lib/prepareThreadFeedPreview";
import { previewEnvironment } from "../../state/preview";
import {
  useCreateManagedPreviewResourceUrl,
  useOpenManagedBrowserPreview,
  useRenewPreviewDocumentUrl,
} from "../browser/useOpenManagedBrowserPreview";
import { useAtomCommand } from "../../state/use-atom-command";
import { usePreparedConnection, useConfiguredPreviewEnvironmentUrl } from "../../state/session";

interface MarkdownPreviewStyles {
  readonly nativeTextStyle: NativeMarkdownTextStyle;
}

export function useMarkdownPreviewStyles(): MarkdownPreviewStyles {
  const { appearance, fontFamilies, monoFontFamily } = useAppearancePreferences();
  const nativeMarkdownTypography = resolveNativeMarkdownTypography(appearance.baseFontSize);
  const theme = useUniwindTheme();
  const body = theme["--color-md-body"];
  const strong = theme["--color-md-strong"];
  const link = theme["--color-md-link"];
  const blockquoteBorder = theme["--color-md-blockquote-border"];
  const codeBackground = theme["--color-md-code-bg"];
  const codeText = theme["--color-md-code-text"];
  const horizontalRule = theme["--color-md-hr"];
  const regularFontFamily = fontFamilies.regular;
  const boldFontFamily = fontFamilies.bold;

  return {
    nativeTextStyle: {
      color: body,
      strongColor: strong,
      mutedColor: body,
      linkColor: link,
      inlineCodeColor: codeText,
      codeColor: codeText,
      codeBackgroundColor: codeBackground,
      codeBlockBackgroundColor: codeBackground,
      fileTextColor: codeText,
      quoteMarkerColor: blockquoteBorder,
      dividerColor: horizontalRule,
      fontSize: nativeMarkdownTypography.fontSize,
      lineHeight: nativeMarkdownTypography.lineHeight,
      headingFontSizes: nativeMarkdownTypography.headingFontSizes,
      fontFamily: regularFontFamily,
      headingFontFamily: boldFontFamily,
      boldFontFamily,
      monoFontFamily,
    },
  };
}

const SPLIT_SLICE_MS = 24;

/** The file's pieces so far. Splitting megabytes takes seconds here, so later ones follow in slices. */
function useMarkdownSplit(markdown: string) {
  const [current, setCurrent] = useState(() => ({
    markdown,
    split: splitMarkdown(markdown, { budgetMs: SPLIT_SLICE_MS }),
  }));
  let { split } = current;
  if (current.markdown !== markdown) {
    split = splitMarkdown(markdown, { budgetMs: SPLIT_SLICE_MS });
    setCurrent({ markdown, split });
  }
  const pending = !split.tooLarge && split.end < markdown.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- goes on splitting on a timer, so touches are handled between slices
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() =>
      setCurrent({
        markdown,
        split: splitMarkdown(markdown, { previous: split, budgetMs: SPLIT_SLICE_MS }),
      }),
    );
    return () => clearTimeout(timer);
  }, [markdown, split, pending]);
  return split;
}

export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly captured?: boolean;
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly relativePath: string;
  readonly threadId: ThreadId | null;
  readonly onRefresh?: () => Promise<void> | void;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const [expandedFile, setExpandedFile] = useState<FilePreviewSource | null>(null);
  const [expandedVideo, setExpandedVideo] = useState<VideoPreviewSource | null>(null);
  const listHostedPreviews = useAtomCommand(previewEnvironment.hostingList, {
    reportFailure: false,
  });
  const recoverHostedPreviewLease = useAtomCommand(previewEnvironment.hostingRecover, {
    reportFailure: false,
  });
  const preparedConnection = usePreparedConnection(props.environmentId);
  const threadRef =
    props.threadId === null
      ? null
      : { environmentId: props.environmentId, threadId: props.threadId };
  const openManagedBrowser = useOpenManagedBrowserPreview(threadRef);
  const createResourceUrl = useCreateManagedPreviewResourceUrl(threadRef);
  const renewDocumentUrl = useRenewPreviewDocumentUrl(threadRef);
  const handlePullToRefresh = async () => {
    if (!props.onRefresh) {
      return;
    }
    setIsPullRefreshing(true);
    // RefreshControl only needs the spinner cleared; the caller surfaces its own errors.
    await settlePromise(async () => props.onRefresh?.());
    setIsPullRefreshing(false);
  };
  const markdownDirectory = getBrowseDirectoryPath(
    resolveWorkspaceFilePath(props.cwd, props.relativePath),
  );
  const connection = Option.getOrNull(preparedConnection);
  const knownEnvironmentUrl = useConfiguredPreviewEnvironmentUrl(props.environmentId, connection);
  const previewPreparationInput = (purpose: "navigation" | "resource") =>
    threadRef === null || connection === null
      ? null
      : {
          threadRef,
          purpose,
          createResourceUrl,
          renewDocumentUrl,
          environmentUrl: connection.httpBaseUrl,
          knownEnvironmentUrls: knownEnvironmentUrl === null ? [] : [knownEnvironmentUrl],
          list: async () => {
            const result = await listHostedPreviews({
              environmentId: props.environmentId,
              input: { threadId: threadRef.threadId },
            });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
            return result.value;
          },
          recover: async (
            lease: PreviewHostingLeaseSummary,
            options: { readonly bootstrap: boolean },
          ) => {
            const result = await recoverHostedPreviewLease({
              environmentId: props.environmentId,
              input: {
                threadId: threadRef.threadId,
                leaseId: lease.leaseId,
                url: lease.url,
                bootstrap: options.bootstrap,
              },
            });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
            return result.value;
          },
        };
  const prepareMediaUrl = (href: string) =>
    openThreadFeedMarkdownUrl(previewPreparationInput("resource"), href, (url) => url);
  const openExternalLink = (href: string) => {
    void openThreadFeedMarkdownUrl(
      previewPreparationInput("navigation"),
      href,
      async (url) => {
        await tryOpenWebLink(url, "markdown-link");
      },
      openManagedBrowser,
    ).catch(() =>
      Alert.alert(
        m(msg("Preview unavailable")),
        m(msg("The preview could not be restored. Tap the link to retry.")),
      ),
    );
  };
  const renderImage: MarkdownImageRenderer = (image) => {
    const media = resolveMobileMarkdownMediaSource(image.href, {
      threadId: props.threadId ?? undefined,
      workspaceRoot: markdownDirectory,
      imageEmbed: true,
    });
    const preview = resolveMarkdownMediaPreview(image.href, {
      environmentId: props.environmentId,
      threadId: props.threadId ?? undefined,
      workspaceRoot: markdownDirectory,
      captured: props.captured,
      imageEmbed: true,
    });
    const fileLink = resolveMarkdownLinkPresentation(image.href);
    if (
      (preview && preview.kind !== "image" && preview.kind !== "video") ||
      (!props.captured && fileLink.kind === "file" && fileLink.line !== undefined)
    ) {
      const name =
        preview?.source.name ?? (fileLink.kind === "file" ? fileLink.label : gt`Open file`);
      return (
        <Text
          accessibilityRole="link"
          accessibilityLabel={gt`Open ${{ name }}`}
          onPress={() => openMedia(image.href, true)}
          style={{ color: styles.nativeTextStyle.linkColor }}
        >
          {name}
        </Text>
      );
    }
    if (media?.access === "direct") {
      const originalUri = normalizeNativeMarkdownUrl(media.uri);
      const sourceKey = JSON.stringify([
        props.environmentId,
        props.threadId,
        connection?.httpBaseUrl,
        originalUri,
      ]);
      return (
        <ThreadMarkdownPreparedUri
          key={image.href}
          uri={originalUri}
          sourceKey={sourceKey}
          prepareUrl={prepareMediaUrl}
        >
          {({ uri, status }) =>
            media.kind === "video" ? (
              <MediaVideoPlayer
                uri={uri}
                unavailable={status === "unavailable"}
                name={image.alt ?? "Video"}
                thumbnailKey={sourceKey}
                thumbnailVisible
                actionsSource={preparedThreadFeedMediaActionsSource(
                  preview?.source.actionsSource,
                  uri ?? originalUri,
                )}
                resolvePlaybackUri={() => prepareMediaUrl(originalUri)}
              />
            ) : (
              <ThreadMarkdownImageView
                uri={uri}
                sourceKey={sourceKey}
                unavailable={status === "unavailable"}
                alt={image.alt}
                format={media.mimeType === "image/svg+xml" ? "svg" : undefined}
                actionsSource={preparedThreadFeedMediaActionsSource(
                  preview?.source.actionsSource,
                  uri ?? originalUri,
                )}
                onPressPreview={(source) => {
                  void prepareMediaUrl(originalUri).then((url) =>
                    setExpandedFile({
                      ...source,
                      uri: url,
                      actionsSource: preparedThreadFeedMediaActionsSource(
                        source.actionsSource,
                        url,
                      ),
                    }),
                  );
                }}
              />
            )
          }
        </ThreadMarkdownPreparedUri>
      );
    }
    if (props.captured || media === null || media.access === "unavailable") {
      return <ThreadMarkdownImageUnavailable alt={image.alt} />;
    }
    if (media.kind === "video") {
      return preview?.kind === "video" ? (
        <ThreadMarkdownVideo source={preview.source} thumbnailVisible />
      ) : (
        <ThreadMarkdownImageUnavailable alt={image.alt} />
      );
    }
    return (
      <ThreadMarkdownImage
        environmentId={props.environmentId}
        resource={media.resource}
        alt={image.alt}
        srcFragment={media.srcFragment}
        actionsSource={preview?.source.actionsSource}
        onPressPreview={setExpandedFile}
      />
    );
  };
  const styles = useMarkdownPreviewStyles();
  const resolveNativeImageSource = useMarkdownImageSource({
    environmentId: props.environmentId,
    threadId: props.threadId,
    workspaceRoot: markdownDirectory,
    captured: props.captured,
  });
  const resolveImageSource: MarkdownImageSourceResolver = async (image) => {
    const source = await resolveNativeImageSource(image);
    return source && /^(?:https?:)?\/\//i.test(image.href)
      ? { ...source, uri: await prepareMediaUrl(source.uri) }
      : source;
  };
  const openMedia = (href: string, imageEmbed = false) => {
    const media = resolveMarkdownMediaPreview(href, {
      environmentId: props.environmentId,
      threadId: props.threadId ?? undefined,
      workspaceRoot: markdownDirectory,
      captured: props.captured,
      imageEmbed,
    });
    if (!media || media.kind === "file") {
      const fileLink = resolveMarkdownLinkPresentation(href);
      if (props.captured || fileLink.kind !== "file") return false;
      const target = resolveMarkdownFileLinkPath(
        props.cwd,
        markdownDirectory,
        fileLink.path,
        appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
      );
      if (target === null) return false;
      const params = {
        environmentId: String(props.environmentId),
        path: fileRoutePathSegments(target),
        ...(fileLink.line ? { line: String(fileLink.line) } : {}),
      };
      if (props.threadId) {
        navigation.navigate("ThreadFile", { ...params, threadId: String(props.threadId) });
      } else {
        navigation.dispatch(StackActions.push("NewTaskFile", { ...params, cwd: props.cwd }));
      }
      return true;
    }
    const open = (uri?: string) => {
      if (media.kind === "video") {
        setExpandedVideo(
          uri
            ? {
                ...media.source,
                uri,
                actionsSource: preparedThreadFeedMediaActionsSource(
                  media.source.actionsSource,
                  uri,
                ),
              }
            : media.source,
        );
      } else {
        setExpandedFile(
          uri
            ? {
                ...media.source,
                uri,
                actionsSource: preparedThreadFeedMediaActionsSource(
                  media.source.actionsSource,
                  uri,
                ),
              }
            : media.source,
        );
      }
    };
    if ("uri" in media.source && /^https?:\/\//i.test(media.source.uri)) {
      void prepareMediaUrl(media.source.uri)
        .then(open)
        .catch(() =>
          Alert.alert(
            m(msg("Preview unavailable")),
            m(msg("The preview could not be restored. Tap the link to retry.")),
          ),
        );
    } else open();
    return true;
  };
  const onImagePress = (href: string) => {
    openMedia(href, true);
  };
  const onLinkPress = (href: string) => {
    if (!openMedia(href)) openExternalLink(href);
  };

  const refreshControl = props.onRefresh ? (
    <RefreshControl refreshing={isPullRefreshing} onRefresh={() => void handlePullToRefresh()} />
  ) : undefined;
  const renderMarkdown = (markdown: string) => (
    <SelectableMarkdownText
      markdown={markdown}
      fileEmbedLabel={(href) =>
        markdownFileEmbedLabel(
          href,
          {
            environmentId: props.environmentId,
            threadId: props.threadId ?? undefined,
            workspaceRoot: markdownDirectory,
            captured: props.captured,
          },
          false,
        )
      }
      onLinkPress={onLinkPress}
      renderImage={renderImage}
      resolveImageSource={resolveImageSource}
      onImagePress={onImagePress}
      textStyle={styles.nativeTextStyle}
    />
  );
  const modals = (
    <>
      <FilePreviewModal source={expandedFile} onRequestClose={() => setExpandedFile(null)} />
      <VideoPreviewModal source={expandedVideo} onRequestClose={() => setExpandedVideo(null)} />
    </>
  );

  // Only pieces near the viewport mount, so only they pay for the JS rewrites and native parse.
  const { pieces, definitions, tooLarge } = useMarkdownSplit(
    maskMarkdownFrontmatter(props.markdown),
  );
  if (tooLarge) {
    return (
      <SourceFileSurface
        contents={props.markdown}
        path={props.relativePath}
        onRefresh={props.onRefresh}
      />
    );
  }
  return (
    <View className="flex-1 bg-sheet">
      <LegendList
        renderScrollComponent={NativeScrollView}
        contentInsetAdjustmentBehavior="automatic"
        refreshControl={refreshControl}
        data={pieces}
        extraData={definitions}
        keyExtractor={(_piece, index) => String(index)}
        estimatedItemSize={
          (styles.nativeTextStyle.lineHeight *
            pieces.reduce((lines, piece) => lines + piece.lines, 0)) /
          pieces.length
        }
        recycleItems={false}
        contentContainerStyle={{ paddingHorizontal: 18, paddingVertical: 18 }}
        ItemSeparatorComponent={PieceSeparator}
        renderItem={({ item }) => (
          <View className="mx-auto w-full max-w-[760px]">
            {renderMarkdown(withMarkdownDefinitions(item.text, definitions))}
          </View>
        )}
      />
      {modals}
    </View>
  );
}

function PieceSeparator() {
  return <View className="h-5" />;
}
