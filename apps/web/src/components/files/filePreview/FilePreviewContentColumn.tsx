import type { ReactNode, Ref } from "react";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";

export function FilePreviewContentColumn({
  visible,
  keepsDocuments,
  showFocusTarget,
  focusRef,
  onFocusContent,
  children,
}: {
  visible: boolean;
  keepsDocuments: boolean;
  showFocusTarget: boolean;
  focusRef: Ref<HTMLDivElement>;
  onFocusContent: () => void;
  children: ReactNode;
}) {
  const gt = useGT();
  return (
    <div
      className={cn(
        "min-w-0 flex-1 flex-col overflow-hidden",
        visible
          ? "flex"
          : keepsDocuments
            ? "pointer-events-none invisible absolute inset-0 flex"
            : "hidden",
        keepsDocuments && visible && "relative",
      )}
    >
      {showFocusTarget ? (
        // The 1px focus target passes focus to the editor after the workspace focus check.
        <div
          ref={focusRef}
          tabIndex={-1}
          data-workspace-focus-default
          data-file-content-focus
          aria-label={gt`File contents`}
          className="sr-only"
          onFocus={onFocusContent}
        />
      ) : null}
      {children}
    </div>
  );
}
