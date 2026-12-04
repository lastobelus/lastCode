import { useContext, useRef, useState } from "react";
import { useGT, useMessages } from "gt-react";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { resolveFilePreviewPath } from "./filePreviewMode";
import { PreviewPositionKey, previewPositionKey } from "./previewPosition";
import { useFileDownload } from "./useFileDownload";
import { FilePreviewBody } from "./filePreview/FilePreviewBody";
import { FilePreviewExplorer } from "./filePreview/FilePreviewExplorer";
import { FilePreviewHeader, fileToolbarPaths } from "./filePreview/FilePreviewHeader";
import { FileAccessNotice, FilePreviewNotices } from "./filePreview/FilePreviewNotices";
import {
  useFileBreadcrumbScroll,
  useFilePreviewExplorer,
} from "./filePreview/useFilePreviewExplorer";
import { useFileEditorFocus } from "./filePreview/useFileEditorFocus";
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
    workspaceMutationId,
  } = panel;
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
  const { file, fileAccess, relativePath, previewPath, absolutePath } = preview;
  const [fileRefreshRevision, setFileRefreshRevision] = useState(0);
  const [documentActionsSlot, setDocumentActionsSlot] = useState<HTMLElement | null>(null);
  const explorer = useFilePreviewExplorer(preview, attachmentOpen, panel.onNavigateFolder);
  const rendered = useRenderedPreview(preview, attachmentOpen, revealLine, revealRequestId);
  const display = filePreviewDisplay(preview, rendered, attachmentOpen);
  const copyLargeText = useRef<(() => Promise<string>) | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const { copyToClipboard, isCopied: hasCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget(previewPath ?? ""),
    onCopy: setCopiedPath,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: error.message,
      }),
  });
  const isCopied = hasCopied && copiedPath === previewPath;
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
  const breadcrumbRef = useFileBreadcrumbScroll(preview.breadcrumbPath, preview.breadcrumbTrail);

  const canRead = fileAccess.canReadFiles || fileAccess.canReadThreadFiles;
  if (!attachmentOpen && !canRead) return <FileAccessNotice {...fileAccess} />;

  const canReloadBrowserFile = previewPath && rendered.renderBrowserFile;
  const reloadBrowserFile = () => {
    setFileRefreshRevision((revision) => revision + 1);
    file.refresh();
  };
  const refreshFromExplorer = () => {
    if (preview.refreshFileRead) file.refresh();
    setFileRefreshRevision((value) => value + 1);
  };
  const { copyableContents } = display;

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
          onCopy:
            copyableContents === null || previewPath === null
              ? null
              : () => copyToClipboard(copyableContents, previewPath),
          isCopied,
        }}
        fileActions={{
          onReload: canReloadBrowserFile ? reloadBrowserFile : null,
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
        <div
          className={cn("min-w-0 flex-1 flex-col overflow-hidden", previewPath ? "flex" : "hidden")}
        >
          {display.mayOpenEditor ? (
            // The 1px focus target passes focus to the editor after the workspace focus check.
            <div
              ref={contentFocusRef}
              tabIndex={-1}
              data-workspace-focus-default
              data-file-content-focus
              aria-label={gt`File contents`}
              className="sr-only"
              onFocus={onFocusContent}
            />
          ) : null}
          <FilePreviewBody
            panel={panel}
            preview={preview}
            rendered={rendered}
            showsLargeText={display.showsLargeText}
            copyLargeText={copyLargeText}
            resolvedTheme={resolvedTheme}
            wordWrap={wordWrap}
            fileRefreshRevision={fileRefreshRevision}
            documentActionsTarget={showsHeader ? documentActionsSlot : undefined}
            fileLineReveal={fileLineReveal}
            onEditorChange={handleEditorChange}
          />
        </div>
        {explorer.showExplorer ? (
          <FilePreviewExplorer
            panel={panel}
            preview={preview}
            preferMarkdown={rendered.preferMarkdown}
            onRefresh={refreshFromExplorer}
          />
        ) : null}
      </div>
    </div>
  );
}
