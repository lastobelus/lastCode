import {
  hostedPreviewNavigationUrl,
  type PreparedHostedPreview,
} from "@t3tools/client-runtime/preview-hosting";
import { getMessages, msg } from "gt-react";
import type { AssetResource } from "@t3tools/contracts/assets";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { fileAssetResourceForAccess } from "@t3tools/client-runtime/state/assets";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { ensureDesktopBrowserTab } from "~/browser/desktopBrowserDemand";
import { rendersServerTabNatively } from "~/browser/previewRuntime";
import { preparedPreviewOpenTarget } from "~/browser/preparedPreviewOpenTarget";
import { requestHostedPreviewRefresh } from "~/browser/hostedPreviewRefresh";
import { prepareHostedPreview } from "~/components/preview/previewHostingRecovery";
import { previewBridge } from "~/components/preview/previewBridge";
import { resolveAssetUrl } from "~/assets/assetUrls";
import {
  BrowserPreviewUnavailableError,
  isBrowserPreviewFile,
  openPreparedUrlInPreview,
  type OpenPreviewMutation,
  type openFileInPreview,
} from "~/browser/openFileInPreview";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { readThreadPreviewState } from "~/previewStateStore";
import { startPanelOpen, useRightPanelStore } from "~/rightPanelStore";
import { assetEnvironment } from "~/state/assets";
import { readProjects, readThreadShell } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { readEnvironmentScope, readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  type HandoffEntry,
  handoffBrowserTarget,
  handoffTargetKey,
  recordHandoff,
  rememberHandoffBrowser,
  handoffUrlsEqual,
} from "./handoffsStore";

/** A browser tab that navigated away must not be hijacked when reopening a handoff. */
function findHandoffBrowser(
  ref: ScopedThreadRef,
  entry: HandoffEntry,
  prepared?: PreparedHostedPreview,
): string | undefined {
  const state = readThreadPreviewState(ref);
  for (const snapshot of Object.values(state.sessions)) {
    if (snapshot.navStatus._tag === "Idle") continue;
    if (
      prepared !== undefined &&
      entry.target.kind === "url" &&
      preparedPreviewOpenTarget(ref.environmentId, prepared, entry.target.url, snapshot.profileId)
        .browserHost === "environment" &&
      snapshot.backingPage !== "server"
    ) {
      continue;
    }
    const url = snapshot.navStatus.url;
    if (
      entry.target.kind === "url" &&
      (handoffUrlsEqual(url, entry.target.url) ||
        (prepared !== undefined &&
          (handoffUrlsEqual(url, prepared.url) ||
            (prepared.localUrl !== undefined && handoffUrlsEqual(url, prepared.localUrl)))))
    )
      return snapshot.tabId;
    const binding = handoffBrowserTarget(ref, snapshot.tabId);
    if (
      binding &&
      handoffUrlsEqual(binding.url, url) &&
      handoffTargetKey(binding.target) === entry.id
    )
      return snapshot.tabId;
  }
  return undefined;
}

interface HandoffOpenOperations {
  openPreview: OpenPreviewMutation;
  createAssetUrl: Parameters<typeof openFileInPreview>[0]["createAssetUrl"];
}

function rendersHandoffBrowserNatively(
  ref: ScopedThreadRef,
  snapshot: PreviewSessionSnapshot | undefined,
) {
  return Boolean(
    previewBridge &&
    (snapshot?.runtime !== "server" ||
      rendersServerTabNatively(
        ref.environmentId,
        appAtomRegistry.get(primaryEnvironmentIdAtom),
        snapshot,
      )),
  );
}

async function navigateHandoffBrowser(
  ref: ScopedThreadRef,
  tabId: string,
  url: string,
  serverUrl = url,
) {
  const snapshot = readThreadPreviewState(ref).sessions[tabId];
  const native = rendersHandoffBrowserNatively(ref, snapshot);
  if (snapshot?.runtime === "server" && !native) {
    // Streamed tabs require their existing viewer's control channel. Keep the
    // intent until that viewer can send it, and mint navigation access there.
    requestHostedPreviewRefresh(ref, tabId, serverUrl);
  } else if (native && previewBridge) {
    const runtimeTabId = previewRuntimeTabId(ref, readThreadPreviewState(ref).serverEpoch, tabId);
    await ensureDesktopBrowserTab(runtimeTabId);
    // Native navigation mirrors its resulting URL back to the server.
    await previewBridge.navigate(runtimeTabId, url);
  } else {
    throw new BrowserPreviewUnavailableError({
      message: "The integrated browser is unavailable in this runtime.",
    });
  }
}

export async function openHandoff(
  ref: ScopedThreadRef,
  entry: HandoffEntry,
  { openPreview, createAssetUrl }: HandoffOpenOperations,
): Promise<void> {
  const openPanel = startPanelOpen();
  try {
    const panels = useRightPanelStore.getState();
    const target = entry.target;
    if (target.kind === "pull-request") {
      panels.openPullRequest(ref, target);
    } else if (target.kind === "url") {
      const prepared = await prepareHostedPreview(ref, target.url, "resource");
      const existing = findHandoffBrowser(ref, entry, prepared);
      if (existing) {
        const snapshot = readThreadPreviewState(ref).sessions[existing];
        const streamed =
          snapshot?.runtime === "server" && !rendersHandoffBrowserNatively(ref, snapshot);
        if (prepared.restarted || snapshot?.navStatus._tag === "LoadFailed") {
          const navigation = streamed ? prepared : await prepareHostedPreview(ref, target.url);
          // Navigation access can take time; a newer user navigation wins.
          if (findHandoffBrowser(ref, entry, prepared) !== existing) return;
          await navigateHandoffBrowser(
            ref,
            existing,
            hostedPreviewNavigationUrl(navigation),
            prepared.localUrl ?? target.url,
          );
        }
        rememberHandoffBrowser(
          ref,
          existing,
          target,
          snapshot?.navStatus._tag === "Idle" || snapshot === undefined
            ? prepared.url
            : snapshot.navStatus.url,
        );
        openPanel(() => panels.openBrowser(ref, existing));
      } else {
        const result = await openPreparedUrlInPreview(
          {
            threadRef: ref,
            url: target.url,
            openPreview,
            openPanel,
            onOpened: (tabId) => {
              const snapshot = readThreadPreviewState(ref).sessions[tabId];
              rememberHandoffBrowser(
                ref,
                tabId,
                target,
                snapshot === undefined || snapshot.navStatus._tag === "Idle"
                  ? prepared.url
                  : snapshot.navStatus.url,
              );
            },
          },
          await prepareHostedPreview(ref, target.url),
        );
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      }
    } else {
      const thread = readThreadShell(ref);
      const project = readProjects().find(
        (project) =>
          project.environmentId === ref.environmentId && project.id === thread?.projectId,
      );
      const workspaceRoot = thread?.worktreePath ?? project?.workspaceRoot;
      const browserFile = target.kind === "file" && isBrowserPreviewFile(target.path);
      const existing = findHandoffBrowser(ref, entry);
      // Refresh the same asset query used by the Files pane, even when its tab
      // already exists. An old cached capability must not survive a reopen.
      if (browserFile || target.kind === "attachment") {
        const resource: AssetResource =
          target.kind === "attachment"
            ? {
                _tag: "attachment",
                attachmentId: target.attachment.id,
                fileName: target.attachment.name,
                mimeType: target.attachment.mimeType,
                disposition: "inline",
              }
            : {
                _tag:
                  mediaFileReference(target.path, workspaceRoot).relativePath !== undefined
                    ? "workspace-file"
                    : "media-file",
                threadId: ref.threadId,
                path: target.path,
              };
        const result = await createAssetUrl({
          environmentId: ref.environmentId,
          input: {
            resource: fileAssetResourceForAccess(
              resource,
              readEnvironmentScope(ref.environmentId, AuthFilesystemReadScope),
            ),
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        if (existing) {
          const connection = readPreparedConnection(ref.environmentId);
          const url = connection
            ? resolveAssetUrl(connection.httpBaseUrl, result.value.relativeUrl)
            : null;
          if (!url) throw new Error("The environment is not connected.");
          await navigateHandoffBrowser(ref, existing, url);
          rememberHandoffBrowser(ref, existing, target, url);
        }
      }
      if (existing) openPanel(() => panels.openBrowser(ref, existing));
      else if (target.kind === "file")
        panels.openFile(
          ref,
          mediaFileReference(target.path, workspaceRoot).relativePath ?? target.path,
          target.line,
        );
      else panels.openAttachment(ref, target.attachment);
    }
    recordHandoff(ref, entry.target);
  } catch (error) {
    const m = await getMessages();
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Unable to open handoff")),
        description: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

export function useOpenHandoff() {
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  return (ref: ScopedThreadRef, entry: HandoffEntry) =>
    openHandoff(ref, entry, { openPreview, createAssetUrl });
}
