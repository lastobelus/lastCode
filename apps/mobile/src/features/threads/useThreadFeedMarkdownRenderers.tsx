import { resolveThreadFeedMarkdownEmbed } from "./threadFeedMarkdownEmbed";
import { markdownImageSizeKey, viewedImageMarkdownSource } from "@t3tools/shared/markdownLinks";
import { T, useGT } from "gt-react-native";
import { ThreadMarkdownVideo } from "./ThreadMarkdownVideo";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import type { ViewedImageRenderer } from "./thread-work-log";
import { View } from "react-native";
import { ThreadInlineFilePreview } from "./ThreadInlineFilePreview";
import { type MarkdownImageRenderer } from "../../native/SelectableMarkdownText";
import { AppText as Text } from "../../components/ui/AppText";
import { resolveMarkdownMediaPreview } from "../../lib/markdownMedia";
import { preparedThreadFeedMediaActionsSource } from "../../lib/prepareThreadFeedPreview";
import {
  MarkdownImageAvailableWidthContext,
  ThreadMarkdownImage,
  ThreadMarkdownImageUnavailable,
  ThreadMarkdownPreparedUri,
  ThreadMarkdownImageView,
} from "./ThreadMarkdownImage";
import { type ThreadFeedProps } from "./threadFeedProps";
import { useThreadFeedMediaPreview } from "./useThreadFeedMediaPreview";
import { type MarkdownStyleSet } from "./useThreadFeedMarkdownStyles";

function ThreadMarkdownVideoPlaceholder(props: { readonly unavailable: boolean }) {
  return (
    <View
      className="items-center justify-center rounded-[10px] bg-md-code-bg"
      style={{ height: 180 }}
    >
      {props.unavailable ? (
        <Text className="text-xs text-foreground-muted">
          <T>Video unavailable</T>
        </Text>
      ) : (
        <AppActivityIndicator />
      )}
    </View>
  );
}

type MediaPreview = Pick<
  ReturnType<typeof useThreadFeedMediaPreview>,
  | "environmentUrl"
  | "hasPreparedConnection"
  | "prepareMarkdownMediaUrl"
  | "onInlinePlaybackStart"
  | "onPressPreview"
  | "onMarkdownLinkPress"
>;
type Thread = Pick<ThreadFeedProps, "environmentId" | "threadId" | "workspaceRoot">;
type Embed = ReturnType<typeof resolveThreadFeedMarkdownEmbed>;
type Image = Parameters<MarkdownImageRenderer>[0];
type Frame = {
  readonly image: Image;
  readonly sourceKey: string;
  readonly prepareUrl: MediaPreview["prepareMarkdownMediaUrl"] | undefined;
};

export function useThreadFeedMarkdownRenderers(
  props: Thread,
  media: MediaPreview,
  markdownStyles: MarkdownStyleSet,
  mediaSizes: Readonly<Record<string, { readonly width: number; readonly height: number }>>,
  contentWidth: number,
) {
  const gt = useGT();
  const renderMarkdownImage: MarkdownImageRenderer = (image) => {
    const embed = resolveThreadFeedMarkdownEmbed(image.href, props);
    const frame = {
      image,
      sourceKey: `${props.environmentId}:${props.threadId}:${media.environmentUrl}:${image.href}`,
      prepareUrl: media.hasPreparedConnection ? media.prepareMarkdownMediaUrl : undefined,
    };
    switch (embed.kind) {
      case "video":
        return renderVideoEmbed(embed.source, frame, media.onInlinePlaybackStart);
      case "audio":
        return (
          <ThreadInlineFilePreview
            key={image.href}
            source={embed.source}
            onOpen={() => media.onMarkdownLinkPress(image.href, true)}
            onPlaybackStart={media.onInlinePlaybackStart}
          />
        );
      case "link": {
        const name = embed.name ?? gt`Open file`;
        return renderEmbedLink(
          name,
          gt`Open ${{ name }}`,
          () => media.onMarkdownLinkPress(image.href, true),
          markdownStyles,
        );
      }
      case "direct":
        return renderDirectImage(embed, frame, media);
      case "workspace-image":
        return (
          <ThreadMarkdownImage
            environmentId={embed.environmentId}
            resource={embed.resource}
            alt={image.alt}
            storedSize={mediaSizes[markdownImageSizeKey(image.href)]}
            srcFragment={embed.srcFragment}
            actionsSource={embed.actionsSource}
            onPressPreview={media.onPressPreview}
          />
        );
      case "unavailable":
        return <ThreadMarkdownImageUnavailable alt={image.alt} />;
    }
  };
  const renderViewedImage: ViewedImageRenderer = (
    path,
    storedSize,
    availableWidth = contentWidth,
  ) => {
    const viewedImage = resolveViewedImageAsset(path, {
      threadId: props.threadId,
      workspaceRoot: props.workspaceRoot,
    });
    const preview = viewedImage
      ? resolveMarkdownMediaPreview(viewedImageMarkdownSource(path), {
          environmentId: props.environmentId,
          threadId: props.threadId,
          workspaceRoot: props.workspaceRoot,
          imageEmbed: true,
        })
      : null;
    const actionsSource = preview?.source.actionsSource;
    return viewedImage ? (
      <MarkdownImageAvailableWidthContext value={availableWidth}>
        <ThreadMarkdownImage
          environmentId={props.environmentId}
          resource={viewedImage.resource}
          alt={viewedImage.alt}
          storedSize={storedSize}
          srcFragment={viewedImage.srcFragment}
          actionsSource={
            actionsSource && "resource" in actionsSource
              ? { ...actionsSource, resource: viewedImage.resource }
              : undefined
          }
          onPressPreview={media.onPressPreview}
        />
      </MarkdownImageAvailableWidthContext>
    ) : null;
  };
  return { renderMarkdownImage, renderViewedImage };
}

function renderEmbedLink(
  name: string,
  accessibilityLabel: string,
  onPress: () => void,
  styles: MarkdownStyleSet,
) {
  const { linkColor, fontSize, lineHeight } = styles.nativeTextStyle;
  return (
    <Text
      accessibilityRole="link"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={{ color: linkColor, fontSize, lineHeight }}
    >
      {name}
    </Text>
  );
}

function renderVideoEmbed(
  source: Extract<Embed, { kind: "video" }>["source"],
  { image, sourceKey, prepareUrl }: Frame,
  onPlaybackStart: () => void,
) {
  const video = { ...source, name: image.alt ?? source.name };
  if (!("uri" in video) || !/^https?:\/\//i.test(video.uri)) {
    return (
      <ThreadMarkdownVideo key={image.href} source={video} onPlaybackStart={onPlaybackStart} />
    );
  }
  return (
    <ThreadMarkdownPreparedUri
      key={image.href}
      uri={video.uri}
      sourceKey={sourceKey}
      prepareUrl={prepareUrl}
    >
      {({ uri, status }) =>
        uri === null ? (
          <ThreadMarkdownVideoPlaceholder unavailable={status === "unavailable"} />
        ) : (
          <ThreadMarkdownVideo
            source={{
              ...video,
              uri,
              actionsSource: preparedThreadFeedMediaActionsSource(video.actionsSource, uri),
            }}
            recoveryUrl={video.uri}
            prepareUrl={prepareUrl}
            onPlaybackStart={onPlaybackStart}
          />
        )
      }
    </ThreadMarkdownPreparedUri>
  );
}

function renderDirectImage(
  embed: Extract<Embed, { kind: "direct" }>,
  frame: Frame,
  media: MediaPreview,
) {
  const { uri, actionsSource } = embed;
  return (
    <ThreadMarkdownPreparedUri
      key={frame.image.href}
      uri={uri}
      sourceKey={frame.sourceKey}
      prepareUrl={frame.prepareUrl}
    >
      {({ uri: preparedUri, status }) => (
        <ThreadMarkdownImageView
          uri={preparedUri}
          sourceKey={embed.sourceKey}
          unavailable={status === "unavailable"}
          alt={frame.image.alt}
          format={embed.format}
          actionsSource={
            status === "unavailable"
              ? undefined
              : preparedThreadFeedMediaActionsSource(actionsSource, preparedUri ?? uri)
          }
          onPressPreview={(source) =>
            media.onMarkdownLinkPress(frame.image.href, true, undefined, (prepared) => ({
              ...prepared,
              ...(source.sourceIdentifier === undefined
                ? {}
                : { sourceIdentifier: source.sourceIdentifier }),
            }))
          }
        />
      )}
    </ThreadMarkdownPreparedUri>
  );
}
