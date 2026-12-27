import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { caretSourceLineDirection } from "~/lastcodeComposerSourceTextDirection";
import { isThreadNavigationShortcut } from "~/keybindings";
import { isMacPlatform } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "~/state/server";

type SelectionBoundary = "lineboundary" | "documentboundary";

const selectionDirections = {
  backward: { adjacentNodeKey: "nodeBefore", step: -1 },
  forward: { adjacentNodeKey: "nodeAfter", step: 1 },
} as const;

type SelectionDirection = keyof typeof selectionDirections;

type MacBoundary = {
  metaKey: boolean;
  unit: SelectionBoundary;
  direction: SelectionDirection | "horizontal";
};

const macBoundaries = new Map<string, MacBoundary>([
  ["Home", { metaKey: false, unit: "lineboundary", direction: "backward" }],
  ["End", { metaKey: false, unit: "lineboundary", direction: "forward" }],
  ["ArrowLeft", { metaKey: true, unit: "lineboundary", direction: "horizontal" }],
  ["ArrowRight", { metaKey: true, unit: "lineboundary", direction: "horizontal" }],
  ["ArrowUp", { metaKey: true, unit: "documentboundary", direction: "backward" }],
  ["ArrowDown", { metaKey: true, unit: "documentboundary", direction: "forward" }],
]);

function macBoundaryForKey(event: KeyboardEvent): MacBoundary | undefined {
  if (event.isComposing) return;
  const boundary = macBoundaries.get(event.key);
  if (boundary?.metaKey === event.metaKey) return boundary;
}

function horizontalArrowDirection(view: EditorView, key: string): SelectionDirection {
  const backwardArrow = caretSourceLineDirection(view.state) === "rtl" ? "ArrowRight" : "ArrowLeft";
  return key === backwardArrow ? "backward" : "forward";
}

function modifyBoundarySelection(
  selection: Selection,
  alter: "extend" | "move",
  direction: SelectionDirection,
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
  boundary: MacBoundary,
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
  if (
    !selection ||
    !view.dom.contains(selection.anchorNode) ||
    typeof selection.modify !== "function"
  ) {
    return;
  }

  const direction =
    boundary.direction === "horizontal"
      ? horizontalArrowDirection(view, event.key)
      : boundary.direction;
  event.preventDefault();
  event.stopPropagation();
  modifyBoundarySelection(selection, event.shiftKey ? "extend" : "move", direction, boundary.unit);

  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (!anchorNode || !focusNode) return true;

  const anchor = view.posAtDOM(anchorNode, anchorOffset);
  const head = view.posAtDOM(focusNode, focusOffset);
  const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor, head));
  // A marker has two caret stops at one document position. Keep the outer stop.
  if (richText && tr.selection.empty) {
    const { $head } = tr.selection;
    tr.setStoredMarks($head[selectionDirections[direction].adjacentNodeKey]?.marks ?? []);
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

function stepAcrossChip(view: EditorView, event: KeyboardEvent): true | undefined {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;

  const { $from } = view.state.selection;
  const { adjacentNodeKey, step } = selectionDirections[horizontalArrowDirection(view, event.key)];
  const adjacent = $from[adjacentNodeKey];
  if (!adjacent?.type.name.startsWith("composer-")) return;

  event.preventDefault();
  event.stopPropagation();
  const target = $from.pos + step * adjacent.nodeSize;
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
  if (event.altKey || event.ctrlKey) return;

  const boundary = macBoundaryForKey(event);
  if (
    boundary &&
    isMacPlatform(view.dom.ownerDocument.defaultView?.navigator.platform ?? navigator.platform)
  )
    return moveToMacBoundary(view, event, boundary, richText);

  if (event.metaKey || !view.state.selection.empty) return;
  // Native tab order skips citation comment buttons inside the editor.
  if (event.shiftKey) return focusPreviousCitationComment(view, event);
  if (event.isComposing) return;
  return stepAcrossChip(view, event);
}
