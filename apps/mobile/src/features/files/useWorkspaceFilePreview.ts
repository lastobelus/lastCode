import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";

import { useWorkspaceFileAssetUrlState } from "./workspaceFileAssetUrl";
import type { WorkspaceFileKinds } from "./workspaceFileKinds";
import {
  revisionedPreviewUri,
  workspaceMediaActionsSource,
  workspaceVideoPreviewSource,
} from "./workspaceFilePreviewSources";

/** The asset URL behind a workspace file's image, video, audio, EPUB or browser preview. */
export function useWorkspaceFilePreview(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly cwd: string | null;
  readonly relativePath: string | null;
  readonly kinds: WorkspaceFileKinds;
  /** False while the path may still turn out to be a directory. */
  readonly isFile: boolean;
}) {
  const { environmentId, threadId, cwd, relativePath, kinds } = input;
  const [revision, setRevision] = useState(0);
  const asset = useWorkspaceFileAssetUrlState({
    cwd,
    environmentId,
    relativePath: input.isFile && kinds.isAssetPreview ? relativePath : null,
    threadId,
    draftCwd: threadId === null ? cwd : null,
  });
  const assetUri = asset._tag === "Success" ? asset.url : null;
  const target = { environmentId, threadId, cwd, relativePath, resource: asset.resource, kinds };
  const mediaSource = workspaceMediaActionsSource(target);
  const reload = () => setRevision((current) => current + 1);
  return {
    revision,
    asset,
    assetUri,
    uri: revisionedPreviewUri(assetUri, revision),
    failure: asset._tag === "Failure" ? asset.reason : null,
    mediaSource,
    videoSource: workspaceVideoPreviewSource(target, mediaSource),
    reload,
    // Remounting the preview after a re-mint is what makes a failed asset URL retryable.
    retry: () => {
      void asset.refresh().finally(reload);
    },
  };
}

export type WorkspaceFilePreview = ReturnType<typeof useWorkspaceFilePreview>;
