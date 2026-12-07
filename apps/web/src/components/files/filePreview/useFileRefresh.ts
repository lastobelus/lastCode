import { useState } from "react";
import type { FilePreviewFile } from "./useFilePreviewFile";

export function useFileRefresh(
  { file, previewPath, refreshFileRead }: FilePreviewFile,
  renderBrowserFile: boolean,
) {
  const [revision, setRevision] = useState(0);
  const reloadBrowserFile = () => {
    setRevision((value) => value + 1);
    file.refresh();
  };
  return {
    revision,
    onReload: previewPath && renderBrowserFile ? reloadBrowserFile : null,
    onExplorerRefresh: () => {
      if (refreshFileRead) file.refresh();
      setRevision((value) => value + 1);
    },
  };
}
