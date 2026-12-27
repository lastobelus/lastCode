import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadAnnotation } from "@t3tools/contracts/threadMetadata";
import { act, useState } from "react";
import { userEvent } from "vite-plus/test/browser";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { PopoverCreateHandle as createPopoverHandle, PopoverTrigger } from "../ui/popover";
import {
  ThreadAnnotationHoverPopover,
  ThreadAnnotationNavigationTrigger,
} from "./ThreadAnnotation";

// Markdown rendering is unrelated to the popup interaction and requires a router.
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => <div>{text}</div>,
}));

const annotation: ThreadAnnotation = {
  anchorMessageId: MessageId.make("annotation-anchor"),
  body: "Follow up on this thread",
  createdAt: "2026-09-03T00:00:00.000Z",
  resolvedAt: null,
  updatedAt: "2026-09-03T00:00:00.000Z",
};
const threadRef = scopeThreadRef(
  EnvironmentId.make("annotation-test-environment"),
  ThreadId.make("annotation-test-thread"),
);
const navigationTriggerId = "annotation-navigation";

function HoverHarness({
  onNavigate,
  onRowClick,
  onEdit,
  annotationActive = true,
}: {
  onNavigate: () => void;
  onRowClick: () => void;
  onEdit: () => void;
  annotationActive?: boolean;
}) {
  const [handle] = useState(createPopoverHandle);
  return (
    <>
      <ThreadAnnotationNavigationTrigger
        annotationActive={annotationActive}
        handle={handle}
        id={navigationTriggerId}
        render={<div />}
        role="button"
        tabIndex={0}
        onClick={() => {
          onRowClick();
          onNavigate();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onNavigate();
        }}
      >
        Navigate to thread
        {annotationActive ? (
          <PopoverTrigger
            handle={handle}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            Show annotation
          </PopoverTrigger>
        ) : null}
      </ThreadAnnotationNavigationTrigger>
      <button type="button" style={{ position: "fixed", bottom: 0, left: 0 }}>
        Outside control
      </button>
      {annotationActive ? (
        <ThreadAnnotationHoverPopover
          annotation={annotation}
          threadRef={threadRef}
          handle={handle}
          navigationTriggerId={navigationTriggerId}
          threadDetails={<div>Thread details</div>}
          onEdit={onEdit}
          onResolve={() => undefined}
          onBodyChange={async () => true}
        />
      ) : null}
    </>
  );
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const previousActEnvironment = Object.getOwnPropertyDescriptor(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);

beforeAll(() => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });
});

afterAll(() => {
  if (previousActEnvironment) {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  } else {
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  }
});

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.replaceChildren();
});

async function renderHoverCard() {
  const onNavigate = vi.fn();
  const onRowClick = vi.fn();
  const onEdit = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(() =>
    root?.render(<HoverHarness onNavigate={onNavigate} onRowClick={onRowClick} onEdit={onEdit} />),
  );
  // The browser pointer survives DOM cleanup between tests. Start away from the row.
  await act(() => userEvent.hover(button("Outside control")));
  await expect.poll(popup).toBeNull();
  const setAnnotationActive = (annotationActive: boolean) =>
    act(() =>
      root?.render(
        <HoverHarness
          onNavigate={onNavigate}
          onRowClick={onRowClick}
          onEdit={onEdit}
          annotationActive={annotationActive}
        />,
      ),
    );
  return { onNavigate, onRowClick, onEdit, setAnnotationActive };
}

function button(label: string) {
  const element = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  );
  expect(element, `Expected button labelled ${label}`).toBeDefined();
  return element!;
}

function navigationTrigger() {
  const element = document.getElementById(navigationTriggerId);
  expect(element).not.toBeNull();
  return element!;
}

function popup() {
  return document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
}

async function hoverNavigation() {
  await act(() => userEvent.hover(navigationTrigger()));
  await expect.poll(popup).not.toBeNull();
}

async function leaveNavigation() {
  await act(() => userEvent.hover(button("Outside control")));
}

describe("ThreadAnnotationHoverPopover", () => {
  it("dismisses after pointer exit when a click leaves the navigation row focused", async () => {
    await renderHoverCard();
    await hoverNavigation();
    // Programmatic focus does not establish pointer modality.
    const row = navigationTrigger();
    const matches = row.matches.bind(row);
    vi.spyOn(row, "matches").mockImplementation((selector) =>
      selector === ":focus-visible" ? false : matches(selector),
    );
    await act(() => {
      navigationTrigger().focus();
      navigationTrigger().click();
    });
    expect(document.activeElement).toBe(navigationTrigger());
    await leaveNavigation();
    await expect.poll(popup).toBeNull();
  });

  it("keeps the focused navigation row mounted when its annotation is resolved or reopened", async () => {
    const { setAnnotationActive } = await renderHoverCard();
    const row = navigationTrigger();
    await act(() => row.focus());
    for (const active of [false, true]) {
      await setAnnotationActive(active);
      expect(navigationTrigger()).toBe(row);
      expect(document.activeElement).toBe(row);
    }
  });

  it("does not restore an old open card when an annotation disappears and returns", async () => {
    const { setAnnotationActive } = await renderHoverCard();
    await hoverNavigation();
    await setAnnotationActive(false);
    await expect.poll(popup).toBeNull();
    await leaveNavigation();
    await setAnnotationActive(true);
    await expect.poll(popup).toBeNull();
    expect(document.querySelector("[data-base-ui-focus-guard]")).toBeNull();
  });

  it.each([
    { key: "Enter" },
    { key: " " },
    { key: "Enter", ctrlKey: true },
    { key: " ", ctrlKey: true },
    { key: "Enter", shiftKey: true },
    { key: " ", shiftKey: true },
  ])(
    "activates the composed navigation row once for $key with $ctrlKey/$shiftKey",
    async (keys) => {
      const { onNavigate, onRowClick } = await renderHoverCard();
      await act(() => {
        for (const type of ["keydown", "keyup"]) {
          navigationTrigger().dispatchEvent(
            new KeyboardEvent(type, { ...keys, bubbles: true, cancelable: true }),
          );
        }
      });
      expect(onNavigate).toHaveBeenCalledOnce();
      expect(onRowClick).not.toHaveBeenCalled();
    },
  );

  it.each(["focus outside", "Escape"] as const)(
    "keeps a focused Edit control after hover ends, then dismisses on %s",
    async (dismissal) => {
      await renderHoverCard();
      await hoverNavigation();
      const edit = button("Edit");
      await act(() => edit.focus());
      expect(document.activeElement).toBe(edit);

      await leaveNavigation();
      expect(popup()).not.toBeNull();
      expect(document.activeElement).toBe(edit);

      const resolve = button("Resolve");
      await act(() => resolve.focus());
      expect(popup()).not.toBeNull();
      expect(document.activeElement).toBe(resolve);

      await act(() => {
        if (dismissal === "focus outside") button("Outside control").focus();
        else resolve.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await expect.poll(popup).toBeNull();
    },
  );

  it("opens from the annotation marker without navigating and lets Edit act", async () => {
    const { onNavigate, onEdit } = await renderHoverCard();
    await act(() => button("Show annotation").click());
    expect(popup()).not.toBeNull();
    expect(onNavigate).not.toHaveBeenCalled();

    await act(() => button("Edit").click());
    expect(onEdit).toHaveBeenCalledOnce();
    await expect.poll(popup).toBeNull();
  });

  it("still toggles a marker-opened card after focus enters its controls", async () => {
    await renderHoverCard();
    await act(() => button("Show annotation").click());
    await act(() => button("Edit").focus());
    expect(popup()).not.toBeNull();
    await act(() => button("Show annotation").focus());
    await act(() => button("Show annotation").click());
    await expect.poll(popup).toBeNull();
  });

  it("navigates without pinning a hover card when the navigation trigger is clicked", async () => {
    const { onNavigate } = await renderHoverCard();
    await act(() => navigationTrigger().click());
    expect(onNavigate).toHaveBeenCalledOnce();
    await expect.poll(popup).toBeNull();

    await hoverNavigation();
    await act(() => navigationTrigger().click());
    expect(onNavigate).toHaveBeenCalledTimes(2);
    await leaveNavigation();
    await expect.poll(popup).toBeNull();
  });
});
