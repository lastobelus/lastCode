import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { getLocalStorageItem, setLocalStorageItem } from "~/hooks/useLocalStorage";
import { observeResize } from "~/lib/observeResize";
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
  dialog: boolean,
) {
  const { previewPath, isFolder, breadcrumbTrail, fileAccess } = preview;
  const [explorerOpen, setExplorerOpen] = useState(() => !dialog && initialExplorerOpen());
  const showExplorer =
    fileAccess.canReadFiles &&
    shouldShowFileExplorer({ relativePath: previewPath, explorerOpen, attachmentOpen });
  const toggleExplorer = () => {
    setExplorerOpen((current) => {
      const next = !current;
      if (dialog) return next;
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
  canRead: boolean,
) {
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the breadcrumb DOM so the deepest and current crumbs are in view after commit and when it narrows
  useEffect(() => {
    const breadcrumbs = breadcrumbRef.current;
    if (!breadcrumbs) return;
    const current = () =>
      breadcrumbs.querySelector<HTMLElement>("[data-current-file-crumb='true']");
    const crumbs = breadcrumbs.querySelectorAll<HTMLElement>("[data-file-crumb]");
    // Show the deepest crumb when it fits, but never at the cost of the current one.
    crumbs[crumbs.length - 1]?.scrollIntoView({ block: "nearest", inline: "end" });
    current()?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // Toolbar actions that appear once the file loads narrow the breadcrumbs; only a shrink
    // that clips a current crumb the user could see scrolls, so widening keeps their place.
    let width = breadcrumbs.getBoundingClientRect().width;
    return observeResize(breadcrumbs, () => {
      const bounds = breadcrumbs.getBoundingClientRect();
      const element = current();
      const crumb = element?.getBoundingClientRect();
      if (
        crumb &&
        bounds.width < width &&
        crumb.left >= bounds.left - 1 &&
        crumb.right <= bounds.left + width + 1 &&
        crumb.right > bounds.right + 1
      ) {
        element?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      width = bounds.width;
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new path or trail re-renders the crumbs, and read access mounts them, so the current one scrolls back into view.
  }, [breadcrumbPath, breadcrumbTrail, canRead]);
  return breadcrumbRef;
}
