import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { msg, type M } from "gt-react";
import type { RefObject } from "react";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { readTextFromClipboard, writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import type { TerminalContextSelection } from "~/lib/terminalContext";
import type { readLocalApi } from "~/localApi";
import type { GhosttyTerminalSurface } from "@t3tools/terminal-ghostty/surface";
import { writeSystemMessage } from "./terminalOutput";

interface TerminalMenu {
  readMessages: () => M;
  localApi: ReturnType<typeof readLocalApi>;
  terminalId: string;
  terminalRef: RefObject<GhosttyTerminalSurface | null>;
  selectionActionRequestIdRef: RefObject<number>;
  readTerminalLabel: () => string;
  hasTerminalWriteAccess: () => boolean;
  canAddSelectionToChat: () => boolean;
  handleAddTerminalContext: (selection: TerminalContextSelection) => void;
}

/** Rows of a selection that hold text, from `rowsText` (one line per row): blank rows dragged over add only newlines. */
export function terminalSelectionLineRange(
  startRow: number,
  rowsText: string,
): {
  lineStart: number;
  lineEnd: number;
} {
  const lines = rowsText.replace(/\r\n/g, "\n").split("\n");
  const first = lines.findIndex((line) => line.length > 0);
  const last = lines.findLastIndex((line) => line.length > 0);
  return {
    lineStart: startRow + 1 + Math.max(0, first),
    lineEnd: startRow + 1 + Math.max(0, last),
  };
}

export type TerminalContextMenuAction =
  | "add-to-chat"
  | "copy"
  | "paste"
  | "select-all"
  | "scroll-to-bottom";

function terminalSelectionMenuItems(
  m: M,
  options?: {
    canAddToChat?: boolean;
  },
): ContextMenuItem<"add-to-chat" | "copy">[] {
  return [
    ...(options?.canAddToChat === false
      ? []
      : ([
          { id: "add-to-chat", label: m(msg("Add to chat")) },
        ] satisfies ContextMenuItem<"add-to-chat">[])),
    { id: "copy", label: m(msg("Copy")) },
  ];
}

function terminalContextMenuItems(
  m: M,
  options: {
    hasSelection: boolean;
    canAddToChat?: boolean;
    readOnly?: boolean;
  },
): ContextMenuItem<TerminalContextMenuAction>[] {
  const { hasSelection, canAddToChat = true } = options;
  return [
    ...terminalSelectionMenuItems(m, { canAddToChat }).map((item) => ({
      ...item,
      disabled: !hasSelection,
    })),
    { id: "paste", label: m(msg("Paste")), ...(options.readOnly ? { disabled: true } : {}) },
    { id: "select-all", label: m(msg({ context: "select all terminal text" })`Select all`) },
    { id: "scroll-to-bottom", label: m(msg("Jump to latest")) },
  ];
}

function readSelectionAction({ terminalRef, terminalId, readTerminalLabel }: TerminalMenu): {
  clipboardText: string;
  selection: TerminalContextSelection;
} | null {
  const activeTerminal = terminalRef.current;
  if (!activeTerminal || !activeTerminal.hasSelection()) {
    return null;
  }
  const selectionText = activeTerminal.getSelection();
  const selectionPosition = activeTerminal.getSelectionPosition();
  const normalizedText = selectionText.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
  if (!selectionPosition || normalizedText.length === 0) {
    return null;
  }
  const { lineStart, lineEnd } = terminalSelectionLineRange(
    selectionPosition.start.y,
    activeTerminal.getSelectionRows(),
  );
  return {
    clipboardText: selectionText,
    selection: {
      terminalId,
      terminalLabel: readTerminalLabel(),
      lineStart,
      lineEnd,
      text: normalizedText,
    },
  };
}

function addSelectionToChat(
  menu: TerminalMenu,
  selectionAction: ReturnType<typeof readSelectionAction>,
) {
  if (!selectionAction || !menu.canAddSelectionToChat()) return;
  const { clipboardText } = selectionAction;
  const { handleAddTerminalContext, terminalRef } = menu;
  // Output keeps moving the selected rows while a menu is open, so take
  // the line numbers now, and only if the same text is still selected.
  const current = readSelectionAction(menu);
  if (current?.clipboardText !== clipboardText) return;
  handleAddTerminalContext(current.selection);
  terminalRef.current?.clearSelection();
  terminalRef.current?.focus();
}

function reportIfCurrent(
  { selectionActionRequestIdRef, terminalRef, readMessages }: TerminalMenu,
  requestId: number,
  error: unknown,
  fallback: string,
) {
  if (requestId !== selectionActionRequestIdRef.current) return;
  const activeTerminal = terminalRef.current;
  if (activeTerminal) {
    writeSystemMessage(activeTerminal, thrownErrorMessage(error, readMessages()) ?? fallback);
  }
}

function focusIfCurrent(
  { selectionActionRequestIdRef, terminalRef }: TerminalMenu,
  requestId: number,
) {
  if (requestId === selectionActionRequestIdRef.current) {
    terminalRef.current?.focus();
  }
}

async function copySelection(menu: TerminalMenu, text: string, requestId: number) {
  try {
    await writeTextToClipboard(text, {
      target: "terminal selection",
      unavailableMessage: msg("Clipboard API is unavailable while copying terminal selection."),
      failureMessage: msg("Failed to copy terminal selection to the clipboard."),
    });
  } catch (error) {
    reportIfCurrent(
      menu,
      requestId,
      error,
      menu.readMessages()(msg("Unable to copy terminal selection")),
    );
  }
  focusIfCurrent(menu, requestId);
}

async function pasteFromClipboard(menu: TerminalMenu, requestId: number) {
  const { hasTerminalWriteAccess, terminalRef, selectionActionRequestIdRef } = menu;
  if (!hasTerminalWriteAccess()) return;
  const activeTerminal = terminalRef.current;
  if (!activeTerminal) return;
  try {
    // Let the surface own clipboard reads so paste shortcuts can supersede an in-flight menu paste.
    await activeTerminal.pasteFromClipboard(
      () =>
        readTextFromClipboard({
          target: "terminal input",
          unavailableMessage: msg("Clipboard API is unavailable while reading terminal input."),
          failureMessage: msg("Failed to read terminal input from the clipboard."),
        }),
      () => requestId === selectionActionRequestIdRef.current,
    );
  } catch (error) {
    reportIfCurrent(
      menu,
      requestId,
      error,
      menu.readMessages()(msg("Unable to read the clipboard")),
    );
    return;
  }
  focusIfCurrent(menu, requestId);
}

export async function showTerminalContextMenu(menu: TerminalMenu, event: MouseEvent) {
  const {
    localApi,
    terminalRef,
    selectionActionRequestIdRef,
    canAddSelectionToChat,
    hasTerminalWriteAccess,
  } = menu;
  if (!localApi || !terminalRef.current) return;
  // Prevent default before awaits; native menus offer a permanently disabled Paste over the canvas.
  event.preventDefault();
  selectionActionRequestIdRef.current += 1;
  const selectionAction = readSelectionAction(menu);
  const requestId = selectionActionRequestIdRef.current;
  let clicked: TerminalContextMenuAction | null;
  try {
    clicked = await localApi.contextMenu.show(
      terminalContextMenuItems(menu.readMessages(), {
        hasSelection: selectionAction !== null,
        canAddToChat: canAddSelectionToChat(),
        readOnly: !hasTerminalWriteAccess(),
      }),
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  } catch (error) {
    reportIfCurrent(
      menu,
      requestId,
      error,
      menu.readMessages()(msg("Unable to open the terminal context menu")),
    );
    focusIfCurrent(menu, requestId);
    return;
  }
  if (requestId !== selectionActionRequestIdRef.current || clicked === null) {
    return;
  }
  return runTerminalMenuAction(menu, clicked, selectionAction, requestId);
}

async function runTerminalMenuAction(
  menu: TerminalMenu,
  clicked: TerminalContextMenuAction,
  selectionAction: ReturnType<typeof readSelectionAction>,
  requestId: number,
) {
  const { terminalRef } = menu;
  switch (clicked) {
    case "add-to-chat":
      addSelectionToChat(menu, selectionAction);
      return;
    case "copy":
      if (selectionAction) await copySelection(menu, selectionAction.clipboardText, requestId);
      return;
    case "paste":
      await pasteFromClipboard(menu, requestId);
      return;
    case "select-all":
      terminalRef.current?.selectAll();
      focusIfCurrent(menu, requestId);
      return;
    case "scroll-to-bottom":
      terminalRef.current?.scrollToBottom();
      focusIfCurrent(menu, requestId);
      return;
  }
}
