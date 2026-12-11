import { useContext, useRef, useState } from "react";
import { useGT, useMessages } from "gt-react";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useRightPanelStore } from "~/rightPanelStore";
import { useTheme } from "~/hooks/useTheme";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { resolveFilePreviewPath } from "./filePreviewMode";
import { PreviewPositionKey, previewPositionKey } from "./previewPosition";
import { useFileDownload } from "./useFileDownload";
import { FilePreviewBody } from "./filePreview/FilePreviewBody";
import { FilePreviewContentColumn } from "./filePreview/FilePreviewContentColumn";
import { FilePreviewExplorer } from "./filePreview/FilePreviewExplorer";
import { FilePreviewHeader, fileToolbarPaths } from "./filePreview/FilePreviewHeader";
import { FileAccessNotice, FilePreviewNotices } from "./filePreview/FilePreviewNotices";
import {
  useFileBreadcrumbScroll,
  useFilePreviewExplorer,
} from "./filePreview/useFilePreviewExplorer";
import { useFileContentsCopy } from "./filePreview/useFileContentsCopy";
import { useFileEditorFocus } from "./filePreview/useFileEditorFocus";
import { useFileRefresh } from "./filePreview/useFileRefresh";
import { useFileLineReveal } from "./filePreview/useFileLineReveal";
import { useFilePreviewBrowser } from "./filePreview/useFilePreviewBrowser";
import { useFilePreviewFile, useFileQueryRevision } from "./filePreview/useFilePreviewFile";
import { filePreviewDisplay, useRenderedPreview } from "./filePreview/useRenderedPreview";
import type { FilePreviewPanelProps } from "./filePreview/types";

export { WorkspaceLargeTextPreview } from "./filePreview/WorkspaceLargeTextPreview";

export default function FilePreviewPanel(props: FilePreviewPanelProps) {
  const relativePath =
    props.attachment === undefined
      ? resolveFilePreviewPath(props.relativePath, props.cwd)
      : props.relativePath;
  const positionKey =
    props.attachment === undefined && relativePath !== null
      ? previewPositionKey(props.environmentId, props.threadRef.threadId, props.cwd, relativePath)
      : null;
  return (
    <PreviewPositionKey value={positionKey}>
      <FilePreviewPanelContent {...props} />
    </PreviewPositionKey>
  );
}

function FilePreviewPanelContent(panel: FilePreviewPanelProps) {
  const {
    environmentId,
    cwd,
    attachment,
    threadRef,
    revealLine,
    revealRequestId,
    onPendingChange,
    workspaceMutationId,
  } = panel;
  const handlePendingChange = useStableCallback((path: string, pending: boolean) => {
    if (pending) useRightPanelStore.getState().keepFile(threadRef, path);
    onPendingChange(path, pending);
  });
  const attachmentOpen = attachment !== undefined;
  const gt = useGT();
  const sizeFormat = new Intl.NumberFormat(useFormattingLocale());
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const browser = useFilePreviewBrowser(panel, gt);
  const preview = useFilePreviewFile(panel, messages);
  const { fileAccess, relativePath, previewPath, absolutePath } = preview;
  const [documentActionsSlot, setDocumentActionsSlot] = useState<HTMLElement | null>(null);
  const explorer = useFilePreviewExplorer(preview, attachmentOpen, panel.onNavigateFolder);
  const rendered = useRenderedPreview(preview, attachmentOpen, revealLine, revealRequestId);
  const display = filePreviewDisplay(preview, rendered, attachmentOpen);
  const fileRefresh = useFileRefresh(preview, rendered.renderBrowserFile);
  const copyLargeText = useRef<(() => Promise<string>) | null>(null);
  const contentsCopy = useFileContentsCopy(previewPath, display.copyableContents);
  const { contentFocusRef, handleEditorChange, onFocusContent } = useFileEditorFocus(revealLine);
  const downloadFile = useFileDownload(environmentId);
  const positionKey = useContext(PreviewPositionKey);
  const fileLineReveal = useFileLineReveal(relativePath, positionKey, revealLine, revealRequestId);
  useFileQueryRevision(
    environmentId,
    cwd,
    threadRef.threadId,
    preview,
    attachmentOpen,
    panel.selectedFilePending,
    workspaceMutationId,
  );
  const canRead = fileAccess.canReadFiles || fileAccess.canReadThreadFiles;
  const breadcrumbRef = useFileBreadcrumbScroll(
    preview.breadcrumbPath,
    preview.breadcrumbTrail,
    canRead,
  );
  if (!attachmentOpen && !canRead) return <FileAccessNotice {...fileAccess} />;

  const showsHeader = preview.breadcrumbPath !== null && preview.breadcrumbTrail !== null;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <FilePreviewHeader
        panel={panel}
        preview={preview}
        breadcrumbRef={breadcrumbRef}
        documentActionsRef={setDocumentActionsSlot}
        onNavigateFolder={explorer.navigateToFolder}
        openInPath={browser.openInPath(absolutePath)}
        fileManagerAction={browser.fileManagerAction(preview)}
        toolbarPaths={fileToolbarPaths(preview, rendered.renderBrowserFile, display.showsLargeText)}
        downloadFile={downloadFile}
        copyLargeText={copyLargeText}
        textActions={{
          renderedToggle: rendered.toggle,
          showWrapToggle: display.showsRawText,
          wordWrap,
          onToggleWrap: () => setWordWrapOverride(!wordWrap),
          onCopy: contentsCopy.onCopy,
          isCopied: contentsCopy.isCopied,
        }}
        fileActions={{
          onReload: fileRefresh.onReload,
          onOpenInBrowser: browser.browserAction(preview),
          onToggleExplorer: explorer.toggleExplorer,
          explorerOpen: explorer.explorerOpen,
        }}
      />
      <FilePreviewNotices
        preview={preview}
        rendered={rendered}
        attachmentOpen={attachmentOpen}
        sizeFormat={sizeFormat}
      />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <FilePreviewContentColumn
          visible={Boolean(previewPath)}
          showFocusTarget={display.mayOpenEditor}
          focusRef={contentFocusRef}
          onFocusContent={onFocusContent}
        >
          <FilePreviewBody
            panel={{ ...panel, onPendingChange: handlePendingChange }}
            preview={preview}
            rendered={rendered}
            showsLargeText={display.showsLargeText}
            copyLargeText={copyLargeText}
            resolvedTheme={resolvedTheme}
            wordWrap={wordWrap}
            fileRefreshRevision={fileRefresh.revision}
            documentActionsTarget={showsHeader ? documentActionsSlot : undefined}
            fileLineReveal={fileLineReveal}
            onEditorChange={handleEditorChange}
          />
        </FilePreviewContentColumn>
        {explorer.showExplorer ? (
          <FilePreviewExplorer
            panel={panel}
            preview={preview}
            preferMarkdown={rendered.preferMarkdown}
            onRefresh={fileRefresh.onExplorerRefresh}
          />
        ) : null}
      </div>
    </div>
  );
}
