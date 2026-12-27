import { getThreadListNewBranchMenuTitle } from "./thread-list-row-appearance";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadRuntimeBlocksMarkUnread,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import type { MenuAction } from "@react-native-menu/menu";
import { msg, type useMessages } from "gt-react-native";
import { Platform } from "react-native";
import { LINKED_ARCHIVE_STATUS_ACTION } from "../archive/lastCodeLinkedArchiveRecovery";
import { layoutThreadListRowMenuActions } from "@t3tools/client-runtime/state/thread-list";
import { withThreadListArchiveAction } from "./threadList";
import { buildThreadPersistenceMenuItems, withThreadMenuDividers } from "./thread-persistence-menu";
import { LINKED_ARCHIVE_STATUS_LABEL } from "@t3tools/client-runtime/state/thread-archive";

type MenuSections = Parameters<typeof layoutThreadListRowMenuActions<MenuAction>>[0];

export function threadRowGroupedMenuItems({
  branch,
  runtime,
  canShareWithGuest,
  canMoveWorkspace,
  canContinueElsewhere,
  canTurnIntoProject,
  m,
}: {
  readonly branch: EnvironmentThreadShell["branch"];
  readonly runtime: EnvironmentThreadShell["runtime"];
  readonly canShareWithGuest: boolean;
  readonly canMoveWorkspace: boolean;
  readonly canContinueElsewhere: boolean;
  readonly canTurnIntoProject: boolean;
  readonly m: ReturnType<typeof useMessages>;
}) {
  const organize: MenuAction[] = [
    ...(canMoveWorkspace
      ? [
          {
            id: "move-workspace",
            title: m(msg("Move to project…")),
            image: "folder",
            attributes: { disabled: threadRuntimeBlocksMarkUnread(runtime) },
          } satisfies MenuAction,
        ]
      : []),
    ...(canTurnIntoProject
      ? [
          {
            id: "turn-into-project",
            title: m(msg("Turn into project")),
            image: "folder.badge.plus",
            attributes: { disabled: threadRuntimeIsActive(runtime) },
          },
        ]
      : []),
    ...(branch
      ? [
          {
            id: "new-thread-on-branch",
            title: getThreadListNewBranchMenuTitle(branch, m),
            image: "square.and.pencil",
          },
        ]
      : []),
  ];
  const handOff: MenuAction[] = [
    ...(canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere",
            title: m(msg("Continue on another machine")),
            image: "arrow.up.right",
            // The server refuses a move while a turn runs.
            attributes: { disabled: threadRuntimeBlocksMarkUnread(runtime) },
          } satisfies MenuAction,
        ]
      : []),
    ...(canShareWithGuest
      ? [{ id: "share-guest", title: m(msg("Share with guest")), image: "person.badge.plus" }]
      : []),
  ];
  const copy: MenuAction[] = [
    { id: "copy-thread", title: m(msg("Copy thread")), image: "text.bubble" },
    { id: "copy-thread-id", title: m(msg("Copy thread ID")), image: "doc.on.doc" },
  ];
  return { organize, handOff, copy };
}

export function decorateThreadRowMenu({
  sections,
  archiveFamiliesSupported,
  archivePending,
  persistent,
  hasManagedProcesses,
  canOperateThread,
  persistenceSupported,
  triageOnly,
  m,
}: {
  readonly sections: MenuSections;
  readonly archiveFamiliesSupported: boolean;
  readonly archivePending: EnvironmentThreadShell["archivePending"];
  readonly persistent: boolean;
  readonly hasManagedProcesses: boolean;
  readonly canOperateThread: boolean;
  readonly persistenceSupported: boolean;
  readonly triageOnly: boolean;
  readonly m: ReturnType<typeof useMessages>;
}) {
  const archiveInDirect = sections.direct.some((action) => action.id === "archive");
  const archiveOptions = { archiveFamiliesSupported, archivePending };
  const withArchive = (actions: readonly MenuAction[]) =>
    withThreadListArchiveAction(actions, archiveOptions, m);
  const supportsDividers = !triageOnly && (Platform.OS === "ios" || Platform.OS === "android");
  const direct = buildThreadPersistenceMenuItems(
    {
      actions: [
        ...(hasManagedProcesses
          ? [
              {
                id: "stop-thread-processes",
                title: m(msg("Stop all previews & processes")),
                image: "stop.fill",
                attributes: { destructive: true },
              },
            ]
          : []),
        ...(archiveInDirect ? withArchive(sections.direct) : sections.direct),
      ],
      persistent,
      supported: persistenceSupported,
    },
    m,
  );
  const trailing = sections.trailing ?? [];
  const linkedArchiveActions =
    archiveFamiliesSupported && canOperateThread
      ? [{ id: LINKED_ARCHIVE_STATUS_ACTION, title: m(LINKED_ARCHIVE_STATUS_LABEL) }]
      : [];
  const protect = (actions: readonly MenuAction[]) =>
    buildThreadPersistenceMenuItems({ actions, persistent, supported: false }, m);
  return withThreadMenuDividers(
    layoutThreadListRowMenuActions(
      {
        ...sections,
        direct,
        trailing: protect([
          ...(archiveInDirect ? trailing : withArchive(trailing)),
          ...linkedArchiveActions,
        ]),
        destructive: protect(sections.destructive ?? []),
      },
      m,
    ),
    supportsDividers,
  );
}
