import { Link } from "@tanstack/react-router";
import {
  shouldShowLoadEarlierControl,
  type ThreadHistoryMeta,
} from "@t3tools/client-runtime/state/threads";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { videoMimeType } from "@t3tools/shared/video";
import { T, useGT } from "gt-react";
import { lazy, Suspense, useState } from "react";
import { useAssetUrls } from "~/assets/assetUrls";
import { resolveFileAttachmentUrl } from "~/components/ChatView.logic";
import { useCommandOutputStreaming } from "~/components/chat/CommandOutputPanel";
import { ExpandedImageDialog } from "~/components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { HtmlRenderFrame } from "~/components/chat/HtmlRenderFrame";
import type { MessagesTimelineHistoryControls } from "~/components/chat/MessagesTimeline";
import { ReadOnlyThreadTimeline } from "~/components/chat/ReadOnlyThreadTimeline";
import type { TimelineRow, TurnItemSource } from "~/components/chat/timelineRowContext";
import { FileSurfaceLoading } from "~/components/files/fileSurfaceChrome";
import { toastManager } from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { assetEnvironment } from "~/state/assets";
import { orchestrationEnvironment } from "~/state/orchestration";
import { readPreparedConnection } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { buildThreadRouteParams } from "~/threadRoutes";
import type { ChatFileAttachment } from "~/types";

const AttachmentFilePreview = lazy(() =>
  import("~/components/files/AttachmentFilePreview").then((module) => ({
    default: module.AttachmentFilePreview,
  })),
);

function timelineAttachmentResources(items: OrchestrationV2ThreadProjection["visibleTurnItems"]) {
  const resources = new Map<string, Extract<AssetResource, { _tag: "attachment" }>>();
  for (const { item } of items) {
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    for (const attachment of item.attachments ?? []) {
      if (attachment.type === "image") {
        resources.set(attachment.id, { _tag: "attachment", attachmentId: attachment.id });
      } else if (attachment.type === "file") {
        const mimeType = videoMimeType(attachment);
        if (mimeType) {
          resources.set(attachment.id, {
            _tag: "attachment",
            attachmentId: attachment.id,
            fileName: attachment.name,
            mimeType,
          });
        }
      }
    }
  }
  return Array.from(resources.values());
}

export function ConnectedReadOnlyThreadPane({
  threadRef,
  projection,
  history,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly history: ThreadHistoryMeta;
}) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const canStreamOutput = useCommandOutputStreaming(environmentId);
  const loadEarlier = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    reportFailure: false,
  });
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const resources = timelineAttachmentResources(projection.visibleTurnItems);
  const urls = useAssetUrls(environmentId, resources);
  const [imagePreview, setImagePreview] = useState<ExpandedImagePreview | null>(null);
  const [filePreview, setFilePreview] = useState<ChatFileAttachment | null>(null);
  const attachmentUrls = new Map(
    resources.flatMap(({ attachmentId }, index) => {
      const url = urls[index];
      return url ? [[attachmentId, url] as const] : [];
    }),
  );
  const turnItemSource: TurnItemSource = {
    detail: (input) => orchestrationEnvironment.turnItem({ environmentId, input }),
    ...(canStreamOutput && {
      commandOutput: (input) => orchestrationEnvironment.v2.commandOutput({ environmentId, input }),
    }),
  };
  const gaps = history.gaps ?? [];
  const historyControls: MessagesTimelineHistoryControls | undefined =
    shouldShowLoadEarlierControl(history) || gaps.length > 0
      ? {
          hasMoreHistory: history.hasMoreHistory,
          loading: history.loading,
          error: history.error,
          gaps,
          onLoadEarlier: (throughEntryId) => {
            void loadEarlier({
              environmentId,
              input: {
                threadId,
                ...(throughEntryId === undefined ? {} : { throughEntryId, detach: true }),
              },
            });
          },
          onLoadGap: (gapSeamItemId) =>
            loadEarlier({ environmentId, input: { threadId, gapSeamItemId } }),
        }
      : undefined;
  const downloadAttachment = useStableCallback(async (attachment: ChatFileAttachment) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      toastManager.add({ type: "error", title: gt`The environment is not connected.` });
      return;
    }
    try {
      const href = await resolveFileAttachmentUrl({
        attachment,
        environmentId,
        httpBaseUrl: connection.httpBaseUrl,
        createAssetUrl,
      });
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = attachment.name;
      anchor.click();
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Could not download ${{ name: attachment.name }}`,
      });
    }
  });
  const renderHtml = (row: Extract<TimelineRow, { kind: "html-render" }>) => (
    <HtmlRenderFrame
      key={row.htmlRender.attachmentId}
      environmentId={environmentId}
      htmlRender={row.htmlRender}
      threadRef={undefined}
    />
  );
  return (
    <div
      data-testid="connected-read-only-thread-pane"
      data-chat-canvas
      className="flex h-full min-h-0 flex-col [--chat-lane-inset-end:0px] [--chat-lane-inset-start:0px] [--chat-timeline-gutter:0px]"
    >
      {filePreview ? (
        <Suspense fallback={<FileSurfaceLoading />}>
          <AttachmentFilePreview
            key={filePreview.id}
            name={filePreview.name}
            mimeType={filePreview.mimeType}
            sizeBytes={filePreview.sizeBytes}
            asset={{ environmentId, attachmentId: filePreview.id }}
            htmlRender={filePreview.htmlRender === true}
            onClose={() => setFilePreview(null)}
          />
        </Suspense>
      ) : (
        <ReadOnlyThreadTimeline
          threadKey={`side-panel-${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`}
          projection={projection}
          turnItemSource={turnItemSource}
          historyControls={historyControls}
          deferredWorkThreadRef={threadRef}
          attachmentUrls={() => attachmentUrls}
          onImageExpand={setImagePreview}
          onFileOpen={setFilePreview}
          onFileDownload={downloadAttachment}
          renderHtmlRender={renderHtml}
        >
          {() => (
            <div className="flex shrink-0 items-center gap-2 border-t px-3 py-2 text-xs">
              <span className="shrink-0 text-muted-foreground">
                <T>Read-only</T>
              </span>
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(threadRef)}
                title={projection.thread.title}
                className="min-w-0 truncate rounded-sm text-foreground underline underline-offset-2 hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
              >
                {projection.thread.title}
              </Link>
            </div>
          )}
        </ReadOnlyThreadTimeline>
      )}
      {imagePreview && (
        <ExpandedImageDialog preview={imagePreview} onClose={() => setImagePreview(null)} />
      )}
    </div>
  );
}
