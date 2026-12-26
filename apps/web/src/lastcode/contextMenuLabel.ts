import type { ContextMenuItem } from "@t3tools/contracts/ipc";

export function renderWebContextMenuLabel(
  label: HTMLElement,
  webLabel: ContextMenuItem["webLabel"],
  createIcon: (name: string, tone: "neutral") => SVGSVGElement | null,
): void {
  if (!webLabel) return;
  const icon = createIcon(webLabel.icon, "neutral");
  if (!icon) return;
  icon.setAttribute("class", "me-1 inline-block size-3 align-[-0.125em] text-muted-foreground");
  label.replaceChildren(webLabel.beforeIcon, icon, webLabel.afterIcon);
}
