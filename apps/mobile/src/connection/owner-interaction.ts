const listeners = new Set<() => void>();

export function recordMobileOwnerInteraction(): void {
  for (const listener of listeners) listener();
}

export function onMobileOwnerInteraction(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
