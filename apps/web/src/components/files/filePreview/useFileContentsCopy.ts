import { useState } from "react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages } from "gt-react";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { toastManager } from "~/components/ui/toast";

export function useFileContentsCopy(previewPath: string | null, contents: string | null) {
  const gt = useGT();
  const messages = useMessages();
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget(previewPath ?? ""),
    onCopy: setCopiedPath,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: thrownErrorMessage(error, messages) ?? error.message,
      }),
  });
  return {
    onCopy:
      contents === null || previewPath === null
        ? null
        : () => copyToClipboard(contents, previewPath),
    isCopied: isCopied && copiedPath === previewPath,
  };
}
