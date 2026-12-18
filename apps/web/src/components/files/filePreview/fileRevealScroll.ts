import type { VirtualizedFile } from "@pierre/diffs";
import { resolveCenteredFileLineScrollTop } from "../fileLineReveal";

export function resolveRevealScrollTop<Annotation>(
  fileContainer: HTMLElement,
  scrollContainer: HTMLElement,
  instance: VirtualizedFile<Annotation, undefined>,
  line: number,
): number | null {
  const linePosition = instance.getLinePosition(line);
  if (!linePosition) return null;

  const viewport = scrollContainer.getBoundingClientRect();
  const fileTop =
    scrollContainer.scrollTop + fileContainer.getBoundingClientRect().top - viewport.top;
  const root = fileContainer.shadowRoot ?? fileContainer;
  const renderedLine = root
    .querySelector<HTMLElement>(`[data-line="${line}"]`)
    ?.getBoundingClientRect();

  return resolveCenteredFileLineScrollTop({
    scrollTop: scrollContainer.scrollTop,
    scrollHeight: scrollContainer.scrollHeight,
    viewportTop: viewport.top,
    viewportHeight: scrollContainer.clientHeight,
    fileTop,
    estimatedLine: linePosition,
    ...(renderedLine && renderedLine.height > 0
      ? { renderedLine: { top: renderedLine.top, height: renderedLine.height } }
      : {}),
  });
}

/** Hold the reveal target against late focus/restoration scroll resets. */
const REVEAL_GUARD_FRAMES = 20;
const REVEAL_GUARD_TOLERANCE_PX = 2;

export function holdRevealedLine<Annotation>(
  state: { cancelGuard: (() => void) | null; revealedScrollTop: number | null },
  fileContainer: HTMLElement,
  scrollContainer: HTMLElement,
  instance: VirtualizedFile<Annotation, undefined>,
  scroller: "virtualizer" | "codeView",
  line: number,
) {
  const view = scrollContainer.ownerDocument.defaultView ?? window;
  let framesLeft = REVEAL_GUARD_FRAMES;
  let frameId: number | null = null;
  const cancel = () => {
    if (frameId !== null) {
      cancelAnimationFrame(frameId);
      frameId = null;
    }
    scrollContainer.removeEventListener("wheel", cancel);
    scrollContainer.removeEventListener("touchstart", cancel);
    scrollContainer.removeEventListener("pointerdown", cancel, true);
    view.removeEventListener("keydown", cancel, true);
    if (state.cancelGuard === cancel) state.cancelGuard = null;
  };
  scrollContainer.addEventListener("wheel", cancel, { passive: true });
  scrollContainer.addEventListener("touchstart", cancel, { passive: true });
  // Capture gutter pointer events before Pierre stops propagation.
  scrollContainer.addEventListener("pointerdown", cancel, { passive: true, capture: true });
  view.addEventListener("keydown", cancel, true);

  const holdTarget = () => {
    frameId = null;
    framesLeft -= 1;
    if (framesLeft <= 0 || !scrollContainer.isConnected) {
      cancel();
      return;
    }

    // Only a row mounted in CodeView gives its actual placement.
    const waitingForRow =
      scroller === "codeView" &&
      !(fileContainer.shadowRoot ?? fileContainer).querySelector(`[data-line="${line}"]`);
    const targetTop = waitingForRow
      ? null
      : resolveRevealScrollTop(fileContainer, scrollContainer, instance, line);
    if (
      targetTop !== null &&
      Math.abs(scrollContainer.scrollTop - targetTop) > REVEAL_GUARD_TOLERANCE_PX
    ) {
      scrollContainer.scrollTop = targetTop;
    }
    if (scroller === "codeView") state.revealedScrollTop = scrollContainer.scrollTop;
    frameId = requestAnimationFrame(holdTarget);
  };
  frameId = requestAnimationFrame(holdTarget);
  state.cancelGuard = cancel;
}
