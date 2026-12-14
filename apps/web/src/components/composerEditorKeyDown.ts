import { splitBlockKeepMarks } from "@tiptap/pm/commands";
import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { collectMarkdownSourceRanges } from "@t3tools/shared/lastcodeMarkdownSourceRanges";

import { flatToMarkdown, pmToFlat, serializeEditorDoc } from "~/composer-rich-text-doc";
import {
  applyComposerSourceEdit,
  composerLivePreviewKey,
  handleComposerSourceKey,
} from "~/lastcodeComposerLivePreviewTiptap";
import { composerSourceNewline } from "~/lastcodeComposerSourceEdits";
import { resolveComposerSourcePosition } from "~/lastcodeComposerSourceHooks";
import { composerFormattingDelimiterForShortcut } from "~/lastcodeComposerSourceShortcuts";
import { handleComposerNavigationKey } from "./composerEditorNavigation";

type ComposerCommandKeyHandler = (key: string, event: KeyboardEvent) => boolean;

function isCompositionKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function exitClosingSourceDelimiter(view: EditorView, event: KeyboardEvent): boolean {
  if (isCompositionKey(event) || !view.state.selection.empty) return false;
  const delimiter = composerFormattingDelimiterForShortcut(event);
  if (!delimiter) return false;

  const map = serializeEditorDoc(view.state.doc);
  const cursor = flatToMarkdown(map, pmToFlat(map, view.state.selection.from));
  const closing = collectMarkdownSourceRanges(map.value).inline.find((range) => {
    if (cursor !== range.contentTo || range.contentFrom >= range.contentTo) return false;
    const open = map.value.slice(range.from, range.contentFrom);
    const close = map.value.slice(range.contentTo, range.to);
    return open === delimiter && close === delimiter;
  });
  if (!closing) return false;

  event.preventDefault();
  event.stopPropagation();
  const target = resolveComposerSourcePosition(map, { source: closing.to }).document;
  const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, target));
  view.dispatch(tr.scrollIntoView());
  return true;
}

function insertSourceNewline(view: EditorView): boolean | undefined {
  if (!composerLivePreviewKey.getState(view.state)?.enabled) return;
  if (!view.state.selection.empty) return;

  const map = serializeEditorDoc(view.state.doc);
  const source = resolveComposerSourcePosition(map, { document: view.state.selection.from }).source;
  const edit = composerSourceNewline(map.value, source);
  if (!edit) return;

  return applyComposerSourceEdit(
    view,
    {
      value: map.value.slice(0, edit.start) + edit.replacement + map.value.slice(edit.end),
      selection: { from: edit.cursorAfter, to: edit.cursorAfter },
    },
    { from: edit.start, to: edit.end },
  );
}

function handleCommandKey(
  view: EditorView,
  event: KeyboardEvent,
  handler: ComposerCommandKeyHandler | undefined,
): boolean {
  const enter = event.key === "Enter";
  const handled = handler ? handler(event.key, event) : false;
  if (enter || handled) event.preventDefault();
  if (handled) {
    event.stopPropagation();
    return enter ? true : handled;
  }
  if (!enter) return handled;

  return (
    insertSourceNewline(view) ??
    splitBlockKeepMarks(view.state, (tr) => {
      view.dispatch(tr.scrollIntoView());
    })
  );
}

export function handleComposerEditorKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  richText: boolean,
  readCallbacks: () => { onCommandKeyDown: ComposerCommandKeyHandler | undefined },
): boolean {
  const navigation = handleComposerNavigationKey(view, event);
  if (navigation !== undefined) return navigation;

  if (event.key === "Enter") {
    if (isCompositionKey(event)) {
      event.stopPropagation();
      return true;
    }
    if (event.target instanceof HTMLInputElement) {
      event.preventDefault();
      return true;
    }
  }
  if (richText && exitClosingSourceDelimiter(view, event)) return true;
  if (handleComposerSourceKey(view, event)) {
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
  return handleCommandKey(view, event, readCallbacks().onCommandKeyDown);
}
