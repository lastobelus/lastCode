import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { useGT } from "gt-react-native";
import { Platform } from "react-native";

import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import type { MediaActionsSource } from "../../lib/mediaActionsSource";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useMediaActions } from "../../state/mediaActions";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { basename } from "./filePath";
import type { WorkspaceFileKinds } from "./workspaceFileKinds";

type GT = ReturnType<typeof useGT>;
type FileViewMode = "preview" | "source";

export interface FileMenuAction {
  readonly id: string;
  readonly title: string;
  readonly icon: string;
  readonly inline: boolean;
  readonly onPress: () => unknown;
}

export interface FileMenuInput {
  readonly relativePath: string | null;
  readonly cwd: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly kinds: WorkspaceFileKinds;
  readonly activeMode: FileViewMode;
  readonly onSelectMode: (mode: FileViewMode) => void;
  readonly canSelectText: boolean;
  readonly selectingText: boolean;
  readonly onToggleTextSelection: () => void;
  readonly mediaSource: MediaActionsSource | undefined;
  readonly fileContents: string | null;
  readonly fileTruncated: boolean;
  readonly previewUri: string | null;
  readonly assetPreviewUri: string | null;
  readonly assetResource: AssetResource | null;
  readonly refreshAsset: () => Promise<unknown>;
  readonly onOpenFullScreen: (source: FilePreviewSource) => void;
  readonly onReloadPreview: () => void;
}

function viewModeActions(gt: GT, input: FileMenuInput): FileMenuAction[] {
  const { kinds } = input;
  if (!kinds.canPreview || kinds.isImage || kinds.isPreviewOnly) return [];
  return [
    {
      id: "preview",
      title: kinds.delimiter
        ? gt({ context: "file view mode" })`Table`
        : gt({ context: "file view mode" })`Preview`,
      icon: kinds.delimiter ? "tablecells" : "eye",
      inline: true,
      onPress: () => input.onSelectMode("preview"),
    },
    {
      id: "source",
      title: gt({ context: "file view mode, raw source text" })`Source`,
      icon: "doc.text",
      inline: true,
      onPress: () => input.onSelectMode("source"),
    },
  ];
}

function sourceTextActions(
  gt: GT,
  input: FileMenuInput,
  wordWrap: { readonly enabled: boolean; readonly set: (enabled: boolean) => void },
): FileMenuAction[] {
  const actions: FileMenuAction[] = [];
  if (input.activeMode === "source") {
    actions.push({
      id: "word-wrap",
      title: wordWrap.enabled ? gt`Disable word wrap` : gt`Enable word wrap`,
      icon: "text.alignleft",
      inline: false,
      onPress: () => wordWrap.set(!wordWrap.enabled),
    });
  }
  if (input.canSelectText) {
    actions.push({
      id: "select-text",
      title: input.selectingText ? gt`Done selecting` : gt`Select text`,
      icon: "character.cursor.ibeam",
      inline: false,
      onPress: input.onToggleTextSelection,
    });
  }
  return actions;
}

function mediaActionIcon(id: string): string {
  if (id === "save") return "square.and.arrow.up";
  if (id === "save-to-library") return "tray.and.arrow.down";
  return "doc.on.doc";
}

function copyActions(
  gt: GT,
  input: FileMenuInput,
  relativePath: string,
  mediaActions: ReturnType<typeof useMediaActions>["actions"],
): FileMenuAction[] {
  const actions: FileMenuAction[] = input.mediaSource
    ? mediaActions
        .filter(({ id }) => id !== "open-file")
        .map((action) => ({
          id: action.id,
          title: action.title,
          icon: mediaActionIcon(action.id),
          inline: false,
          onPress: action.run,
        }))
    : [
        {
          id: "copy-path",
          title: gt`Copy path`,
          icon: "doc.on.doc",
          inline: false,
          onPress: () =>
            copyTextWithHaptic(
              formatFilePathForClipboard(
                relativePath,
                resolvePathLinkTarget(relativePath, input.cwd ?? ""),
              ),
            ),
        },
      ];
  const { fileContents } = input;
  if (fileContents !== null) {
    actions.push({
      id: "copy-contents",
      title: input.fileTruncated ? gt`Copy preview` : gt`Copy contents`,
      icon: "doc.on.doc",
      inline: false,
      onPress: () => copyTextWithHaptic(fileContents),
    });
  }
  return actions;
}

function pdfSource(input: FileMenuInput, uri: string, name: string): FilePreviewSource {
  const { environmentId, assetResource } = input;
  return {
    kind: "pdf",
    uri,
    name,
    ...(environmentId !== null && assetResource !== null
      ? {
          actionsSource: {
            name,
            mimeType: "application/pdf",
            environmentId,
            resource: assetResource,
          },
        }
      : {}),
  };
}

function openActions(gt: GT, input: FileMenuInput, relativePath: string): FileMenuAction[] {
  const actions: FileMenuAction[] = [];
  const { previewUri, assetPreviewUri, kinds } = input;
  // A workspace path is literal: # and ? belong to the file name, not to a URL.
  if (filePreviewKind({ name: relativePath }) === "pdf" && previewUri !== null) {
    actions.push({
      id: "open-pdf",
      title: gt`Open PDF`,
      icon: "arrow.up.left.and.arrow.down.right",
      inline: false,
      onPress: () => input.onOpenFullScreen(pdfSource(input, previewUri, basename(relativePath))),
    });
  }
  if (kinds.isBrowser && typeof assetPreviewUri === "string") {
    actions.push({
      id: "open-browser",
      title: Platform.OS === "ios" ? gt`Open in Safari` : gt`Open in browser`,
      icon: "safari",
      inline: false,
      onPress: () => tryOpenExternalUrl(assetPreviewUri, "file-preview"),
    });
  }
  if (input.activeMode === "preview" && kinds.isAssetPreview) {
    actions.push({
      id: "refresh",
      title: gt({ context: "verb, reloads the file" })`Refresh`,
      icon: "arrow.clockwise",
      inline: false,
      onPress: async () => {
        if (kinds.isPreviewOnly) await input.refreshAsset();
        input.onReloadPreview();
      },
    });
  }
  return actions;
}

export function useFileMenuActions(input: FileMenuInput): {
  readonly actions: FileMenuAction[];
  readonly saved: boolean;
} {
  const gt = useGT();
  const { appearance, setCodeWordBreak } = useAppearancePreferences();
  const { actions: mediaActions, saved } = useMediaActions(input.mediaSource);
  const { relativePath } = input;
  if (relativePath === null) return { actions: [], saved };
  return {
    actions: [
      ...viewModeActions(gt, input),
      ...sourceTextActions(gt, input, {
        enabled: appearance.codeWordBreak,
        set: setCodeWordBreak,
      }),
      ...copyActions(gt, input, relativePath, mediaActions),
      ...openActions(gt, input, relativePath),
    ],
    saved,
  };
}
