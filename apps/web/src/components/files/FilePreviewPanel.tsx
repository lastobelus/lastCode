import { useRightPanelStore } from "~/rightPanelStore";
import { useGT, useMessages } from "gt-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useContext, useRef, useState, type ReactNode } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { useFileDownload } from "./useFileDownload";
import { PreviewPositionKey, previewPositionKey } from "./previewPosition";
import { resolveFilePreviewPath } from "./filePreviewMode";
import { WorkspaceDocumentPreview } from "./filePreview/WorkspaceDocumentPreview";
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

/**
 * A document preview that stays mounted, at the size it had, while the panel shows another
 * file. Hidden, it keeps the revision it last showed, so it reloads only once it is read again.
 */
function KeptWorkspaceDocument(props: {
  readonly shown: boolean;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
  readonly children: (revision: {
    readonly workspaceMutationId: string | null;
    readonly refreshRevision: number;
  }) => ReactNode;
}) {
  const live = {
    workspaceMutationId: props.workspaceMutationId,
    refreshRevision: props.refreshRevision,
  };
  const [latest, setLatest] = useState(live);
  if (
    props.shown &&
    (latest.workspaceMutationId !== live.workspaceMutationId ||
      latest.refreshRevision !== live.refreshRevision)
  ) {
    setLatest(live);
  }
  return (
    <div
      inert={!props.shown}
      className={
        props.shown
          ? "contents"
          : "pointer-events-none invisible absolute inset-0 flex flex-col overflow-hidden"
      }
    >
      {props.children(props.shown ? live : latest)}
    </div>
  );
}

function FilePreviewPanelContent(panel: FilePreviewPanelProps) {
  const {
    environmentId,
    cwd,
    attachment,
    relativePath: requestedPath,
    threadRef,
    dialog = false,
    revealLine,
    revealRequestId,
    onPendingChange,
    onSettleReveal,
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
  const keptDocuments = attachmentOpen ? [] : (panel.keptDocumentPaths ?? []);
  const showsKeptDocument = previewPath !== null && keptDocuments.includes(previewPath);
  const [documentActionsSlot, setDocumentActionsSlot] = useState<HTMLElement | null>(null);
  const explorer = useFilePreviewExplorer(preview, attachmentOpen, panel.onNavigateFolder, dialog);
  const rendered = useRenderedPreview(preview, attachmentOpen, revealLine, revealRequestId, dialog);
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
          renderedToggle: rendered.toggle
            ? {
                ...rendered.toggle,
                onPress: () => {
                  if (!rendered.toggle) return;
                  if (!rendered.toggle.pressed && requestedPath !== null && !attachmentOpen) {
                    if (onSettleReveal) {
                      onSettleReveal(requestedPath, revealRequestId);
                    } else if (!dialog) {
                      useRightPanelStore
                        .getState()
                        .settleFileReveal(threadRef, requestedPath, revealRequestId);
                    }
                  }
                  rendered.toggle.onPress();
                },
              }
            : null,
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
        environmentId={environmentId}
        cwd={cwd}
        onPendingChange={handlePendingChange}
        preview={preview}
        rendered={rendered}
        attachmentOpen={attachmentOpen}
        sizeFormat={sizeFormat}
      />
      <div
        className={cn(
          "flex min-h-0 flex-1 overflow-hidden",
          keptDocuments.length > 0 && "relative",
        )}
      >
        <FilePreviewContentColumn
          visible={Boolean(previewPath)}
          keepsDocuments={keptDocuments.length > 0}
          showFocusTarget={display.mayOpenEditor}
          focusRef={contentFocusRef}
          onFocusContent={onFocusContent}
        >
          {keptDocuments.map((path) => {
            const shown = path === previewPath;
            return (
              <KeptWorkspaceDocument
                key={path}
                shown={shown}
                workspaceMutationId={workspaceMutationId}
                refreshRevision={fileRefresh.revision}
              >
                {(revision) => (
                  <WorkspaceDocumentPreview
                    key={`${environmentId}:${threadRef.threadId}:${resolvePathLinkTarget(path, cwd)}`}
                    environmentId={environmentId}
                    threadRef={threadRef}
                    draft={typeof panel.composerDraftTarget === "string"}
                    document
                    sourceOnly={false}
                    absolutePath={resolvePathLinkTarget(path, cwd)}
                    workspaceRoot={cwd}
                    name={path.split(/[\\/]/).at(-1) || path}
                    workspaceMutationId={revision.workspaceMutationId}
                    refreshRevision={revision.refreshRevision}
                    // Only the shown document draws its actions in the panel's header.
                    actionsTarget={showsHeader ? (shown ? documentActionsSlot : null) : undefined}
                  />
                )}
              </KeptWorkspaceDocument>
            );
          })}
          {showsKeptDocument ? null : (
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
          )}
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
