import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { mSource, type M, msg } from "gt-react";

export function lastcodeThreadPersistenceAction(
  input: {
    readonly persistent: boolean;
    readonly supported: boolean;
  },
  m: M = mSource,
): ContextMenuItem | null {
  if (!input.supported) return null;
  return {
    id: input.persistent ? "disable-persistence" : "mark-persistent",
    label: input.persistent
      ? m(msg("Disable persistent thread"))
      : m(msg("Mark as persistent thread")),
    icon: "message-square-lock",
  };
}

export function protectLegacyThreadActions(
  items: ReadonlyArray<ContextMenuItem>,
  persistent: boolean,
  m: M = mSource,
): ContextMenuItem[] {
  if (!persistent) return [...items];
  return items.map((item) =>
    item.id === "archive" || item.id === "delete"
      ? {
          ...item,
          label: m(msg`${{ label: item.label }} (disable persistence first)`),
          disabled: true,
        }
      : item,
  );
}
