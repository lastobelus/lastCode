export function undoRowVisible(revision: number, before: number) {
  return revision === before || revision === before + 1;
}
