import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { caretLineDirection } from "~/composer-text-direction";
import { isThreadNavigationShortcut } from "~/keybindings";
import { isMacPlatform } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "~/state/server";

type SelectionBoundary = "lineboundary" | "documentboundary";

const macCommandBoundaries = new Map<string, SelectionBoundary>([
  ["ArrowLeft", "lineboundary"],
  ["ArrowRight", "lineboundary"],
  ["ArrowUp", "documentboundary"],
  ["ArrowDown", "documentboundary"],
]);

function macBoundaryForKey(event: KeyboardEvent): SelectionBoundary | undefined {
  if (event.altKey || event.ctrlKey || event.isComposing) return;
  if (event.metaKey) return macCommandBoundaries.get(event.key);
  if (event.key === "Home" || event.key === "End") return "lineboundary";
}

function backwardArrow(view: EditorView) {
  return caretLineDirection(view.state) === "rtl" ? "ArrowRight" : "ArrowLeft";
}

function modifyBoundarySelection(
  selection: Selection,
  alter: "extend" | "move",
  direction: "backward" | "forward",
  boundary: SelectionBoundary,
) {
  for (;;) {
    const { focusNode, focusOffset } = selection;
    selection.modify(alter, direction, boundary);
    if (
      direction === "backward" ||
      !focusNode ||
      selection.focusNode !== focusNode ||
      selection.focusOffset !== focusOffset
    ) {
      return;
    }

    // Chromium can stall just before a chip at the start of a line.
    const chip = focusNode.childNodes.item(focusOffset);
    if (!isElementOfAnyWindow(chip) || !("isContentEditable" in chip) || chip.isContentEditable) {
      return;
    }
    if (alter === "extend") selection.extend(focusNode, focusOffset + 1);
    else selection.collapse(focusNode, focusOffset + 1);
  }
}

function moveToMacBoundary(
  view: EditorView,
  event: KeyboardEvent,
  boundary: SelectionBoundary,
  richText: boolean,
): boolean | undefined {
  if (
    isThreadNavigationShortcut(event, appAtomRegistry.get(primaryServerKeybindingsAtom), {
      context: { editableFocus: true },
    })
  ) {
    return false;
  }
  const selection = view.dom.ownerDocument.getSelection();
  if (!selection?.anchorNode || !view.dom.contains(selection.anchorNode)) return;
  if (typeof selection.modify !== "function") return;

  const backward =
    event.key === "Home" || event.key === "ArrowUp" || event.key === backwardArrow(view);
  event.preventDefault();
  event.stopPropagation();
  modifyBoundarySelection(
    selection,
    event.shiftKey ? "extend" : "move",
    backward ? "backward" : "forward",
    boundary,
  );
  if (selection.anchorNode && selection.focusNode) {
    const anchor = view.posAtDOM(selection.anchorNode, selection.anchorOffset);
    const head = view.posAtDOM(selection.focusNode, selection.focusOffset);
    const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor, head));
    // A marker has two caret stops at one document position. Keep the outer stop.
    if (richText && tr.selection.empty) {
      const { $head } = tr.selection;
      tr.setStoredMarks((backward ? $head.nodeBefore : $head.nodeAfter)?.marks ?? []);
    }
    view.dispatch(tr.scrollIntoView());
  }
  return true;
}

function stepAcrossChip(view: EditorView, event: KeyboardEvent): true | undefined {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;

  const { $from } = view.state.selection;
  const direction = event.key === backwardArrow(view) ? -1 : 1;
  const adjacent = direction === -1 ? $from.nodeBefore : $from.nodeAfter;
  if (!adjacent?.type.name.startsWith("composer-")) return;

  event.preventDefault();
  event.stopPropagation();
  const target = $from.pos + direction * adjacent.nodeSize;
  const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, target));
  view.dispatch(tr.scrollIntoView());
  return true;
}

function focusPreviousCitationComment(view: EditorView, event: KeyboardEvent): true | undefined {
  if (event.key !== "Tab") return;

  const { $from } = view.state.selection;
  const $citationEnd =
    $from.pos === $from.end() && $from.nodeBefore?.text === " "
      ? view.state.doc.resolve($from.pos - 1)
      : $from;
  const citation = $citationEnd.nodeBefore;
  if (citation?.type.name !== "composer-citation") return;

  const chip = view.nodeDOM($citationEnd.pos - citation.nodeSize);
  if (!isElementOfAnyWindow(chip)) return;
  const button = chip.querySelector<HTMLElement>("[data-citation-comment-trigger]");
  if (!button) return;

  event.preventDefault();
  event.stopPropagation();
  button.focus();
  return true;
}

// False leaves a bound thread shortcut to the app. Undefined continues through the editor's handlers.
export function handleComposerNavigationKey(
  view: EditorView,
  event: KeyboardEvent,
  richText: boolean,
): boolean | undefined {
  const boundary = macBoundaryForKey(event);
  if (
    boundary &&
    isMacPlatform(view.dom.ownerDocument.defaultView?.navigator.platform ?? navigator.platform)
  )
    return moveToMacBoundary(view, event, boundary, richText);

  if (event.altKey || event.metaKey || event.ctrlKey) return;
  if (!view.state.selection.empty) return;
  // Native tab order skips citation comment buttons inside the editor.
  if (event.shiftKey) return focusPreviousCitationComment(view, event);
  if (event.isComposing) return;
  return stepAcrossChip(view, event);
}
