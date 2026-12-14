export function themeSetInputProblem({
  themeId,
  theme,
  appearance,
  previewCss,
}: {
  readonly themeId?: unknown;
  readonly theme?: unknown;
  readonly appearance?: unknown;
  readonly previewCss?: unknown;
}): string | undefined {
  if (previewCss !== undefined) {
    if (themeId !== undefined || theme !== undefined || appearance !== undefined) {
      return "Use previewCss by itself, without changing the environment theme or appearance.";
    }
  } else if (themeId === undefined && (theme !== undefined || appearance === undefined)) {
    return "Give `previewCss`, `themeId`, or `appearance`. `theme` needs a `themeId`.";
  }
}
