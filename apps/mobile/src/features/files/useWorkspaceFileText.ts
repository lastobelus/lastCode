import { useAtomValue } from "@effect/atom-react";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectReadFileError, type ProjectReadFileResult } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useMemo, useState } from "react";

import { attachmentTextAtom, noAttachmentText } from "../../lib/attachmentDocument";
import { useShownValue } from "../../lib/useShownValue";
import { useFreshAssetUrl } from "../../state/assets";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { MOBILE_FULL_FILE_MAX_BYTES, useFullFileText } from "./useFullFileText";

const isProjectReadFileError = Schema.is(ProjectReadFileError);

export interface WorkspaceFileTextInput {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly cwd: string | null;
  readonly relativePath: string | null;
  /** Absolute path of the file on the host. */
  readonly targetPath: string | null;
  readonly canReadFiles: boolean;
  readonly canReadLinkedFile: boolean;
  readonly needsFileContents: boolean;
  readonly sizeBytes: number;
}

function useReadFileQuery(input: WorkspaceFileTextInput) {
  const { environmentId, threadId, cwd, relativePath, canReadFiles } = input;
  const enabled =
    (canReadFiles || input.canReadLinkedFile) &&
    environmentId !== null &&
    cwd !== null &&
    relativePath !== null &&
    input.needsFileContents;
  return useEnvironmentQuery(
    enabled
      ? projectEnvironment.readFile({
          environmentId,
          input: {
            cwd,
            relativePath,
            ...(!canReadFiles && threadId !== null ? { linkedThreadId: threadId } : {}),
          },
        })
      : null,
  );
}

function decodedTextResource(file: {
  readonly targetPath: string | null;
  readonly relativePath: string | null;
  readonly threadId: ThreadId | null;
  readonly cwd: string | null;
}): AssetResource | null {
  const { targetPath, relativePath, threadId, cwd } = file;
  if (targetPath === null || relativePath === null) return null;
  if (threadId !== null) {
    return { _tag: "media-file", threadId, path: targetPath, disposition: "attachment" };
  }
  return cwd === null
    ? null
    : { _tag: "draft-workspace-file", cwd, path: relativePath, disposition: "attachment" };
}

// The server reads only UTF-8. Like web, a file it rejects is decoded from its downloaded bytes,
// which covers GBK/GB18030; mobile never saves, so the decoded text cannot rewrite the file.
function useDecodedFileText(
  input: WorkspaceFileTextInput,
  needsDecodedText: boolean,
  revision: number,
) {
  const { environmentId, targetPath, relativePath, threadId, cwd } = input;
  const resource = useMemo(
    () =>
      needsDecodedText ? decodedTextResource({ targetPath, relativePath, threadId, cwd }) : null,
    [needsDecodedText, targetPath, relativePath, threadId, cwd],
  );
  const urlResult = useFreshAssetUrl(environmentId, resource, 0);
  const url = AsyncResult.isSuccess(urlResult) && !urlResult.waiting ? urlResult.value : null;
  const textResult = useAtomValue(
    url !== null && resource !== null
      ? attachmentTextAtom({
          uri: url.url,
          authorizedAt: url.authorizedAt,
          environmentId,
          resource,
          sizeBytes: input.sizeBytes,
          revision,
        })
      : noAttachmentText,
  );
  const text = useShownValue(
    JSON.stringify([environmentId, threadId, cwd, targetPath, revision]),
    AsyncResult.isSuccess(textResult) ? textResult.value : null,
  );
  const pending =
    needsDecodedText &&
    text === null &&
    !AsyncResult.isFailure(textResult) &&
    !AsyncResult.isFailure(urlResult);
  return { text, pending };
}

/** A workspace file's text: the 1 MB preview, upgraded to the full file or decoded from bytes. */
export function useWorkspaceFileText(input: WorkspaceFileTextInput) {
  const fileQuery = useReadFileQuery(input);
  const fileData = fileQuery.data as ProjectReadFileResult | null;
  const [refreshCount, setRefreshCount] = useState(0);
  const fullText = useFullFileText({
    environmentId: input.environmentId,
    threadId: input.threadId,
    absolutePath:
      fileData?.truncated === true && fileData.byteLength <= MOBILE_FULL_FILE_MAX_BYTES
        ? input.targetPath
        : null,
    revision: `${fileData?.byteLength ?? 0}:${refreshCount}`,
  });
  const needsDecodedText =
    isProjectReadFileError(fileQuery.failure) && fileQuery.failure.failure === "binary_file";
  const decoded = useDecodedFileText(input, needsDecodedText, refreshCount);
  // A connection error no longer identifies the file as binary. Keep already decoded text visible.
  const decodedText =
    fileData === null &&
    input.needsFileContents &&
    (needsDecodedText || !isProjectReadFileError(fileQuery.failure))
      ? decoded.text
      : null;
  return {
    /** The path the server resolved, when it differs from the requested one. */
    resolvedPath: fileData?.relativePath ?? null,
    // Until the full text arrives, the 1 MB preview shows with its partial-file notice.
    contents: fullText ?? fileData?.contents ?? decodedText?.text ?? null,
    truncated:
      (fileData?.truncated === true && fullText === null) || decodedText?.truncated === true,
    error: decoded.pending ? null : fileQuery.error,
    refresh: () => {
      setRefreshCount((count) => count + 1);
      return fileQuery.refresh();
    },
  };
}
