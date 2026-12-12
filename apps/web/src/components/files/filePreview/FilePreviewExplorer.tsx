import FileBrowserPanel from "../FileBrowserPanel";
import { FileExplorerPane } from "../FileExplorerPane";
import { trailChildOf } from "../filePath";
import { focusEditorOnTreeRowClickOrEnter } from "./useFileEditorFocus";
import type { FilePreviewFile } from "./useFilePreviewFile";
import type { FilePreviewPanelProps } from "./types";

export function FilePreviewExplorer({
  panel,
  preview,
  preferMarkdown,
  onRefresh,
}: {
  panel: FilePreviewPanelProps;
  preview: FilePreviewFile;
  preferMarkdown: () => void;
  onRefresh: () => void;
}) {
  const { environmentId, cwd, projectName, revealRequestId, onOpenFile, workspaceMutationId } =
    panel;
  const { hostFolderPath, previewPath, relativePath, breadcrumbTrail } = preview;
  const explorerRoot = hostFolderPath ?? cwd;
  const selectedPath =
    hostFolderPath === null
      ? relativePath
      : trailChildOf(hostFolderPath, breadcrumbTrail ?? hostFolderPath);
  return (
    <FileExplorerPane resizable={Boolean(previewPath)}>
      <div
        className="contents"
        onClick={focusEditorOnTreeRowClickOrEnter}
        onKeyDown={(event) => {
          if (event.key === "Enter") focusEditorOnTreeRowClickOrEnter(event);
        }}
      >
        <FileBrowserPanel
          key={`${environmentId}:${explorerRoot}`}
          environmentId={environmentId}
          cwd={explorerRoot}
          projectName={hostFolderPath ?? projectName}
          hostFolder={hostFolderPath !== null}
          selectedPath={selectedPath}
          selectedPathRevealId={revealRequestId}
          onOpenFile={onOpenFile}
          onOpenFilePreview={(path) => {
            preferMarkdown();
            onOpenFile(path);
          }}
          answersPanelFind={!previewPath}
          workspaceMutationId={workspaceMutationId}
          {...(previewPath ? { onRefreshSelectedFile: onRefresh } : {})}
        />
      </div>
    </FileExplorerPane>
  );
}
