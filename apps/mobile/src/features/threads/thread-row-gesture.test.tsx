import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GestureResponderEvent, PressableProps } from "react-native";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import type { MenuProps } from "../../components/ui/Menu.types";
import { makeThreadShellFixture } from "../../test-fixtures";
import { ThreadRowGesture } from "./thread-row-gesture";

const harness = vi.hoisted(() => ({
  platform: "ios",
  pressable: undefined as PressableProps | undefined,
  nativeMenu: undefined as MenuProps | undefined,
  openMenu: vi.fn(),
  closeSwipe: vi.fn(),
  selectThread: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", isPad: false },
  View: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useWindowDimensions: () => ({ width: 400 }),
  Pressable: (props: PressableProps) => {
    harness.pressable = props;
    return null;
  },
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("../../lib/useHoverGesture", () => ({
  useHoverGesture: () => ({ hovered: false }),
}));
vi.mock("../home/swipe-row-activation", () => ({
  useSwipeRowDormant: () => false,
}));
vi.mock("../home/thread-swipe-actions", () => ({
  ThreadSwipeable: ({ children }: { children: (close: () => void) => ReactNode }) =>
    children(harness.closeSwipe),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("./ThreadGroupEditSheet", () => ({ ThreadGroupTint: () => null }));
vi.mock("./thread-card-row-content", () => ({ ThreadCardRowContent: () => null }));
vi.mock("./thread-slim-row-content", () => ({ ThreadSlimRowContent: () => null }));
vi.mock("./CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("expo-haptics", () => ({
  impactAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Medium: "medium" },
}));
vi.mock("../../components/ui/AndroidAnchoredMenu.android", () => ({
  AndroidAnchoredMenu: ({ children }: { children: (open: () => void) => ReactNode }) =>
    children(harness.openMenu),
}));
vi.mock("@react-native-menu/menu", () => ({
  MenuView: (props: MenuProps) => {
    harness.nativeMenu = props;
    return <>{props.children}</>;
  },
}));
vi.mock("uniwind", () => ({ withUniwind: (component: unknown) => component }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("../../components/ui/Menu", async (importOriginal) => {
  const { Menu: IosMenu } = await importOriginal<typeof import("../../components/ui/Menu")>();
  const { Menu: AndroidMenu } = await import("../../components/ui/Menu.android");
  return {
    Menu: (props: MenuProps) =>
      harness.platform === "android" ? <AndroidMenu {...props} /> : <IosMenu {...props} />,
  };
});

const thread = makeThreadShellFixture({ id: ThreadId.make("row-thread"), title: "Thread" });
const touchEvent = () =>
  ({ nativeEvent: { identifier: 1 }, persist: vi.fn() }) as unknown as GestureResponderEvent;

function renderRow(platform: "android" | "ios", variant: "card" | "slim") {
  harness.platform = platform;
  // The content is mocked. The fixture supplies the fields consumed by the gesture and menu.
  const props = {
    row: { thread, variant, onSelectThread: harness.selectThread },
    state: { cleanupPending: false, cleanupFailed: false, rowAppearance: {} },
    swipe: {
      buttons: { primary: "settle", secondary: null },
      primaryAction: { label: "Settle" },
      secondaryAction: null,
      fullSwipeAction: "primary",
      canUseMenu: true,
    },
    snooze: { customSnoozeOpen: false },
    menuActions: [{ id: "settle", title: "Settle" }],
    onMenuAction: vi.fn(),
    handleDelete: vi.fn(),
    archiveFamiliesSupported: true,
    metrics: {},
    accessibility: { threadAccessibilityLabel: thread.title },
  } as unknown as Parameters<typeof ThreadRowGesture>[0];
  renderToStaticMarkup(<ThreadRowGesture {...props} />);
  expect(harness.pressable).toBeDefined();
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.pressable = undefined;
  harness.nativeMenu = undefined;
});

it.each(["card", "slim"] as const)("opens the Android context menu from a %s row", (variant) => {
  renderRow("android", variant);

  harness.pressable?.onLongPress?.(touchEvent());

  expect(harness.openMenu).toHaveBeenCalledOnce();
  expect(harness.selectThread).not.toHaveBeenCalled();
});

it.each(["card", "slim"] as const)(
  "suppresses iOS navigation while a %s row menu opens",
  (variant) => {
    renderRow("ios", variant);
    const event = touchEvent();
    harness.pressable?.onTouchStart?.(event);
    harness.nativeMenu?.onMenuInteractionStart?.();
    harness.nativeMenu?.onOpenMenu?.();
    harness.pressable?.onPress?.(event);

    expect(harness.selectThread).not.toHaveBeenCalled();
    expect(harness.closeSwipe).not.toHaveBeenCalled();

    harness.nativeMenu?.onCloseMenu?.();
    harness.pressable?.onTouchStart?.(event);
    harness.pressable?.onPress?.(event);

    expect(harness.closeSwipe).toHaveBeenCalledOnce();
    expect(harness.selectThread).toHaveBeenCalledExactlyOnceWith(thread);
  },
);
