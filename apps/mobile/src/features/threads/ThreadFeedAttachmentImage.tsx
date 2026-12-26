import { useGT } from "gt-react-native";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState, type ComponentPropsWithRef } from "react";
import { View } from "react-native";
import { Image as ExpoImage } from "expo-image";
import { useResolveClassNames } from "uniwind";
import { useFilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { assetImageSource } from "../../lib/assetImageSource";
import {
  filePreviewSourceIdentifier,
  remoteAttachmentImageSource,
} from "../../lib/filePreviewGallery";
import { type SentImageHandoff } from "../../lib/sentImageHandoff";
import { MARKDOWN_IMAGE_MAX_WIDTH, resolveMarkdownImageDisplaySize } from "./markdownImageSize";
import { type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { PresentationSource } from "../../components/ui/NativePresentation";
import { useAssetUrl, useRefreshAssetUrl } from "../../state/assets";
import { ZoomableImagePressable } from "./ZoomableImagePressable";

export const handoffProps = (handoff: SentImageHandoff | undefined) => (handoff ? { handoff } : {});

export function MessageImage(props: {
  readonly source: ComponentPropsWithRef<typeof ExpoImage>["source"];
  readonly className: string;
  readonly maxWidth?: number;
  readonly height?: number;
  readonly accessibilityLabel: string;
  readonly handoff?: SentImageHandoff;
  readonly onPress: () => void;
  readonly onLoad?: (size: { readonly width: number; readonly height: number }) => void;
  readonly onError?: () => void;
}) {
  const imageStyle = useResolveClassNames(props.className);
  const [loadedSize, setSize] = useState<{ width: number; height: number } | null>(null);
  // Until it loads, assume a handed-off image is a photo larger than the bubble's caps.
  const size =
    loadedSize ??
    (props.handoff ? { width: props.handoff.aspectRatio * 4096, height: 4096 } : null);
  const contentFit = props.maxWidth === undefined ? "cover" : "contain";
  const displaySize =
    props.maxWidth !== undefined && size !== null
      ? resolveMarkdownImageDisplaySize({
          sourceWidth: size.width,
          sourceHeight: size.height,
          availableWidth: props.maxWidth,
        })
      : null;
  return (
    <ZoomableImagePressable
      accessibilityRole="imagebutton"
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      style={[
        imageStyle,
        { overflow: "hidden" },
        props.maxWidth !== undefined
          ? (displaySize ?? {
              width: Math.min(props.maxWidth, MARKDOWN_IMAGE_MAX_WIDTH),
              aspectRatio: 1.3,
            })
          : props.height !== undefined
            ? { height: props.height }
            : undefined,
      ]}
    >
      <ExpoImage
        source={props.source}
        cachePolicy="memory-disk"
        style={{ width: "100%", height: "100%" }}
        contentFit={contentFit}
        placeholder={props.handoff ? { uri: props.handoff.uri } : undefined}
        placeholderContentFit={contentFit}
        onLoad={(event) => {
          if (props.maxWidth !== undefined) setSize(event.source);
          props.onLoad?.(event.source);
        }}
        onError={props.onError}
      />
    </ZoomableImagePressable>
  );
}

export function MessageAttachmentImage(props: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly className: string;
  readonly maxWidth?: number;
  readonly height?: number;
  readonly handoff?: SentImageHandoff;
  readonly onImageLoad?: (image: SentImageHandoff) => void;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const gt = useGT();
  const withGallery = useFilePreviewGallery();
  const previewSource = remoteAttachmentImageSource(props.environmentId, props.attachmentId, props);
  const { resource } = previewSource;
  const sourceIdentifier = filePreviewSourceIdentifier(previewSource);
  const uri = useAssetUrl(props.environmentId, resource);
  const refreshAssetUrl = useRefreshAssetUrl(props.environmentId, resource);
  const retriedImage = useRef(false);
  const { handoff } = props;
  const source =
    uri !== null
      ? assetImageSource(props.environmentId, resource, uri)
      : handoff !== undefined
        ? { uri: handoff.uri }
        : null;

  if (source === null) {
    return (
      <View
        className={`${props.className} items-center justify-center`}
        style={
          props.maxWidth !== undefined
            ? { width: Math.min(props.maxWidth, MARKDOWN_IMAGE_MAX_WIDTH), aspectRatio: 1.3 }
            : props.height !== undefined
              ? { height: props.height }
              : undefined
        }
      >
        <AppActivityIndicator />
      </View>
    );
  }

  return (
    <PresentationSource identifier={sourceIdentifier}>
      <MessageImage
        key={props.attachmentId}
        source={source}
        className={props.className}
        maxWidth={props.maxWidth}
        height={props.height}
        accessibilityLabel={gt`Open ${{ name: props.name }}`}
        {...handoffProps(handoff)}
        onPress={() => props.onPressPreview(withGallery({ ...previewSource, sourceIdentifier }))}
        onLoad={(size) => {
          retriedImage.current = false;
          if (handoff)
            props.onImageLoad?.({ uri: handoff.uri, aspectRatio: size.width / size.height });
        }}
        onError={() => {
          if (retriedImage.current) return;
          retriedImage.current = true;
          void refreshAssetUrl();
        }}
      />
    </PresentationSource>
  );
}
