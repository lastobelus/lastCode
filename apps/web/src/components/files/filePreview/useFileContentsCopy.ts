import { useState } from "react";
import { useGT } from "gt-react";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { toastManager } from "~/components/ui/toast";

export function useFileContentsCopy(previewPath: string | null, contents: string | null) {
  const gt = useGT();
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget(previewPath ?? ""),
    onCopy: setCopiedPath,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: error.message,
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
