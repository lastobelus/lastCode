import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { useClientSettings } from "~/hooks/useSettings";
import { ChunkedMarkdown } from "../ChunkedMarkdown";
import { changeFileSaveSession, useFileSaveSession } from "../fileSaveSessions";
import {
  getOptimisticProjectFileQueryData,
  setProjectFileQueryData,
} from "../projectFilesQueryState";

export function RenderedMarkdownSurface({
  environmentId,
  cwd,
  relativePath,
  contents,
  threadRef,
  workspaceMutationId,
  readOnly,
  onPendingChange,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  relativePath: string;
  contents: string;
  threadRef: ScopedThreadRef;
  workspaceMutationId: string | null;
  readOnly: boolean;
  onPendingChange: (relativePath: string, pending: boolean) => void;
}) {
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const saveTarget = { environmentId, cwd, relativePath };
  useFileSaveSession(saveTarget, onPendingChange);
  const onTaskListChange = readOnly
    ? undefined
    : ({ markerOffset, checked }: { readonly markerOffset: number; readonly checked: boolean }) => {
        const currentContents =
          getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? contents;
        const nextContents = setMarkdownTaskChecked(currentContents, markerOffset, checked);
        if (nextContents === currentContents) return;
        setProjectFileQueryData(environmentId, cwd, relativePath, nextContents, currentContents);
        changeFileSaveSession(saveTarget, nextContents);
      };

  return (
    <ChunkedMarkdown
      {...splitMarkdown(contents, undefined, { math, mathHtmlBlocks: true })}
      cwd={cwd}
      relativePath={relativePath}
      threadRef={threadRef}
      workspaceMutationId={workspaceMutationId}
      onTaskListChange={onTaskListChange}
    />
  );
}
