import type { MenuAction } from "@react-native-menu/menu";
import { msg, type useMessages, type Msg } from "gt-react-native";

/** A menu action as a table holds it: its `title` is a `msg()` message until the menu opens. */
type UnresolvedMenuAction = Omit<MenuAction, "title"> & { readonly title: string | Msg };

const ARCHIVE_ACTION: UnresolvedMenuAction = {
  id: "archive",
  title: msg({ context: "verb, thread action" })`Archive`,
  image: "archivebox",
};

const DELETE_ACTION: UnresolvedMenuAction = {
  id: "delete",
  title: msg({ context: "verb, thread action" })`Delete`,
  image: "trash",
  attributes: { destructive: true },
};

const FAILED_CLEANUP_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "retry-worktree-cleanup",
    title: msg({ context: "retry worktree cleanup" })`Retry`,
    image: "arrow.clockwise",
  },
  { id: "keep-worktree", title: msg("Keep worktree"), image: "externaldrive" },
];

const LANE_MENU = {
  card: {
    primary: {
      id: "settle",
      title: msg({ context: "verb, thread action" })`Settle`,
      image: "checkmark",
    },
    reorder: "all",
    pin: true,
    autoSettle: true,
    archiveInTrailing: true,
  },
  slim: {
    primary: {
      id: "unsettle",
      title: msg({ context: "verb, thread action" })`Un-settle`,
      image: "arrow.uturn.backward",
    },
    reorder: "arrange",
    pin: true,
    autoSettle: true,
    archiveInTrailing: true,
  },
  snoozed: {
    primary: { id: "unsnooze", title: msg("Wake thread"), image: "clock" },
    reorder: "none",
    pin: false,
    autoSettle: true,
    archiveInTrailing: true,
  },
  legacy: {
    primary: ARCHIVE_ACTION,
    reorder: "all",
    pin: true,
    autoSettle: false,
    archiveInTrailing: false,
  },
} as const;
type MenuLane = keyof typeof LANE_MENU;

export const TRIAGE_MENU_ACTION_IDS = new Set(["settle", "snooze", "unsettle", "unsnooze"]);

export function resolveThreadRowMenuLane(
  snoozed: boolean,
  settlementSupported: boolean,
  variant: "card" | "slim" | "folder",
): MenuLane {
  if (snoozed) return "snoozed";
  return settlementSupported ? (variant === "slim" ? "slim" : "card") : "legacy";
}

function localizeAction(
  action: UnresolvedMenuAction,
  m: ReturnType<typeof useMessages>,
): MenuAction {
  return { ...action, title: m(action.title) };
}

export function failedCleanupMenuItems(m: ReturnType<typeof useMessages>) {
  return FAILED_CLEANUP_MENU_ACTIONS.map((action) => localizeAction(action, m));
}

function reorderActions(policy: (typeof LANE_MENU)[MenuLane]["reorder"], actions: MenuAction[]) {
  if (policy === "none") return [];
  if (policy === "arrange") return actions.filter((action) => action.id === "arrange");
  return actions;
}

export function threadRowMenuSections(
  lane: MenuLane,
  options: {
    readonly quickTail: MenuAction[];
    readonly secondary: MenuAction[];
    readonly organize: MenuAction[];
    readonly handOff: MenuAction[];
    readonly copy: MenuAction[];
    readonly autoSettleMenuItems: MenuAction[];
    readonly reorderMenuItems: MenuAction[];
    readonly pinMenuItems: MenuAction[];
    readonly offersSnooze: boolean;
    readonly snoozePresetActions: MenuAction[];
    readonly m: ReturnType<typeof useMessages>;
  },
) {
  const policy = LANE_MENU[lane];
  const { m } = options;
  return {
    direct: [
      localizeAction(policy.primary, m),
      ...cardSnoozeActions(lane, options.offersSnooze, options.snoozePresetActions, m),
      ...(policy.pin ? options.pinMenuItems : []),
      ...options.quickTail,
    ],
    secondary: options.secondary,
    organize: [...options.organize, ...reorderActions(policy.reorder, options.reorderMenuItems)],
    handOff: options.handOff,
    trailing: [
      ...options.copy,
      ...(policy.autoSettle ? options.autoSettleMenuItems : []),
      ...(policy.archiveInTrailing ? [localizeAction(ARCHIVE_ACTION, m)] : []),
    ],
    destructive: [localizeAction(DELETE_ACTION, m)],
  };
}

function cardSnoozeActions(
  lane: MenuLane,
  offersSnooze: boolean,
  subactions: MenuAction[],
  m: ReturnType<typeof useMessages>,
): MenuAction[] {
  if (lane !== "card" || !offersSnooze) return [];
  return [
    {
      id: "snooze",
      title: m(msg({ context: "verb, thread action" })`Snooze`),
      image: "clock",
      subactions,
    },
  ];
}
