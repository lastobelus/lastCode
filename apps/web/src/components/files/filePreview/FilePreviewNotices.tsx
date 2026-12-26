import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT } from "gt-react";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { dropFileDraft, saveOverChangedFile } from "../fileSaveSessions";
import type { RenderedPreview } from "./useRenderedPreview";
import type { FilePreviewFile } from "./useFilePreviewFile";

export function FileAccessNotice({ error, isPending }: FilePreviewFile["fileAccess"]) {
  const gt = useGT();
  if (isPending) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-4" />
        <T>Checking file access...</T>
      </div>
    );
  }
  return (
    <div className="p-4 text-sm text-muted-foreground">
      {error ?? gt`This connection cannot read host files.`}
    </div>
  );
}

function truncatedMermaidBytes(
  preview: FilePreviewFile,
  rendered: RenderedPreview,
  attachmentOpen: boolean,
) {
  const { previewPath, kind, file } = preview;
  const isAsset = kind.isMedia || rendered.renderBrowserFile || attachmentOpen;
  if (!previewPath || isAsset || !rendered.renderMermaid) return null;
  return file.data?.truncated ? file.data.byteLength : null;
}

export function FilePreviewNotices({
  environmentId,
  cwd,
  onPendingChange,
  preview,
  rendered,
  attachmentOpen,
  sizeFormat,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  onPendingChange: (relativePath: string, pending: boolean) => void;
  preview: FilePreviewFile;
  rendered: RenderedPreview;
  attachmentOpen: boolean;
  sizeFormat: Intl.NumberFormat;
}) {
  const gt = useGT();
  const { relativePath, isHostFile, canWriteFiles, fileAccess, file } = preview;
  const workspaceFile = relativePath && !isHostFile;
  const accessResolved = !fileAccess.isPending;
  const showReadOnly = workspaceFile && accessResolved && !canWriteFiles;
  const truncatedBytes = truncatedMermaidBytes(preview, rendered, attachmentOpen);
  return (
    <>
      {showReadOnly ? (
        <div className="shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground">
          <T>Read-only connection. Unsaved edits are kept until write access returns.</T>
        </div>
      ) : null}
      {relativePath && file.changedOnDisk ? (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs"
        >
          <span className="min-w-48 flex-1 text-muted-foreground">
            <T>The file changed on disk while you were editing. Saving replaces that change.</T>
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={!canWriteFiles || file.isOverwriting}
            onClick={() =>
              saveOverChangedFile({ environmentId, cwd, relativePath }, onPendingChange)
            }
          >
            <T>Save</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={file.isOverwriting}
            onClick={() => {
              dropFileDraft({ environmentId, cwd, relativePath });
              onPendingChange(relativePath, false);
              file.refresh();
            }}
          >
            <T>Load the file and drop my changes</T>
          </Button>
        </div>
      ) : null}
      {truncatedBytes !== null ? (
        <div className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground">
          {gt`${plural(
            { count: truncatedBytes },
            {
              one: part`Preview limited to the first 1 MB of a ${{ formatted: sizeFormat.format(truncatedBytes) }} byte file.`,
              other: part`Preview limited to the first 1 MB of a ${{ formatted: sizeFormat.format(truncatedBytes) }} byte file.`,
            },
          )}`}
        </div>
      ) : null}
    </>
  );
}
