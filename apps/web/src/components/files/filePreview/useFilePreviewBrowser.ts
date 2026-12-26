import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope, AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { isBrowserPreviewFile, openFileInPreview } from "~/browser/openFileInPreview";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { fileManagerActionForPath } from "~/components/chat/OpenInPicker.logic";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { hasFileHandoff, recordKnownFileHandoff } from "~/handoffs/handoffsStore";
import { useRemoteOpenState } from "~/remoteOpen";
import { assetEnvironment } from "~/state/assets";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "~/state/environments";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { previewEnvironment } from "~/state/preview";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import type { FilePreviewPanelProps } from "./types";
import type { FilePreviewFile } from "./useFilePreviewFile";

export function useFilePreviewBrowser(
  { environmentId, threadRef, cwd, attachment }: FilePreviewPanelProps,
  gt: ReturnType<typeof useGT>,
) {
  const m = useMessages();
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(environmentId);
  const canRevealInFileManager = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.shellRevealInFileManager === true,
  );
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const previewAvailable = usePreviewAvailable(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });

  const openFileInBrowser = async (absolutePath: string, httpBaseUrl: string) => {
    const result = await openFileInPreview({
      threadRef,
      filePath: absolutePath,
      workspaceRoot: cwd,
      canReadFiles: readEnvironmentScope(environmentId, AuthFilesystemReadScope),
      httpBaseUrl,
      createAssetUrl,
      openPreview,
    });
    if (result._tag === "Success") {
      if (hasFileHandoff(threadRef, absolutePath)) {
        recordKnownFileHandoff(threadRef, absolutePath);
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Unable to open file in browser`,
        description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
      }),
    );
  };

  return {
    browserAction({ previewPath, absolutePath, kind, fileAccess }: FilePreviewFile) {
      const canRead = fileAccess.canReadFiles || fileAccess.canReadThreadFiles;
      const isWorkspaceFile = attachment === undefined && !kind.isVideo;
      const canOpen = canRead && canOperatePreview && previewAvailable && isWorkspaceFile;
      if (!canOpen || previewPath === null || !isBrowserPreviewFile(previewPath)) return null;
      return () => {
        if (absolutePath && environmentHttpBaseUrl) {
          void openFileInBrowser(absolutePath, environmentHttpBaseUrl);
        }
      };
    },
    openInPath(absolutePath: string | null) {
      const localEnvironment =
        environmentId === primaryEnvironmentId || environmentId === hostEnvironmentId;
      return localEnvironment || remoteOpenState.mode !== "local-exec" ? absolutePath : null;
    },
    fileManagerAction({ relativePath, file }: FilePreviewFile) {
      // A folder linked in chat reads as a file until the read settles.
      return fileManagerActionForPath({
        isFolder: relativePath === null || file.isNotFile,
        isSettled: file.data !== null || file.error !== null,
        canReveal: canRevealInFileManager,
      });
    },
  };
}
