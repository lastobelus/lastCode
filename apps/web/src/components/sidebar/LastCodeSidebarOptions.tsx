import { type Msg, msg, T, useGT, useMessages } from "gt-react";
import { ArrowUpDownIcon } from "lucide-react";
import {
  MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
  type SidebarProjectSortOrder,
  type SidebarThreadSortOrder,
  type SidebarThreadPreviewCount,
} from "@t3tools/contracts/settings";
import { useClientSettings, updateClientSettings } from "~/hooks/useSettings";
import { Menu, MenuGroup, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { TemporaryProjectsToggle } from "../TemporaryProjectsToggle";
import { Button } from "../ui/button";
const SIDEBAR_SORT_LABELS: Record<SidebarProjectSortOrder, string | Msg> = {
  updated_at: msg("Last user message"),
  created_at: msg("Created at"),
  manual: msg({ context: "sort order" })`Manual`,
};
const SIDEBAR_THREAD_SORT_LABELS: Record<SidebarThreadSortOrder, string> = {
  updated_at: msg("Last user message"),
  created_at: msg("Created at"),
};
function clampSidebarThreadPreviewCount(value: number): SidebarThreadPreviewCount {
  return Math.min(
    MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
    Math.max(MIN_SIDEBAR_THREAD_PREVIEW_COUNT, value),
  ) as SidebarThreadPreviewCount;
}

export function LastCodeSidebarOptions() {
  const gt = useGT();
  const messages = useMessages();
  const projectSortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const threadSortOrder = useClientSettings((s) => s.sidebarThreadSortOrder);
  const threadPreviewCount = useClientSettings((s) => s.sidebarThreadPreviewCount);
  const onProjectSortOrderChange = (value: SidebarProjectSortOrder) =>
    updateClientSettings({ sidebarProjectSortOrder: value });
  const onThreadSortOrderChange = (value: SidebarThreadSortOrder) =>
    updateClientSettings({ sidebarThreadSortOrder: value });
  const onThreadPreviewCountChange = (value: SidebarThreadPreviewCount) =>
    updateClientSettings({ sidebarThreadPreviewCount: value });
  const handleThreadPreviewCountChange = (nextValue: number | null) => {
    if (nextValue === null) {
      return;
    }

    const clampedValue = clampSidebarThreadPreviewCount(nextValue);
    if (clampedValue !== threadPreviewCount) {
      onThreadPreviewCountChange(clampedValue);
    }
  };

  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Sidebar options`} />
              }
            />
          }
        >
          <ArrowUpDownIcon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side="right">
          <T>Sidebar options</T>
        </TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" side="bottom">
        <TemporaryProjectsToggle menu />
        <MenuGroup>
          <div className="px-2 py-1 sm:text-xs font-medium text-muted-foreground">
            <T>Sort projects</T>
          </div>
          <MenuRadioGroup
            value={projectSortOrder}
            onValueChange={(value) => {
              onProjectSortOrderChange(value as SidebarProjectSortOrder);
            }}
          >
            {(Object.entries(SIDEBAR_SORT_LABELS) as Array<[SidebarProjectSortOrder, string]>).map(
              ([value, label]) => (
                <MenuRadioItem key={value} value={value}>
                  {messages(label)}
                </MenuRadioItem>
              ),
            )}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuGroup>
          <div className="px-2 pt-2 pb-1 sm:text-xs font-medium text-muted-foreground">
            <T>Sort threads</T>
          </div>
          <MenuRadioGroup
            value={threadSortOrder}
            onValueChange={(value) => {
              onThreadSortOrderChange(value as SidebarThreadSortOrder);
            }}
          >
            {(
              Object.entries(SIDEBAR_THREAD_SORT_LABELS) as Array<[SidebarThreadSortOrder, string]>
            ).map(([value, label]) => (
              <MenuRadioItem key={value} value={value}>
                {messages(label)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuGroup>
          <div className="px-2 pt-2 pb-1 text-muted-foreground sm:text-xs font-medium">
            <T>Visible threads</T>
          </div>
          <div className="px-2 py-1">
            <NumberField
              aria-label={gt`Visible thread count`}
              className="w-28"
              max={MAX_SIDEBAR_THREAD_PREVIEW_COUNT}
              min={MIN_SIDEBAR_THREAD_PREVIEW_COUNT}
              onValueChange={handleThreadPreviewCountChange}
              size="sm"
              step={1}
              value={threadPreviewCount}
            >
              <NumberFieldGroup>
                <NumberFieldDecrement
                  aria-label={gt`Decrease visible thread count`}
                  className="[&_svg]:size-3.5"
                />
                <NumberFieldInput
                  aria-label={gt`Visible thread count`}
                  inputMode="numeric"
                  onKeyDownCapture={(event) => {
                    event.stopPropagation();
                  }}
                />
                <NumberFieldIncrement
                  aria-label={gt`Increase visible thread count`}
                  className="[&_svg]:size-3.5"
                />
              </NumberFieldGroup>
            </NumberField>
          </div>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
