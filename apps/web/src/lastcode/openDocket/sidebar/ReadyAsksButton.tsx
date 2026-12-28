import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { MessageCircleQuestionIcon } from "lucide-react";
import { useEffect } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Button } from "~/components/ui/button";
import { SidebarMenuButton } from "~/components/ui/sidebar";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useSidebarMode } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { openDocketAtoms } from "../openDocketAtoms";
import {
  missingReadyThreadEnvironments,
  mountReadyThreadShells,
  readyAsksComplete,
  readyAsksTotal,
  retryReadyThreadShells,
  useReadyAsksFilter,
} from "./readyAsks";

const readyAskBadgeClassName =
  "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-3xs leading-none font-medium text-primary-foreground tabular-nums";

function ReadyThreadShellSource({ environmentId }: { readonly environmentId: EnvironmentId }) {
  useAtomValue(mountReadyThreadShells(environmentId));
  return null;
}

function ReadyThreadShellSources() {
  const environments = useAtomValue(missingReadyThreadEnvironments);
  return environments.map((id) => <ReadyThreadShellSource key={id} environmentId={id} />);
}

function RetryReadyThreadShells() {
  useAtomValue(retryReadyThreadShells);
  return null;
}

function ReadyAsksControl({ onBackdrop }: { readonly onBackdrop: boolean }) {
  const gt = useGT();
  const total = useAtomValue(readyAsksTotal);
  const complete = useAtomValue(readyAsksComplete);
  const active = useReadyAsksFilter((state) => state.active);
  const setActive = useReadyAsksFilter((state) => state.setActive);
  const onInactiveBackdrop = onBackdrop && !active;
  const label = complete
    ? gt`Ready asks (${{ total }})`
    : gt`Ready asks (at least ${{ total }}, results incomplete)`;
  return (
    <>
      <ReadyThreadShellSources />
      {active ? <RetryReadyThreadShells /> : null}
      {total > 0 || active || !complete ? (
        <SharedTooltipTrigger
          label={label}
          side="bottom"
          render={
            <SidebarMenuButton
              type="button"
              size="sm"
              isActive={active}
              className="w-auto shrink-0 [--sidebar-control-gap:--spacing(0.75)] [--sidebar-row-content-inset:--spacing(1.5)] [-webkit-app-region:no-drag]"
              aria-label={label}
              aria-pressed={active}
              onClick={() => setActive(!active)}
            />
          }
        >
          <MessageCircleQuestionIcon
            aria-hidden
            className={cn(
              "size-3.5 forced-colors:text-inherit!",
              onInactiveBackdrop ? "text-white!" : "text-primary!",
            )}
          />
          <span
            aria-hidden
            className={cn(
              readyAskBadgeClassName,
              "forced-colors:bg-transparent forced-colors:text-inherit!",
              onInactiveBackdrop && "bg-white text-black",
            )}
          >
            {total}
            {complete ? "" : "+"}
          </span>
        </SharedTooltipTrigger>
      ) : null}
    </>
  );
}

export function ReadyAsksButton({ onBackdrop = false }: { readonly onBackdrop?: boolean }) {
  const mode = useSidebarMode();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The shared tag view must release the filter when switching away from the LastCode sidebar.
  useEffect(() => {
    if (mode === "inbox" && useReadyAsksFilter.getState().active) {
      useReadyAsksFilter.getState().setActive(false);
    }
  }, [mode]);
  return mode === "lastcode" ? <ReadyAsksControl onBackdrop={onBackdrop} /> : null;
}

export function ReadyAskBadge({ thread }: { readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const count = useAtomValue(openDocketAtoms.readyCount(thread));
  if (!count) return null;
  return (
    <span
      className={readyAskBadgeClassName}
      role="img"
      aria-label={count === 1 ? gt`1 ask ready for you` : gt`${{ count }} asks ready for you`}
    >
      {count}
    </span>
  );
}

export function EmptyReadyAsks({
  tagged = false,
  incomplete = false,
  emptyLabel,
}: {
  readonly tagged?: boolean;
  readonly incomplete?: boolean;
  readonly emptyLabel?: string;
}) {
  const complete = useAtomValue(readyAsksComplete) && !incomplete;
  const setActive = useReadyAsksFilter((state) => state.setActive);
  return (
    <div className="space-y-1 px-2 py-2 text-xs text-muted-foreground">
      <p>
        {!complete ? (
          <T>Results incomplete; some ready threads may not be shown</T>
        ) : (
          (emptyLabel ??
          (tagged ? <T>No ready asks with this tag</T> : <T>No asks are ready for you</T>))
        )}
      </p>
      <Button type="button" size="xs" variant="ghost" onClick={() => setActive(false)}>
        <T>Show all threads</T>
      </Button>
    </div>
  );
}
