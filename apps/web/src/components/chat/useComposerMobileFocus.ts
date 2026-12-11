import { useEffect, useRef, type RefObject } from "react";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { useStableCallback } from "../../hooks/useStableCallback";
import { isInsideRestingComposerControlScope } from "./composerEventScope";

export function cancelComposerFrame(ref: RefObject<number | null>) {
  if (ref.current === null) return;
  window.cancelAnimationFrame(ref.current);
  ref.current = null;
}

export function useComposerMobileFocus({
  composerFormRef,
  composerEditorRef,
  composerSurfaceRef,
  setIsComposerFocused,
  isMobileViewport,
  isSoftwareKeyboardOpen,
  activePendingUserInputRequestId,
}: {
  composerFormRef: RefObject<HTMLFormElement | null>;
  composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  composerSurfaceRef: RefObject<HTMLDivElement | null>;
  setIsComposerFocused: (focused: boolean) => void;
  isMobileViewport: boolean;
  isSoftwareKeyboardOpen: boolean;
  activePendingUserInputRequestId: string | null;
}) {
  const composerBlurFrameRef = useRef<number | null>(null);
  const mobileComposerExpandFrameRef = useRef<number | null>(null);
  const mobileComposerExpandReleaseFrameRef = useRef<number | null>(null);
  const mobileComposerExpandInFlightRef = useRef(false);
  const blurMobileComposerAfterSend = () => {
    if (!isSoftwareKeyboardOpen) return;
    cancelComposerFrame(composerBlurFrameRef);
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement) {
      activeElement.blur();
    }
    setIsComposerFocused(false);
  };

  const expandMobileComposer = () => {
    cancelComposerFrame(composerBlurFrameRef);
    cancelComposerFrame(mobileComposerExpandFrameRef);
    cancelComposerFrame(mobileComposerExpandReleaseFrameRef);
    mobileComposerExpandInFlightRef.current = true;
    setIsComposerFocused(true);
    mobileComposerExpandFrameRef.current = window.requestAnimationFrame(() => {
      mobileComposerExpandFrameRef.current = null;
      composerEditorRef.current?.focusAtEnd();
      mobileComposerExpandReleaseFrameRef.current = window.requestAnimationFrame(() => {
        mobileComposerExpandReleaseFrameRef.current = null;
        mobileComposerExpandInFlightRef.current = false;
      });
    });
  };
  const expandMobileComposerStable = useStableCallback(expandMobileComposer);

  const scheduleComposerCollapseCheck = () => {
    if (!isMobileViewport || mobileComposerExpandInFlightRef.current) {
      return;
    }
    cancelComposerFrame(composerBlurFrameRef);
    composerBlurFrameRef.current = window.requestAnimationFrame(() => {
      composerBlurFrameRef.current = null;
      if (mobileComposerExpandInFlightRef.current) {
        return;
      }
      const activeElement = document.activeElement;
      if (isInsideRestingComposerControlScope(activeElement)) return;
      if (
        composerSurfaceRef.current?.contains(activeElement) ||
        composerFormRef.current?.contains(activeElement)
      )
        return;
      setIsComposerFocused(false);
    });
  };
  const scheduleComposerCollapseCheckStable = useStableCallback(scheduleComposerCollapseCheck);

  // Question dismissal unmounts focused controls without firing blur.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules the collapse check after a dismissed question unmounts focused controls without a blur
  useEffect(() => {
    if (activePendingUserInputRequestId !== null) return;
    scheduleComposerCollapseCheckStable();
  }, [activePendingUserInputRequestId, scheduleComposerCollapseCheckStable]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels pending blur and mobile expand animation frames when the composer unmounts
  useEffect(() => {
    return () => {
      cancelComposerFrame(composerBlurFrameRef);
      cancelComposerFrame(mobileComposerExpandFrameRef);
      cancelComposerFrame(mobileComposerExpandReleaseFrameRef);
    };
  }, []);

  return {
    composerBlurFrameRef,
    expandMobileComposer,
    expandMobileComposerStable,
    scheduleComposerCollapseCheck,
    blurMobileComposerAfterSend,
  };
}
