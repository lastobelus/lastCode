const listenersByDraft = new Map<string, Set<() => void>>();

export function notifyDraftWorkComplete(draftKey: string): void {
  listenersByDraft.get(draftKey)?.forEach((listener) => listener());
}

export function subscribeDraftWorkCompletion(draftKey: string, listener: () => void) {
  const listeners = listenersByDraft.get(draftKey) ?? new Set<() => void>();
  listenersByDraft.set(draftKey, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByDraft.delete(draftKey);
  };
}
