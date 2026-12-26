import { useAtomValue } from "@effect/atom-react";
import { clientHostEnvironmentAtom } from "~/state/clientHostEnvironment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { MediaVideoPlayer } from "~/components/media/MediaVideoPlayer";
import { MediaActions, type MediaActionSource } from "~/components/media/MediaActions";
import { Spinner } from "~/components/ui/spinner";
import { AudioPreview } from "../AudioPreview";
import { PreviewImage } from "../PreviewImage";
import { workspaceAssetResource } from "../filePreviewMode";
import { FileSurfaceFailure, FileSurfaceLoading } from "../fileSurfaceChrome";
import { withRefreshRevision } from "./previewRevision";

interface WorkspaceMediaProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
}

function useRevisionedMediaAsset(props: WorkspaceMediaProps) {
  const resource = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  const { assetUrl } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  if (assetUrl._tag !== "Success") {
    return { resource, assetUrl, refreshAssetUrl, url: null, revision: props.workspaceMutationId };
  }

  // The mutation is the fallback for servers that do not report a file revision.
  const fileRevision = assetUrl.fileRevision;
  const revision = fileRevision ?? props.workspaceMutationId;
  const separator = assetUrl.url.includes("?") ? "&" : "?";
  const revisionKind = fileRevision !== undefined ? "file" : "workspace";
  const url =
    revision === null
      ? assetUrl.url
      : `${assetUrl.url}${separator}${revisionKind}-revision=${encodeURIComponent(revision)}`;
  return { resource, assetUrl, refreshAssetUrl, url, revision };
}

export function WorkspaceImagePreview(props: WorkspaceMediaProps & { refreshRevision: number }) {
  const isLocalFile = useAtomValue(clientHostEnvironmentAtom(props.environmentId));
  const reference = mediaFileReference(props.absolutePath, props.workspaceRoot);
  const media = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  // A missing workspace image must not fall back to the same path on the client.
  const resource =
    media._tag === "media-file" && reference.relativePath !== undefined
      ? { ...media, hostOnly: true as const }
      : media;
  const assetRevision = withRefreshRevision(props.workspaceMutationId, props.refreshRevision);
  const { assetUrl } = useOpenAssetUrlState(props.environmentId, resource, assetRevision);
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  // An explicit refresh must retry a failed image even when the file hasn't changed.
  const revision = withRefreshRevision(
    fileRevision ?? props.workspaceMutationId,
    props.refreshRevision,
  );
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const imageUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  const actionsSource: MediaActionSource = {
    kind: "image",
    name: props.name,
    src: imageUrl,
    reference,
    asset: { environmentId: props.environmentId, resource },
  };

  if (assetUrl._tag === "Failure") {
    return (
      <MediaActions source={actionsSource}>
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-destructive">
          <T>Unable to load workspace image.</T>
        </div>
      </MediaActions>
    );
  }

  return imageUrl !== null ? (
    <MediaActions source={actionsSource}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <PreviewImage key={imageUrl} src={imageUrl} name={props.name} isLocalFile={isLocalFile} />
      </div>
    </MediaActions>
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <Spinner size="lg" />
    </div>
  );
}

export function WorkspaceVideoPreview(props: WorkspaceMediaProps) {
  const { resource, assetUrl, refreshAssetUrl, url, revision } = useRevisionedMediaAsset(props);

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
      <MediaVideoPlayer
        src={url}
        sourceFailed={assetUrl._tag === "Failure"}
        label={props.name}
        revision={revision}
        preload="metadata"
        className="flex h-full min-h-0 w-full max-w-5xl items-center justify-center"
        videoClassName="aspect-auto max-h-full w-auto max-w-full"
        onRetry={refreshAssetUrl}
        actionsSource={{
          kind: "video",
          name: props.name,
          src: url,
          reference: mediaFileReference(props.absolutePath, props.workspaceRoot),
          asset: { environmentId: props.environmentId, resource },
        }}
      />
    </div>
  );
}

export function WorkspaceAudioPreview(props: WorkspaceMediaProps) {
  const gt = useGT();
  const { assetUrl, refreshAssetUrl, url, revision } = useRevisionedMediaAsset(props);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const playbackFailed = url !== null && failedUrl === url;
  if (assetUrl._tag === "Failure" || playbackFailed) {
    return (
      <FileSurfaceFailure
        message={gt`Unable to load audio.`}
        onRetry={() => {
          setFailedUrl(null);
          void refreshAssetUrl().catch(() => undefined);
        }}
      />
    );
  }
  if (url === null) return <FileSurfaceLoading />;
  return (
    <AudioPreview
      src={url}
      name={props.name}
      revision={revision}
      onError={() => setFailedUrl(url)}
    />
  );
}
