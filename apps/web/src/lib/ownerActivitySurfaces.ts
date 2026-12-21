import { OwnerActivityEnrollment } from "@t3tools/client-runtime/rpc";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { randomUUID } from "./utils";

const decodeEnrollments = Schema.decodeUnknownOption(Schema.Array(OwnerActivityEnrollment));
const RELOAD_HANDOFF_KEY = "lastcode.ownerActivity.reloadHandoff";
const EMBEDDED_SURFACE_SELECTOR = "iframe, webview";
const EMBEDDED_INPUT_SELECTOR = "iframe, webview:not([aria-hidden='true'])";

export function readOwnerActivityIdentity() {
  const navigation = window.performance?.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  try {
    const handoff = window.sessionStorage.getItem(RELOAD_HANDOFF_KEY);
    // Consume on the first document startup, even after a non-reload navigation.
    window.sessionStorage.removeItem(RELOAD_HANDOFF_KEY);
    if (navigation?.type === "reload" && handoff) {
      const handoffRecord = JSON.parse(handoff);
      const { instanceId } = handoffRecord;
      const enrollments = Option.getOrElse(decodeEnrollments(handoffRecord.enrollments), () => []);
      if (
        typeof instanceId === "string" &&
        /^[\da-f-]{36}$/i.test(instanceId) &&
        enrollments.length
      ) {
        return { instanceId, interrupted: true, enrollments };
      }
    }
  } catch {
    // A new identity cannot attest to an earlier document's coverage.
  }
  return {
    instanceId: randomUUID(),
    enrollments: [],
    interrupted: navigation?.type === "reload" || navigation?.type === "back_forward",
  };
}

export function saveOwnerActivityReloadHandoff(
  instanceId: string,
  enrollments: ReadonlyArray<OwnerActivityEnrollment>,
) {
  if (enrollments.length === 0) return;
  try {
    // An open tab has no handoff to copy when a browser duplicates its session storage.
    window.sessionStorage.setItem(RELOAD_HANDOFF_KEY, JSON.stringify({ instanceId, enrollments }));
  } catch {
    // The next document will establish a new identity and coverage interval.
  }
}

function isVisibleEmbeddedInput(surface: Element): boolean {
  if (surface.checkVisibility?.({ visibilityProperty: true }) === false) return false;
  const rect = surface.getBoundingClientRect();
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth
  );
}

export function hasUnobservedEmbeddedInput(): boolean {
  if (document.visibilityState !== "visible") return false;
  if (document.activeElement?.matches(EMBEDDED_INPUT_SELECTOR)) return true;
  return Array.from(document.querySelectorAll(EMBEDDED_INPUT_SELECTOR)).some(
    isVisibleEmbeddedInput,
  );
}

export function observeEmbeddedInput(onGap: () => void): () => void {
  if (typeof MutationObserver === "undefined") return () => {};
  const surfaces = new Set<Element>();
  const intersecting = new Set<Element>();
  const intersection =
    typeof IntersectionObserver === "undefined"
      ? undefined
      : new IntersectionObserver((entries) => {
          for (const { target, isIntersecting } of entries) {
            if (!surfaces.has(target)) continue;
            const wasIntersecting = intersecting.delete(target);
            const nowIntersecting =
              isIntersecting &&
              target.matches(EMBEDDED_INPUT_SELECTOR) &&
              isVisibleEmbeddedInput(target);
            if (nowIntersecting) intersecting.add(target);
            if (document.visibilityState === "visible" && wasIntersecting !== nowIntersecting)
              onGap();
          }
        });
  const observe = (surface: Element) => {
    if (surfaces.has(surface)) return;
    surfaces.add(surface);
    intersection?.observe(surface);
  };
  for (const surface of document.querySelectorAll(EMBEDDED_SURFACE_SELECTOR)) observe(surface);
  if (hasUnobservedEmbeddedInput()) onGap();

  const mutations = new MutationObserver((records) => {
    const visible = document.visibilityState === "visible";
    let gap = false;
    const inspectAddedSurface = (surface: Element) => {
      if (surface.isConnected) observe(surface);
      // If it was already detached, layout can no longer rule out a momentarily visible surface.
      gap ||=
        visible &&
        surface.matches(EMBEDDED_INPUT_SELECTOR) &&
        (!surface.isConnected || isVisibleEmbeddedInput(surface));
    };
    for (const record of records) {
      if (record.type === "attributes") {
        // Hosted browser guests can switch from visible to hidden without remounting.
        // A batch can include both sides of a brief appearance before layout is sampled.
        const surface = record.target;
        if (visible && surface instanceof Element && surface.matches("webview")) {
          gap ||=
            record.oldValue !== "true" ||
            (surface.matches(EMBEDDED_INPUT_SELECTOR) && isVisibleEmbeddedInput(surface));
        }
        continue;
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(EMBEDDED_SURFACE_SELECTOR)) inspectAddedSurface(node);
        if (node.firstElementChild) {
          for (const surface of node.querySelectorAll(EMBEDDED_SURFACE_SELECTOR))
            inspectAddedSurface(surface);
        }
      }
    }
    for (const surface of surfaces) {
      if (surface.isConnected) continue;
      intersection?.unobserve(surface);
      surfaces.delete(surface);
      if (intersecting.delete(surface) && visible) gap = true;
    }
    if (gap) onGap();
  });
  mutations.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-hidden"],
    attributeOldValue: true,
  });
  return () => {
    mutations.disconnect();
    intersection?.disconnect();
  };
}

export function observeFilePicker(onGap: () => void) {
  let stopTracking: (() => void) | undefined;
  const onClick = (event: Event) => {
    const input = event.target;
    if (
      !(input instanceof HTMLInputElement) ||
      input.type !== "file" ||
      input.disabled ||
      event.defaultPrevented ||
      (!event.isTrusted && window.navigator.userActivation?.isActive !== true)
    ) {
      return;
    }
    // The composer opens its actual file input with .click() during user activation.
    // Its synthetic click opens the picker but only trusted input advances the marker.
    stopTracking?.();
    const finish = () => {
      input.removeEventListener("cancel", onDismiss);
      input.removeEventListener("change", onDismiss);
      stopTracking = undefined;
    };
    const onDismiss = (dismissal: Event) => {
      if (!dismissal.isTrusted) return;
      finish();
      onGap();
    };
    stopTracking = finish;
    input.addEventListener("cancel", onDismiss);
    input.addEventListener("change", onDismiss);
    onGap();
    queueMicrotask(() => {
      if (event.defaultPrevented && stopTracking === finish) finish();
    });
  };
  window.addEventListener("click", onClick, true);
  return {
    isOpen: () => stopTracking !== undefined,
    dispose: () => {
      stopTracking?.();
      window.removeEventListener("click", onClick, true);
    },
  };
}
