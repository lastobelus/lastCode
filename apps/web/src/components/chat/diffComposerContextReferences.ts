export function diffComposerContextReferences<T>(
  referenced: ReadonlySet<string>,
  live: readonly T[],
  { idOf, retained }: { idOf: (record: T) => string; retained: ReadonlyMap<string, T> },
) {
  const liveIds = new Set<string>();
  const kept: T[] = [];
  const removed: T[] = [];
  for (const record of live) {
    const id = idOf(record);
    liveIds.add(id);
    if (referenced.has(id)) kept.push(record);
    else removed.push(record);
  }
  const restored: T[] = [];
  for (const id of referenced) {
    if (liveIds.has(id)) continue;
    const record = retained.get(id);
    if (record !== undefined) restored.push(record);
  }
  return { kept, removed, restored };
}
