import { getRenderedAppearance, subscribeRenderedAppearance } from "~/hooks/useTheme";

export const previewStreamAppearance = {
  current: getRenderedAppearance,
  subscribe: subscribeRenderedAppearance,
};
