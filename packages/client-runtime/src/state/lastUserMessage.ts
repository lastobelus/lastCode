import type { OrchestrationV2LastUserMessageTarget } from "@t3tools/contracts/orchestrationV2";
import type { ThreadHistoryMeta } from "./threadHistoryMerge.ts";

export type LastUserMessageDirection = "up" | "down";

export function crossesHistoryGap(
  gaps: Iterable<string | null>,
  indexByKey: (key: string) => number | undefined,
  a: number,
  b: number,
): boolean {
  const first = Math.min(a, b);
  const last = Math.max(a, b);
  for (const key of gaps) {
    const seam = key === null ? undefined : indexByKey(key);
    if (seam !== undefined && seam > first && seam <= last) return true;
  }
  return false;
}

export function resolveLastUserMessageDirection(input: {
  readonly viewportTop: number;
  readonly viewportBottom: number;
  readonly targetTop: number | null;
  readonly targetBottom: number | null;
  readonly distanceMeasured: boolean;
  readonly offscreenDirection: LastUserMessageDirection | null;
}): LastUserMessageDirection | null {
  const { viewportTop, viewportBottom, targetTop, targetBottom } = input;
  const pageHeight = viewportBottom - viewportTop;
  if (pageHeight <= 0) return null;
  if (targetTop !== null && targetBottom !== null) {
    if (targetTop < viewportBottom && targetBottom > viewportTop) return null;
    if (input.distanceMeasured) {
      if (viewportTop - targetBottom > pageHeight) return "up";
      if (targetTop - viewportBottom > pageHeight) return "down";
      return null;
    }
  }
  return input.offscreenDirection;
}

export function lastUserMessageHistoryRange(
  target: Pick<OrchestrationV2LastUserMessageTarget, "ordinal">,
  history: Pick<ThreadHistoryMeta, "gaps">,
): { readonly detach: true; readonly gapSeamItemId?: string; readonly fromTop?: true } {
  const gap = history.gaps?.find(
    (candidate) => target.ordinal > candidate.afterOrdinal && target.ordinal < candidate.ordinal,
  );
  return gap === undefined
    ? { detach: true, fromTop: true }
    : { detach: true, gapSeamItemId: gap.seamItemId };
}
