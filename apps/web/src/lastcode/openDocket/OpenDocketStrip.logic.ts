export function undoRowVisible(revision: number, before: number) {
  return revision === before || revision === before + 1;
}

export function isOpenAskEscapeTarget(panel: HTMLElement, target: EventTarget | null): boolean {
  const doc = panel.ownerDocument;
  if (target === doc.body)
    return doc !== document || panel.closest("[data-side-chat-pane]") === null;
  const Element = doc.defaultView?.Element;
  if (Element === undefined || !(target instanceof Element)) return false;
  const chat = panel.closest("[data-chat-column]");
  return (
    panel.closest('[data-chat-composer-stack="true"]')?.contains(target) === true ||
    (chat !== null &&
      target.closest("[data-chat-column]") === chat &&
      target.closest("[data-chat-conversation]") !== null)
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
