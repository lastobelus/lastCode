import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { useState } from "react";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { AttachmentFilePreview } from "../AttachmentFilePreview";
import { FileSurfaceLoading } from "../fileSurfaceChrome";

interface WorkspaceDocumentPreviewProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly document: boolean;
  readonly sourceOnly: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
  readonly actionsTarget: HTMLElement | null | undefined;
}

function documentResource(props: WorkspaceDocumentPreviewProps, useDraftWorkspace: boolean) {
  return useDraftWorkspace
    ? {
        _tag: "draft-workspace-file" as const,
        cwd: props.workspaceRoot,
        path: props.absolutePath,
      }
    : {
        _tag: "media-file" as const,
        threadId: props.threadRef.threadId,
        path: props.absolutePath,
        ...(props.document ? {} : { disposition: "attachment" as const }),
      };
}

export function WorkspaceDocumentPreview(props: WorkspaceDocumentPreviewProps) {
  const resource = documentResource(props, props.draft && props.document);
  const gt = useGT();
  // Drafts keep reloading on every workspace mutation, as before.
  const revisioned = resource._tag === "media-file";
  const { assetUrl } = useOpenAssetUrlState(
    props.environmentId,
    revisioned ? resource : null,
    props.workspaceMutationId ?? undefined,
  );
  const resolved =
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : undefined;
  // A reconnect reports Loading and keeps the last revision, so the open file stays loaded;
  // a failure (say the file was deleted) remounts so the preview shows its error.
  const [shown, setShown] = useState(resolved);
  const hasNewRevision = resolved !== undefined && resolved !== shown;
  if (hasNewRevision) setShown(resolved);
  const revision = !revisioned
    ? props.workspaceMutationId
    : assetUrl._tag === "Failure"
      ? `failure:${props.workspaceMutationId}`
      : (resolved ?? shown);
  // Waiting on the first revision keeps the preview from mounting twice when it opens.
  const waitsForRevision = revisioned && revision === undefined;
  if (waitsForRevision && assetUrl._tag === "Loading") {
    return <FileSurfaceLoading />;
  }
  return (
    <AttachmentFilePreview
      key={`${revision}:${props.refreshRevision}`}
      name={props.name}
      mimeType="application/octet-stream"
      sizeBytes={0}
      asset={{ environmentId: props.environmentId, resource }}
      origin={gt({ context: "label for a file opened from the workspace" })`File`}
      actionsTarget={props.actionsTarget}
      sourceOnly={props.sourceOnly}
    />
  );
}
