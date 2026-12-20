import { isElementOfAnyWindow } from "../../lib/ownerWindow";

export function isHorizontalWheel(
  deltaY: number,
  wheel?: Pick<WheelEvent, "deltaX" | "shiftKey">,
): boolean {
  // Shift-wheel scrolls sideways; trackpads can add vertical noise to a horizontal swipe.
  return Boolean(wheel?.shiftKey || Math.abs(wheel?.deltaX ?? 0) > Math.abs(deltaY));
}

export function isTimelineScrollTarget(
  target: EventTarget | null,
  timeline: HTMLElement,
  deltaY: number,
  wheel?: Pick<WheelEvent, "deltaX" | "shiftKey">,
): boolean {
  if (!isElementOfAnyWindow(target) || !timeline.contains(target) || deltaY === 0) return false;
  if (isHorizontalWheel(deltaY, wheel)) return false;

  for (
    let element: Element | null = target;
    element && element !== timeline;
    element = element.parentElement
  ) {
    const style = getComputedStyle(element);
    if (style.overflowY !== "auto" && style.overflowY !== "scroll") continue;

    const canScroll =
      deltaY < 0
        ? element.scrollTop > 0
        : element.scrollTop < element.scrollHeight - element.clientHeight;
    if (
      canScroll ||
      style.overscrollBehaviorY === "contain" ||
      style.overscrollBehaviorY === "none"
    ) {
      return false;
    }
  }
  return true;
}

// Sandboxed iframe gestures are invisible to the parent; only their chained scroll arrives.
export function createUpwardScrollDetector(initial: { top: number; maxTop: number }) {
  let baseline = initial;
  return (next: { top: number; maxTop: number; programmatic?: boolean }) => {
    // A shorter scroll range can clamp scrollTop. Count only movement beyond the lost range.
    const lostRange = Math.max(0, baseline.maxTop - next.maxTop);
    const movedUp = baseline.top - next.top - lostRange > 1;
    if (next.programmatic || lostRange > 0 || next.top > baseline.top || movedUp) {
      baseline = next;
    } else {
      // Let subpixel scroll events accumulate without retaining an old scroll range.
      baseline = { top: baseline.top, maxTop: next.maxTop };
    }
    return movedUp && !next.programmatic;
  };
}
