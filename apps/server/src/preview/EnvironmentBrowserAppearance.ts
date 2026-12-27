import type {
  PreviewAppearancePreference,
  PreviewViewerAppearance,
} from "@t3tools/contracts/preview";
import type { Page } from "playwright-core";

export interface EnvironmentBrowserAppearanceReport {
  readonly scheme: PreviewViewerAppearance;
  readonly order: number;
}

export function createEnvironmentBrowserAppearance(page: Pick<Page, "emulateMedia">) {
  let viewerAppearance: PreviewViewerAppearance | null = null;
  let scheduled: PreviewViewerAppearance | null | undefined = null;
  let pending = Promise.resolve();

  return (
    preference: PreviewAppearancePreference,
    viewers: Iterable<{
      readonly id: string;
      readonly appearance: EnvironmentBrowserAppearanceReport | undefined;
    }>,
    controller: string | null,
  ): Promise<void> => {
    // A shared page has one media scheme. Keep the first reporting viewer's scheme until
    // a controller reports one, and keep the last scheme between stream connections.
    let first: EnvironmentBrowserAppearanceReport | undefined;
    let controlling: PreviewViewerAppearance | undefined;
    for (const viewer of viewers) {
      if (viewer.appearance === undefined) continue;
      if (viewer.id === controller) {
        controlling = viewer.appearance.scheme;
        break;
      }
      if (first === undefined || viewer.appearance.order < first.order) first = viewer.appearance;
    }
    viewerAppearance = controlling ?? first?.scheme ?? viewerAppearance;
    const colorScheme = preference === "system" ? viewerAppearance : preference;
    if (colorScheme === scheduled) return pending;
    scheduled = colorScheme;
    const next = pending.catch(() => {}).then(() => page.emulateMedia({ colorScheme }));
    pending = next;
    void next.catch(() => {
      if (pending === next) scheduled = undefined;
    });
    return next;
  };
}
