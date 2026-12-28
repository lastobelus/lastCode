import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { MessageSquareLockIcon } from "lucide-react";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { ActivityShimmerOverlay } from "../chat/TimelineRowParts";
import type { SidebarThreadSummary } from "../../types";
import type { resolveSidebarRowStatus } from "../Sidebar.logic";
import { sidebarRowItemFlexClassName } from "./sidebarRowLayout";

// Mounted only while renaming, so each rename starts uncommitted.
export function ThreadRenameInput(props: {
  title: string;
  onTitleChange: (title: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  className?: string | undefined;
}) {
  // Enter and Escape blur the input as it unmounts; that blur must not commit again.
  const settledRef = useRef(false);
  const gt = useGT();
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      value={props.title}
      dir="auto"
      aria-label={gt`Thread title`}
      onChange={(event) => props.onTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        "min-w-0 flex-1 rounded-sm bg-card px-1 text-sm font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground",
        props.className,
      )}
    />
  );
}

type TitleProps = {
  thread: SidebarThreadSummary;
  variant: "card" | "slim" | "folder" | "folder-multiline" | "outline";
  status: ReturnType<typeof resolveSidebarRowStatus>;
  isUnread: boolean;
  isWoke: boolean;
  isActive: boolean;
  titleWraps: boolean;
  titleStretches: boolean;
  shouldRecede: boolean;
  isRegeneratingTitle: boolean;
};

function titleColor({
  variant,
  status,
  isUnread,
  isWoke,
  isActive,
  shouldRecede,
  isRegeneratingTitle,
}: TitleProps) {
  if (isRegeneratingTitle) return "text-muted-foreground";
  if (variant !== "slim") {
    if (shouldRecede)
      return "text-sidebar-foreground/75 group-hover/sidebar-row:text-sidebar-foreground group-focus-visible/sidebar-row:text-sidebar-foreground";
    return status === "failed" && !isUnread && !isWoke
      ? "text-sidebar-foreground/95"
      : "text-sidebar-foreground";
  }
  const highlighted =
    isActive || isWoke || status === "input" || status === "action" || status === "request";
  const color = shouldRecede
    ? "text-secondary-label"
    : highlighted
      ? "text-foreground"
      : isUnread
        ? "text-muted-foreground"
        : "text-secondary-label/70";
  return cn(
    "group-focus-within/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
    color,
  );
}

export function SidebarRowTitle(props: TitleProps) {
  const { thread, titleStretches, shouldRecede, isRegeneratingTitle, titleWraps } = props;
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1 text-start text-sm transition-opacity motion-reduce:transition-none",
        sidebarRowItemFlexClassName({ id: "title", form: null, key: "title" }, titleStretches),
        shouldRecede ? "font-normal" : "font-medium",
        titleColor(props),
        thread.persistent && "italic",
      )}
      dir={textDirection(thread.title)}
    >
      {thread.persistent ? (
        <MessageSquareLockIcon aria-hidden className="size-3.5 shrink-0" />
      ) : null}
      <span
        ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
        className={cn(
          "relative min-w-0",
          titleWraps && !isRegeneratingTitle
            ? "line-clamp-2 break-words whitespace-normal"
            : "truncate",
        )}
      >
        {thread.title}
        {isRegeneratingTitle ? (
          <ActivityShimmerOverlay className="truncate">{thread.title}</ActivityShimmerOverlay>
        ) : null}
      </span>
    </span>
  );
}
