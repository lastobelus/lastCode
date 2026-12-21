import { useRef } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import type { FileEditor } from "./EditableFileSurface";

export function useFileEditorFocus(revealLine: number | null) {
  const contentFocusRef = useRef<HTMLDivElement>(null);
  const fileEditorRef = useRef<FileEditor | null>(null);
  const focusEditorFromContent = () => {
    const editor = fileEditorRef.current;
    const content = contentFocusRef.current;
    if (!editor || content === null || content.ownerDocument.activeElement !== content) return;
    // Without a caret the editor focuses with no selection and typing uses the browser's old selection.
    const hasCaret = Boolean(editor.getViewState().selections?.length);
    editor.focus(
      hasCaret
        ? { preventScroll: true }
        : { preventScroll: true, lineNumber: revealLine ?? "first-visible" },
    );
  };
  const handleEditorChange = useStableCallback((editor: FileEditor | null) => {
    fileEditorRef.current = editor;
    focusEditorFromContent();
  });
  return {
    contentFocusRef,
    handleEditorChange,
    onFocusContent: () => queueMicrotask(focusEditorFromContent),
  };
}

export function focusEditorOnTreeRowClickOrEnter(event: {
  nativeEvent: Event;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}) {
  const modified = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
  if (modified) return;
  const row = event.nativeEvent
    .composedPath()
    .find(
      (node): node is Element =>
        node instanceof Element && node.matches('[role="treeitem"][data-item-path]'),
    );
  const path = row?.getAttribute("data-item-path");
  if (!path || path.endsWith("/")) return;
  requestWorkspaceFocus(
    { area: "panel", selector: "[data-file-content-focus]" },
    row?.ownerDocument,
  );
}
