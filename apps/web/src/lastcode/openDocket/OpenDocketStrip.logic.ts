export function undoRowVisible(revision: number, before: number) {
  return revision === before || revision === before + 1;
}

export function isOpenAskEscapeTarget(panel: HTMLElement, target: EventTarget | null): boolean {
  const doc = panel.ownerDocument;
  if (target === doc.body)
    return doc !== document || panel.closest("[data-side-chat-pane]") === null;
  const Element = doc.defaultView?.Element;
  return (
    Element !== undefined &&
    target instanceof Element &&
    panel.closest('[data-chat-composer-stack="true"]')?.contains(target) === true
  );
}

export function openAskPanelHandlesEscape(doc: Document, target: EventTarget | null): boolean {
  return Array.from(doc.querySelectorAll<HTMLElement>("[data-open-ask-panel]")).some((panel) =>
    isOpenAskEscapeTarget(panel, target),
  );
}

export function allowOpenAskEscape(doc: Document, event: KeyboardEvent): boolean {
  return (
    event.key === "Escape" &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    openAskPanelHandlesEscape(doc, event.target)
  );
}
