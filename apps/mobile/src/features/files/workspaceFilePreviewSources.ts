import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { videoMimeType } from "@t3tools/shared/video";

import type { MediaActionsSource } from "../../lib/mediaActionsSource";
import type { MediaVideoPreviewSource } from "../../lib/videoPreviewSource";
import { basename } from "./filePath";
import type { WorkspaceFileKinds } from "./workspaceFileKinds";

export interface WorkspaceFilePreviewTarget {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly cwd: string | null;
  readonly relativePath: string | null;
  readonly resource: AssetResource | null;
  readonly kinds: WorkspaceFileKinds;
}

function mediaMimeType(relativePath: string): string {
  return (
    mediaMimeTypeFromExtension(relativePath.slice(relativePath.lastIndexOf("."))) ??
    "application/octet-stream"
  );
}

/** Save and share actions apply only to images and videos with a host path. */
export function workspaceMediaActionsSource(
  target: WorkspaceFilePreviewTarget,
): MediaActionsSource | undefined {
  const { environmentId, threadId, relativePath, resource, kinds } = target;
  if (environmentId === null || relativePath === null || resource === null) return undefined;
  if (!("path" in resource) || typeof resource.path !== "string") return undefined;
  if (!kinds.isImage && !kinds.isVideo) return undefined;
  return {
    reference: mediaFileReference(resource.path, target.cwd),
    name: basename(relativePath),
    mimeType: mediaMimeType(relativePath),
    environmentId,
    ...(threadId === null ? {} : { threadId }),
    resource,
  };
}

export function workspaceVideoPreviewSource(
  target: WorkspaceFilePreviewTarget,
  actionsSource: MediaActionsSource | undefined,
): MediaVideoPreviewSource | null {
  const { environmentId, relativePath, resource } = target;
  if (environmentId === null || relativePath === null) return null;
  if (resource?._tag !== "media-file" && resource?._tag !== "draft-workspace-file") return null;
  return {
    type: "media",
    environmentId,
    resource,
    name: basename(relativePath),
    mimeType: videoMimeType({ name: relativePath, mimeType: "" }) ?? "video/mp4",
    actionsSource,
  };
}

/** A new revision parameter remounts the preview with a fresh request for the same asset. */
export function revisionedPreviewUri(uri: string | null, revision: number): string | null {
  if (uri === null || revision === 0) return uri;
  return `${uri}${uri.includes("?") ? "&" : "?"}revision=${revision}`;
}
