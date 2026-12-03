import { VirtualizedFile, type File, type PostRenderPhase } from "@pierre/diffs";
import { useState } from "react";
import { FILE_LINK_REVEAL_ATTRIBUTE } from "../fileSurfaceChrome";
import { createPositionMemory } from "../previewPosition";
import { holdRevealedLine, resolveRevealScrollTop } from "./fileRevealScroll";

export type FilePostRender = <LAnnotation>(
  fileContainer: HTMLElement,
  instance: File<LAnnotation, undefined>,
  phase: PostRenderPhase,
) => void;

const REVEAL_MAX_ATTEMPTS = 30;
const codeScrollPositions = createPositionMemory<number>();

interface FileRevealState {
  frameId: number | null;
  cancelGuard: (() => void) | null;
  handledRequestId: number | null;
  latestRequestId: number | null;
  /** The saved offset while the code view is unmounted. */
  scrollTop: number;
  scrollContainer: HTMLElement | null;
  restoreFrameId: number | null;
  /** Where CodeView settled on the revealed line, while the view is still there. */
  revealedScrollTop: number | null;
}

function revealScanEnd(contents: string, complete: boolean) {
  if (complete) return contents.length;
  // A loading file's trailing break ends its last line. The next line has not arrived.
  if (contents.endsWith("\r\n")) return contents.length - 2;
  return /[\r\n]$/.test(contents) ? contents.length - 1 : contents.length;
}

/** Clamps to the last line, or waits if that line is still loading. */
function resolveRevealLine(contents: string | undefined, line: number | null, complete = true) {
  if (line === null || contents === undefined) return null;
  const end = revealScanEnd(contents, complete);
  let lineCount = 1;
  for (let index = 0; index < end && lineCount < line; index += 1) {
    const character = contents.charCodeAt(index);
    if (character !== 10 && character !== 13) continue;
    lineCount += 1;
    if (character === 13 && contents.charCodeAt(index + 1) === 10) index += 1;
  }
  if (lineCount >= line) return Math.max(1, line);
  return complete ? lineCount : null;
}

function updateFileLinkReveal(fileContainer: HTMLElement, line: number | null): void {
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const element of root.querySelectorAll<HTMLElement>(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) {
    element.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
  }
  if (line === null) return;

  root
    .querySelector<HTMLElement>(`[data-line="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
  root
    .querySelector<HTMLElement>(`[data-column-number="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
}

function cancelPendingReveal(state: FileRevealState) {
  if (state.frameId !== null) {
    cancelAnimationFrame(state.frameId);
    state.frameId = null;
  }
  state.cancelGuard?.();
  if (state.restoreFrameId !== null) {
    cancelAnimationFrame(state.restoreFrameId);
    state.restoreFrameId = null;
  }
}

function saveScrollPosition(
  state: FileRevealState,
  scrollContainer: HTMLElement | null,
  positionKey: string | null,
) {
  // A view torn down before its restore ran never showed the saved offset, so keep it.
  const restorePending = state.restoreFrameId !== null;
  cancelPendingReveal(state);
  if (scrollContainer && !restorePending) state.scrollTop = scrollContainer.scrollTop;
  codeScrollPositions.set(positionKey, state.scrollTop);
  // Rebuilding CodeView (for example, after worker startup) changes its estimated line heights.
  if (state.revealedScrollTop !== null && state.revealedScrollTop === state.scrollTop) {
    state.handledRequestId = null;
  }
  state.revealedScrollTop = null;
  state.scrollContainer = null;
}

function restoreScrollPosition(
  state: FileRevealState,
  scrollContainer: HTMLElement,
  savedScrollTop: number,
  attempt = 0,
) {
  state.restoreFrameId = requestAnimationFrame(() => {
    state.restoreFrameId = null;
    if (!scrollContainer.isConnected || scrollContainer.scrollTop !== 0) return;
    // Wait for the virtualizer to size the file so the offset is not clamped.
    const fits = scrollContainer.scrollHeight - scrollContainer.clientHeight >= savedScrollTop;
    if (fits || attempt >= REVEAL_MAX_ATTEMPTS) {
      scrollContainer.scrollTop = savedScrollTop;
      return;
    }
    restoreScrollPosition(state, scrollContainer, savedScrollTop, attempt + 1);
  });
}

function trackScrollContainer(
  state: FileRevealState,
  scrollContainer: HTMLElement,
  revealPending: boolean,
) {
  if (state.scrollContainer === scrollContainer) return;
  state.scrollContainer = scrollContainer;
  // A pending line reveal owns the scroll position.
  if (state.scrollTop > 0 && !revealPending) {
    restoreScrollPosition(state, scrollContainer, state.scrollTop);
  }
}

type FileScroller = "virtualizer" | "codeView";

interface PendingReveal<Annotation> {
  state: FileRevealState;
  scroller: FileScroller;
  fileContainer: HTMLElement;
  scrollContainer: HTMLElement;
  instance: VirtualizedFile<Annotation, undefined>;
  revealLine: number;
  requestId: number;
  complete: boolean | undefined;
}

function waitsForLine(
  line: number | null,
  contents: string | undefined,
  complete: boolean | undefined,
) {
  return line === null && contents !== undefined && complete === false;
}

function applyReveal<Annotation>(reveal: PendingReveal<Annotation>, line: number, top: number) {
  const { state, fileContainer, scrollContainer, instance, scroller, requestId } = reveal;
  updateFileLinkReveal(fileContainer, line);
  state.handledRequestId = requestId;

  const guardTarget = () =>
    holdRevealedLine(state, fileContainer, scrollContainer, instance, scroller, line);
  if (scroller === "codeView") {
    // CodeView estimates the scroll into its unmounted rows; keep the line centered after settling.
    instance.scrollToLine(line, "center", (result) => {
      if (result !== "settled") return;
      state.revealedScrollTop = scrollContainer.scrollTop;
      guardTarget();
    });
    return;
  }
  scrollContainer.scrollTop = top;
  guardTarget();
}

function scheduleReveal<Annotation>(reveal: PendingReveal<Annotation>, attempt = 0) {
  const { state, fileContainer, scrollContainer, instance, requestId, revealLine, complete } =
    reveal;
  state.frameId = requestAnimationFrame(() => {
    state.frameId = null;
    const isCurrent = state.latestRequestId === requestId && fileContainer.isConnected;
    if (!isCurrent) return;

    const contents = instance.file?.contents;
    const line = resolveRevealLine(contents, revealLine, complete);
    if (waitsForLine(line, contents, complete)) return;
    const top =
      line === null ? null : resolveRevealScrollTop(fileContainer, scrollContainer, instance, line);
    if (line !== null && top !== null) {
      applyReveal(reveal, line, top);
    } else if (attempt < REVEAL_MAX_ATTEMPTS) {
      // Retry until contents and geometry are available.
      scheduleReveal(reveal, attempt + 1);
    }
  });
}

function stateForPath(
  states: Map<string, FileRevealState>,
  relativePath: string,
  positionKey: string | null,
) {
  const key = positionKey ?? relativePath;
  const existing = states.get(key);
  if (existing) return existing;
  const state: FileRevealState = {
    frameId: null,
    cancelGuard: null,
    handledRequestId: null,
    latestRequestId: null,
    scrollTop: codeScrollPositions.get(positionKey) ?? 0,
    scrollContainer: null,
    restoreFrameId: null,
    revealedScrollTop: null,
  };
  states.set(key, state);
  return state;
}

export function useFileLineReveal(
  relativePath: string | null,
  positionKey: string | null,
  revealLine: number | null,
  revealRequestId: number,
): (scroller: FileScroller, complete?: boolean) => FilePostRender {
  const [states] = useState(() => new Map<string, FileRevealState>());

  return (scroller, complete) => (fileContainer, instance, phase) => {
    if (relativePath === null) return;

    const state = stateForPath(states, relativePath, positionKey);
    const scrollContainer = fileContainer.closest<HTMLElement>(".file-preview-virtualizer");
    if (phase === "unmount") {
      saveScrollPosition(state, scrollContainer, positionKey);
      return;
    }

    const contents = instance.file?.contents;
    const targetLine = resolveRevealLine(contents, revealLine, complete);
    updateFileLinkReveal(fileContainer, targetLine);

    if (!(instance instanceof VirtualizedFile)) return;

    if (state.latestRequestId !== revealRequestId) {
      cancelPendingReveal(state);
      state.latestRequestId = revealRequestId;
      state.handledRequestId = null;
    }
    const revealPending = revealLine !== null && state.handledRequestId !== revealRequestId;
    if (scrollContainer) trackScrollContainer(state, scrollContainer, revealPending);

    if (revealLine === null) {
      fileContainer.style.minHeight = "";
      return;
    }
    if (!scrollContainer) return;
    // CodeView places and sizes its mounted window of rows itself.
    if (scroller === "virtualizer") {
      fileContainer.style.minHeight = `${Math.ceil(Math.max(instance.height, scrollContainer.clientHeight))}px`;
    }
    if (!revealPending || state.frameId !== null) return;
    if (waitsForLine(targetLine, contents, complete)) return;

    scheduleReveal({
      state,
      scroller,
      fileContainer,
      scrollContainer,
      instance,
      revealLine,
      requestId: revealRequestId,
      complete,
    });
  };
}
