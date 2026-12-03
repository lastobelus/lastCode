import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { getLocalStorageItem, setLocalStorageItem } from "~/hooks/useLocalStorage";
import { breadcrumbPathOf, retainedBreadcrumbTrail } from "../filePath";
import { shouldShowFileExplorer } from "../filePreviewMode";
import type { FilePreviewPanelProps } from "./types";
import type { FilePreviewFile } from "./useFilePreviewFile";

const FILE_EXPLORER_STORAGE_KEY = "t3code.fileExplorerOpen";

function initialExplorerOpen(): boolean {
  try {
    return getLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, Schema.Boolean) ?? true;
  } catch (error) {
    console.error(error);
    return true;
  }
}

export function useFilePreviewExplorer(
  preview: FilePreviewFile,
  attachmentOpen: boolean,
  onNavigateFolder: FilePreviewPanelProps["onNavigateFolder"],
) {
  const { previewPath, isFolder, breadcrumbTrail, fileAccess } = preview;
  const [explorerOpen, setExplorerOpen] = useState(initialExplorerOpen);
  const showExplorer =
    fileAccess.canReadFiles &&
    shouldShowFileExplorer({ relativePath: previewPath, explorerOpen, attachmentOpen });
  const toggleExplorer = () => {
    setExplorerOpen((current) => {
      const next = !current;
      try {
        setLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, next, Schema.Boolean);
      } catch (error) {
        console.error(error);
      }
      return next;
    });
  };

  const navigateToFolder = (crumbPath: string) => {
    // Retain the path spelling used by the folder tab.
    const inTrail = breadcrumbTrail !== null && breadcrumbPathOf(breadcrumbTrail) === crumbPath;
    const path = inTrail ? breadcrumbTrail : crumbPath;
    onNavigateFolder(path, retainedBreadcrumbTrail(breadcrumbTrail ?? undefined, path), !isFolder);
  };

  return { explorerOpen, showExplorer, toggleExplorer, navigateToFolder };
}

export function useFileBreadcrumbScroll(
  breadcrumbPath: string | null,
  breadcrumbTrail: string | null,
) {
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the breadcrumb DOM so the deepest and current crumbs are in view after commit
  useEffect(() => {
    const crumbs = breadcrumbRef.current?.querySelectorAll<HTMLElement>("[data-file-crumb]");
    // Show the deepest crumb when it fits, but never at the cost of the current one.
    crumbs?.[crumbs.length - 1]?.scrollIntoView({ block: "nearest", inline: "end" });
    breadcrumbRef.current
      ?.querySelector<HTMLElement>("[data-current-file-crumb='true']")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new path or trail scrolls the current crumb back into view.
  }, [breadcrumbPath, breadcrumbTrail]);
  return breadcrumbRef;
}
