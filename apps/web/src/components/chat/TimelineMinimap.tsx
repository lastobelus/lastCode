import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadAnnotation } from "@t3tools/contracts/threadMetadata";
import { threadAnnotationEntries, threadAnnotationId } from "@t3tools/shared/threadAnnotation";
import {
  ThreadAnnotationBody,
  ThreadAnnotationActions,
  useThreadAnnotationBodyPending,
} from "../thread-annotation/ThreadAnnotation";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import {
  resolveTimelineMinimapPreview,
  timelineMinimapPreviewUsesFullText,
  type TimelineMinimapItem,
} from "./timelineMinimapItems";
import {
  useImperativeHandle,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type Ref,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { Button } from "../ui/button";
import {
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapMarkCount,
  resolveTimelineMinimapMarkIndex,
  resolveTimelineMinimapNavigationInteractive,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MIN_ITEMS,
} from "./MessagesTimeline.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";

// A release outside the window can skip `mouseup`, so the next button-free
// `mousemove` also counts.
function onMouseButtonsReleased(target: HTMLElement, onRelease: () => void): () => void {
  const view = target.ownerDocument.defaultView ?? window;
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons !== 0) return;
    stop();
    onRelease();
  };
  const stop = () => {
    view.removeEventListener("mouseup", check);
    view.removeEventListener("mousemove", check);
  };
  view.addEventListener("mouseup", check);
  view.addEventListener("mousemove", check);
  return stop;
}

type MinimapControl = "rail" | "previous" | "next";

function TimelineAnnotationPopover({
  annotation,
  ariaLabel,
  earlier,
  markdownCwd,
  open,
  reopenBlocked,
  threadRef,
  triggerClassName,
  onActivate,
  onAnnotationBodyChange,
  onAnnotationEdit,
  onAnnotationResolve,
  onAnnotationReopen,
  onOpenChange,
}: {
  annotation: ThreadAnnotation;
  ariaLabel: string;
  earlier: boolean;
  markdownCwd: string | undefined;
  open: boolean;
  reopenBlocked: boolean;
  threadRef: ScopedThreadRef;
  triggerClassName: string;
  onActivate?: () => void;
  onAnnotationBodyChange: ((body: string) => Promise<boolean>) | undefined;
  onAnnotationEdit: (() => void) | undefined;
  onAnnotationResolve: (() => void) | undefined;
  onAnnotationReopen: (() => void) | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const annotationBodyPending = useThreadAnnotationBodyPending(threadRef);

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        closeDelay={120}
        delay={0}
        openOnHover
        render={
          <button
            aria-label={ariaLabel}
            className={triggerClassName}
            data-thread-annotation-marker={earlier ? undefined : ""}
            data-annotation-id={threadAnnotationId(annotation)}
            type="button"
          />
        }
        onClick={(event) => {
          event.stopPropagation();
          onActivate?.();
        }}
        onFocus={onActivate}
      />
      <PopoverPopup
        align="center"
        width="md"
        data-minimap-preview
        elevated
        finalFocus={false}
        initialFocus={false}
        side="right"
        tooltipStyle
        padding="none"
      >
        <div className="w-80 max-w-80 bg-warning/10 p-3 text-left text-warning-foreground">
          {earlier ? (
            <div className="mb-2 text-2xs font-medium">
              <T>Attached to an earlier message</T>
            </div>
          ) : null}
          <ThreadAnnotationBody
            annotation={annotation}
            className="max-h-52 overflow-y-auto"
            compact
            cwd={markdownCwd}
            onBodyChange={onAnnotationBodyChange}
            threadRef={threadRef}
          />
          {onAnnotationEdit && onAnnotationResolve && onAnnotationReopen ? (
            <div className="mt-2">
              <ThreadAnnotationActions
                annotation={annotation}
                onEdit={onAnnotationEdit}
                onReopen={onAnnotationReopen}
                onResolve={onAnnotationResolve}
                pending={annotationBodyPending}
                reopenBlocked={reopenBlocked}
              />
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function TimelineMinimap({
  ref,
  scrollNode,
  annotation,
  hasPersistentGutter,
  hitStrip: { left: hitStripLeft, width: hitStripWidth },
  items,
  markdownCwd,
  stripMap,
  threadRef,
  onAnnotationEdit,
  onAnnotationBodyChange,
  onAnnotationResolve,
  onAnnotationReopen,
  onSelect,
}: {
  scrollNode: HTMLElement;
  annotation: ThreadAnnotation | null;
  hasPersistentGutter: boolean;
  hitStrip: { left: number; width: number };
  ref: Ref<{
    setCurrentIndex(index: number | null): void;
    setAtEnd(atEnd: boolean): void;
    step(direction: "previous" | "next"): boolean;
  }>;
  items: ReadonlyArray<TimelineMinimapItem>;
  markdownCwd: string | undefined;
  stripMap: Map<string, HTMLSpanElement>;
  threadRef: ScopedThreadRef | null;
  onAnnotationEdit: ((annotationId?: string) => void) | undefined;
  onAnnotationBodyChange: ((body: string, annotationId?: string) => Promise<boolean>) | undefined;
  onAnnotationResolve: ((annotationId?: string) => void) | undefined;
  onAnnotationReopen: ((annotationId?: string) => void) | undefined;
  onSelect: (item: TimelineMinimapItem) => void;
}) {
  const gt = useGT();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  // Owned here, not by the timeline, so scroll and streaming re-render only the minimap.
  const [currentIndex, setCurrentIndex] = useState<number | null>(null);
  const [atEnd, setAtEnd] = useState(false);

  const [railHeight, setRailHeight] = useState(0);
  const railRef = (node: HTMLDivElement | null) => {
    if (!node) return;
    setRailHeight(node.getBoundingClientRect().height);
    return observeResize(node, ([entry]) => {
      if (entry) setRailHeight(entry.contentRect.height);
    });
  };

  const pressedOnStripRef = useRef(false);
  const [passThrough, setPassThrough] = useState(false);
  // The painted layer is not a descendant of the hit targets, so CSS :hover and :focus can't reach it.
  const [hoveredControl, setHoveredControl] = useState<MinimapControl | null>(null);
  const [focus, setFocus] = useState<{ control: MinimapControl; visible: boolean } | null>(null);
  const trackControl = (control: MinimapControl) => {
    const updateFocus = (event: SyntheticEvent<HTMLElement>) =>
      setFocus({
        control,
        visible: event.currentTarget.matches(":focus-visible, :has(:focus-visible)"),
      });
    return {
      onMouseEnter: () => setHoveredControl(control),
      onMouseLeave: () => setHoveredControl(null),
      onFocus: updateFocus,
      // A key press makes a mouse-focused control :focus-visible without another focus event.
      onKeyDown: updateFocus,
      onBlur: () => setFocus(null),
    };
  };

  const [openAnnotationId, setOpenAnnotationId] = useState<string | null>(null);

  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < items.length ? activeIndex : null;
  const activeItem = resolveTimelineMinimapPreview(
    resolvedActiveIndex === null ? null : (items[resolvedActiveIndex] ?? null),
  );
  const navigationInteractive =
    resolveTimelineMinimapNavigationInteractive(hitStripWidth) && !passThrough;
  const itemIndices = new Map(items.map((item, index) => [item.messageId, index]));
  const annotationMarkers = threadAnnotationEntries(annotation).map((entry, index) => ({
    annotation: entry,
    id: threadAnnotationId(entry),
    itemIndex: itemIndices.get(entry.anchorMessageId) ?? -1,
    index,
  }));
  const markerRows = new Map<number, typeof annotationMarkers>();
  for (const marker of annotationMarkers) {
    // Share nearby six-pixel dots in a bounded, scrollable row so crowded
    // history stays within the map. Earlier notes get their own row above it.
    const position =
      marker.itemIndex < 0
        ? -24
        : Math.round(
            (resolveTimelineMinimapTopPercent(marker.itemIndex, items.length) * railHeight) /
              100 /
              12,
          ) * 12;
    const row = markerRows.get(position) ?? [];
    row.push(marker);
    markerRows.set(position, row);
  }
  const annotationPopoverOpen = annotationMarkers.some((marker) => marker.id === openAnnotationId);
  const hasActiveAnnotation = annotationMarkers.some((marker) => !marker.annotation.resolvedAt);
  const renderAnnotationPopover = (marker: (typeof annotationMarkers)[number]) => {
    if (!threadRef) return null;
    const earlier = marker.itemIndex === -1;
    return (
      <TimelineAnnotationPopover
        annotation={marker.annotation}
        ariaLabel={`${earlier ? "Earlier annotation" : "Thread annotation"} ${marker.index + 1}`}
        earlier={earlier}
        markdownCwd={markdownCwd}
        open={openAnnotationId === marker.id}
        reopenBlocked={hasActiveAnnotation}
        threadRef={threadRef}
        triggerClassName={cn(
          "pointer-events-auto size-1.5 rounded-full ring-1 ring-background/70",
          "shrink-0",
          marker.annotation.resolvedAt ? "bg-warning/40" : "bg-warning",
        )}
        onActivate={() => {
          if (!earlier) setActiveIndex(marker.itemIndex);
        }}
        onAnnotationBodyChange={
          onAnnotationBodyChange ? (body) => onAnnotationBodyChange(body, marker.id) : undefined
        }
        onAnnotationEdit={onAnnotationEdit ? () => onAnnotationEdit(marker.id) : undefined}
        onAnnotationReopen={onAnnotationReopen ? () => onAnnotationReopen(marker.id) : undefined}
        onAnnotationResolve={onAnnotationResolve ? () => onAnnotationResolve(marker.id) : undefined}
        onOpenChange={(open) => {
          setOpenAnnotationId((current) =>
            open ? marker.id : current === marker.id ? null : current,
          );
        }}
      />
    );
  };
  const activeTopPercent =
    resolvedActiveIndex === null
      ? 0
      : resolveTimelineMinimapTopPercent(resolvedActiveIndex, items.length);
  const resolvedCurrentIndex =
    currentIndex !== null && currentIndex >= 0 && currentIndex < items.length ? currentIndex : null;
  const previousItem =
    resolvedCurrentIndex === null ? null : (items[resolvedCurrentIndex - 1] ?? null);
  const nextItem =
    resolvedCurrentIndex === null || atEnd ? null : (items[resolvedCurrentIndex + 1] ?? null);
  // A focused button that becomes disabled loses focus without a blur event.
  if (
    (focus?.control === "previous" && previousItem === null) ||
    (focus?.control === "next" && nextItem === null)
  ) {
    setFocus(null);
  }
  useImperativeHandle(ref, () => ({
    setCurrentIndex,
    setAtEnd,
    step: (direction) => {
      const item = direction === "previous" ? previousItem : nextItem;
      if (item) onSelect(item);
      return item !== null;
    },
  }));

  // A rail too short for every item groups neighbours onto one strip; the pointer and
  // keyboard still resolve single items.
  const markCount = resolveTimelineMinimapMarkCount(items.length, railHeight);
  const marks: TimelineMinimapItem[][] = Array.from({ length: markCount }, () => []);
  for (const [index, item] of items.entries()) {
    marks[resolveTimelineMinimapMarkIndex(index, items.length, markCount)]?.push(item);
  }
  const activeMarkIndex =
    resolvedActiveIndex === null
      ? null
      : resolveTimelineMinimapMarkIndex(resolvedActiveIndex, items.length, markCount);

  const resolveActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return resolveTimelineMinimapIndexFromPointer({
      itemCount: items.length,
      railTop: rect.top,
      railHeight: rect.height,
      pointerY: event.clientY,
    });
  };

  const updateActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const nextIndex = resolveActiveIndexFromPointer(event);
    setActiveIndex(nextIndex);
  };

  const moveActiveIndex = (delta: number) => {
    setActiveIndex((current) => {
      const base = current ?? resolvedCurrentIndex ?? 0;
      return Math.max(0, Math.min(items.length - 1, base + delta));
    });
  };

  if (items.length < TIMELINE_MINIMAP_MIN_ITEMS && annotation === null) {
    return null;
  }

  const railControl = trackControl("rail");
  const hitArea = (
    <div
      className={cn(
        "pointer-events-none absolute bottom-0 h-[calc(100cqh+var(--chat-header-height,0px))] w-18",
        // Align to the viewport edge even when the scroller's lane insets differ.
        "left-[calc(50%-50cqw+(var(--chat-lane-inset-end,0px)-var(--chat-lane-inset-start,0px))/2)]",
        !hasPersistentGutter && "hidden [@media(pointer:fine)]:block",
        annotation !== null && "[@media(pointer:coarse)]:block",
      )}
      data-testid="timeline-minimap"
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
    >
      <div className="relative h-full w-full select-none">
        <div
          className={cn(
            "absolute top-1/2 -translate-y-1/2",
            (hitStripWidth > 0 || annotation !== null) && !passThrough
              ? "pointer-events-auto"
              : "pointer-events-none",
          )}
          ref={railRef}
          onMouseDown={(event) => {
            if (pressedOnStripRef.current) return;
            pressedOnStripRef.current = true;
            onMouseButtonsReleased(event.currentTarget, () => {
              pressedOnStripRef.current = false;
            });
          }}
          onMouseMove={(event) => {
            if (event.buttons === 0 || pressedOnStripRef.current || passThrough) return;
            setPassThrough(true);
            onMouseButtonsReleased(event.currentTarget, () => setPassThrough(false));
          }}
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            left: hitStripLeft,
            width: hitStripWidth || (annotation === null ? 0 : 8),
          }}
        >
          <TimelineMinimapNavigationButton
            direction="previous"
            disabled={previousItem === null}
            controlProps={trackControl("previous")}
            interactive={navigationInteractive}
            onClick={() => {
              if (previousItem) onSelect(previousItem);
            }}
          />
          <button
            aria-label={gt`Jump to message: ${{ text: activeItem?.userText ?? gt`User message` }}`}
            className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:outline-none"
            onBlur={() => {
              railControl.onBlur();
              setActiveIndex(null);
            }}
            onClick={(event) => {
              const withoutPointer = event.detail === 0;
              const nextIndex = withoutPointer
                ? (resolvedActiveIndex ?? resolvedCurrentIndex ?? 0)
                : resolveActiveIndexFromPointer(event);
              const selectedItem = nextIndex === null ? null : (items[nextIndex] ?? null);
              if (selectedItem) {
                onSelect(selectedItem);
              }
              if (!withoutPointer) event.currentTarget.blur();
            }}
            onFocus={(event) => {
              railControl.onFocus(event);
              setActiveIndex((current) => current ?? resolvedCurrentIndex ?? 0);
            }}
            // Capture so Escape dismisses the preview before embedded side-chat bubble listeners.
            onKeyDownCapture={(event) => {
              if (event.key !== "Escape" || activeItem === null || event.defaultPrevented) return;
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.preventDefault();
              event.stopPropagation();
              setActiveIndex(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveActiveIndex(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveActiveIndex(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveIndex(items.length - 1);
              }
            }}
            onMouseEnter={railControl.onMouseEnter}
            onMouseLeave={() => {
              railControl.onMouseLeave();
              setActiveIndex(null);
            }}
            onMouseMove={(event) => {
              if (event.buttons !== 0 && !pressedOnStripRef.current) return;
              updateActiveIndexFromPointer(event);
            }}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          />
          {[...markerRows].map(([position, markers]) => (
            <div
              className={cn(
                "pointer-events-auto absolute left-3 flex h-3 max-w-12 gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:thin] [&::-webkit-scrollbar]:h-1",
                // Keep two six-pixel markers and their gap reachable on the narrowest rail.
                resolveTimelineMinimapNavigationInteractive(hitStripWidth) && "right-0 min-w-4",
              )}
              key={position}
              data-thread-annotation-overflow={position < 0 ? "" : undefined}
              data-thread-annotation-row
              style={{ top: position - 3 }}
              role="group"
              aria-label={
                markers.length > 5 ? gt`Scroll for more annotations` : gt`Annotation markers`
              }
            >
              {markers.map((marker) => (
                <span className="contents" key={marker.id}>
                  {renderAnnotationPopover(marker)}
                </span>
              ))}
            </div>
          ))}
          <TimelineMinimapNavigationButton
            direction="next"
            disabled={nextItem === null}
            controlProps={trackControl("next")}
            interactive={navigationInteractive}
            onClick={() => {
              if (nextItem) onSelect(nextItem);
            }}
          />
        </div>
      </div>
    </div>
  );
  return (
    <>
      {createPortal(
        <div
          data-timeline-minimap-portal
          className="pointer-events-none visible sticky bottom-0 z-40 h-0"
        >
          {hitArea}
        </div>,
        scrollNode,
      )}
      {/* Everything visible is painted outside the scroller, or macOS scroll bounce drags it with the messages. */}
      <div
        className={cn(
          "pointer-events-none absolute bottom-0 left-0 top-[calc(-1*var(--chat-header-height,0px))] z-40 select-none",
          !hasPersistentGutter &&
            "hidden transition-opacity duration-150 [@media(pointer:fine)]:block",
          !hasPersistentGutter && hoveredControl === null && focus === null && "opacity-0",
        )}
      >
        <div
          className="absolute top-1/2 -translate-y-1/2"
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            left: hitStripLeft,
          }}
        >
          {focus?.control === "rail" && focus.visible ? (
            <span
              className="absolute inset-y-0 left-0 ring-2 ring-inset ring-ring/70"
              style={{ width: hitStripWidth }}
            />
          ) : null}
          {(["previous", "next"] as const).map((direction) => (
            <TimelineMinimapNavigationIcon
              key={direction}
              direction={direction}
              disabled={(direction === "previous" ? previousItem : nextItem) === null}
              hovered={hoveredControl === direction}
              focused={focus?.control === direction}
              focusVisible={focus?.control === direction && focus.visible}
            />
          ))}
          {marks.map((markItems, index) => {
            const top = `${resolveTimelineMinimapTopPercent(index, markCount)}%`;
            const isIncoming = markItems.length > 0 && markItems.every((item) => item.isIncoming);
            const activeDistance =
              activeMarkIndex === null ? null : Math.abs(index - activeMarkIndex);
            return (
              // Compositor-friendly on purpose: in-view state and the hover
              // fisheye animate constantly (every scroll tick and streaming
              // update flips a band of strips), so the strip animates only
              // transform and opacity.
              <span
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute left-0 h-0.5 w-6 origin-left -translate-y-1/2 rounded-full transition-transform duration-150 after:absolute after:inset-0 after:rounded-full after:bg-foreground/55 after:opacity-0 after:transition-opacity after:duration-150",
                  activeDistance === 0
                    ? "bg-muted-foreground/60"
                    : isIncoming
                      ? "bg-muted-foreground/14"
                      : "bg-muted-foreground/25",
                  isIncoming && activeDistance !== 0
                    ? "data-[in-view=true]:after:opacity-28"
                    : "data-[in-view=true]:after:opacity-100",
                  activeDistance === 0
                    ? "scale-x-100"
                    : activeDistance === 1
                      ? "scale-x-[0.667]"
                      : activeDistance === 2
                        ? "scale-x-[0.417]"
                        : "scale-x-[0.333]",
                )}
                data-in-view="false"
                data-minimap-incoming={isIncoming ? "true" : "false"}
                data-minimap-strip
                key={markItems[0]?.id ?? index}
                ref={(node) => {
                  if (!node) return;
                  for (const item of markItems) stripMap.set(item.id, node);
                  return () => {
                    for (const item of markItems) {
                      if (stripMap.get(item.id) === node) stripMap.delete(item.id);
                    }
                  };
                }}
                style={{ top }}
              />
            );
          })}
          {activeItem && !annotationPopoverOpen ? (
            // Display-only: it overlaps the message column, and the strip keeps tracking beneath it.
            <span
              className="pointer-events-none absolute left-8 w-80 -translate-y-1/2"
              style={{ top: `${activeTopPercent}%` }}
            >
              <span className="dropdown-glass block rounded-xl p-3 text-left text-popover-foreground shadow-xl shadow-black/25">
                <span
                  className={cn(
                    "block max-w-full text-sm font-medium leading-5",
                    activeItem.summaryPending && "flex items-center gap-1.5",
                    timelineMinimapPreviewUsesFullText(activeItem)
                      ? "whitespace-normal wrap-anywhere"
                      : "overflow-hidden text-ellipsis whitespace-nowrap",
                  )}
                >
                  {activeItem.summaryPending ? (
                    <Spinner size="xs" tone="muted" aria-label={gt`Preparing summary`} />
                  ) : null}
                  <span
                    dir="auto"
                    className={cn(
                      "min-w-0",
                      !timelineMinimapPreviewUsesFullText(activeItem) && "block truncate",
                    )}
                  >
                    {activeItem.userText ?? <T>User message</T>}
                  </span>
                </span>
                {activeItem.assistantText ? (
                  <span
                    dir="auto"
                    className="mt-1 line-clamp-3 max-h-[3.75rem] text-muted-foreground text-sm leading-5"
                  >
                    {activeItem.assistantText}
                  </span>
                ) : null}
              </span>
            </span>
          ) : null}
        </div>
      </div>
    </>
  );
}

const NAVIGATION_PLACEMENT = {
  previous: "absolute left-1 z-10 inline-flex -translate-x-1/2 bottom-[calc(100%+6px)]",
  next: "absolute left-1 z-10 inline-flex -translate-x-1/2 top-[calc(100%+6px)]",
};

/** The invisible hit target; `TimelineMinimapNavigationIcon` paints it. */
function TimelineMinimapNavigationButton({
  direction,
  disabled,
  interactive,
  controlProps,
  onClick,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  interactive: boolean;
  controlProps: ComponentProps<"span">;
  onClick: () => void;
}) {
  const gt = useGT();
  const previous = direction === "previous";
  const label = previous ? gt`Previous turn` : gt`Next turn`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            {...controlProps}
            className={cn(
              NAVIGATION_PLACEMENT[direction],
              "opacity-0",
              interactive ? "pointer-events-auto" : "pointer-events-none",
            )}
          />
        }
      >
        <Button
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          size="icon-micro"
          type="button"
          variant="ghost-muted"
        />
      </TooltipTrigger>
      <TooltipPopup side={previous ? "top" : "bottom"}>{label}</TooltipPopup>
    </Tooltip>
  );
}

function TimelineMinimapNavigationIcon({
  direction,
  disabled,
  hovered,
  focused,
  focusVisible,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  hovered: boolean;
  focused: boolean;
  focusVisible: boolean;
}) {
  const Icon = direction === "previous" ? ChevronUpIcon : ChevronDownIcon;
  return (
    <span
      aria-hidden="true"
      className={cn(
        NAVIGATION_PLACEMENT[direction],
        "rounded-sm transition-opacity duration-150",
        focusVisible && "ring-2 ring-inset ring-ring",
        hovered || focused ? "opacity-100" : "opacity-0",
      )}
      data-minimap-navigation-icon={direction}
    >
      <Button
        aria-disabled={disabled}
        data-pressed={hovered && !disabled ? "" : undefined}
        render={<span />}
        size="icon-micro"
        variant="ghost-muted"
      >
        <Icon className="size-4 text-foreground/90" />
      </Button>
    </span>
  );
}
