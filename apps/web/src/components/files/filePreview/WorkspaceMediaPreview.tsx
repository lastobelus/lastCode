import { useAtomValue } from "@effect/atom-react";
import { clientHostEnvironmentAtom } from "~/state/clientHostEnvironment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import { MediaVideoPlayer } from "~/components/media/MediaVideoPlayer";
import { MediaActions, type MediaActionSource } from "~/components/media/MediaActions";
import { Spinner } from "~/components/ui/spinner";
import { AudioPreview } from "../AudioPreview";
import { PreviewImage } from "../PreviewImage";
import { workspaceAssetResource } from "../filePreviewMode";
import { FileSurfaceFailure, FileSurfaceLoading } from "../fileSurfaceChrome";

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
  const assetUrl = useAssetUrlState(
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

export function WorkspaceImagePreview(props: WorkspaceMediaProps) {
  const isLocalFile = useAtomValue(clientHostEnvironmentAtom(props.environmentId));
  const resource = workspaceAssetResource({
    kind:
      mediaFileReference(props.absolutePath, props.workspaceRoot).relativePath !== undefined
        ? "workspace-file"
        : "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  // A linked image outside the root gets a grant pinned to its inode, so a replacement needs a new one.
  const assetUrl = useAssetUrlState(props.environmentId, resource, props.workspaceMutationId);
  const revisionSuffix =
    props.workspaceMutationId === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}workspace-revision=${encodeURIComponent(props.workspaceMutationId)}`;
  const imageUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  const actionsSource: MediaActionSource = {
    kind: "image",
    name: props.name,
    src: imageUrl,
    reference: mediaFileReference(props.absolutePath, props.workspaceRoot),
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
