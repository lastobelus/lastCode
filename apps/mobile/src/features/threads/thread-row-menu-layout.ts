import { getThreadListV2NewBranchMenuTitle } from "./thread-list-v2-row-appearance";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadRuntimeBlocksMarkUnread } from "@t3tools/client-runtime/state/models";
import type { MenuAction } from "@react-native-menu/menu";
import { msg, type useMessages } from "gt-react-native";
import { Platform } from "react-native";
import { LINKED_ARCHIVE_STATUS_ACTION } from "../archive/lastCodeLinkedArchiveRecovery";
import { layoutThreadListV2RowMenuActions, withThreadListV2ArchiveAction } from "./threadListV2";
import { buildThreadPersistenceMenuItems, withThreadMenuDividers } from "./thread-persistence-menu";
import { LINKED_ARCHIVE_STATUS_LABEL } from "@t3tools/client-runtime/state/thread-archive";

type MenuSections = Omit<Parameters<typeof layoutThreadListV2RowMenuActions>[0], "nested">;

export function threadRowDirectMenuItems({
  branch,
  runtime,
  canShareWithGuest,
  canMoveWorkspace,
  canContinueElsewhere,
  m,
}: {
  readonly branch: EnvironmentThreadShell["branch"];
  readonly runtime: EnvironmentThreadShell["runtime"];
  readonly canShareWithGuest: boolean;
  readonly canMoveWorkspace: boolean;
  readonly canContinueElsewhere: boolean;
  readonly m: ReturnType<typeof useMessages>;
}): MenuAction[] {
  return [
    ...(branch
      ? [
          {
            id: "new-thread-on-branch",
            title: getThreadListV2NewBranchMenuTitle(branch, m),
            image: "square.and.pencil",
          },
        ]
      : []),
    { id: "copy-thread", title: m(msg("Copy thread")), image: "text.bubble" },
    { id: "copy-thread-id", title: m(msg("Copy thread ID")), image: "doc.on.doc" },
    ...(canShareWithGuest
      ? [{ id: "share-guest", title: m(msg("Share with guest")), image: "person.badge.plus" }]
      : []),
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
  ];
}

export function decorateThreadRowMenu({
  sections,
  directPrefix,
  archiveFamiliesSupported,
  archivePending,
  persistent,
  hasManagedProcesses,
  canOperateThread,
  persistenceSupported,
  m,
}: {
  readonly sections: MenuSections;
  readonly directPrefix: readonly MenuAction[];
  readonly archiveFamiliesSupported: boolean;
  readonly archivePending: EnvironmentThreadShell["archivePending"];
  readonly persistent: boolean;
  readonly hasManagedProcesses: boolean;
  readonly canOperateThread: boolean;
  readonly persistenceSupported: boolean;
  readonly m: ReturnType<typeof useMessages>;
}) {
  const nested = Platform.OS === "ios";
  const archiveInDirect = sections.direct.some((action) => action.id === "archive");
  const archiveOptions = { archiveFamiliesSupported, archivePending };
  const withArchive = (actions: readonly MenuAction[]) =>
    withThreadListV2ArchiveAction(actions, archiveOptions, m);
  const supportsDividers = Platform.OS === "ios" || Platform.OS === "android";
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
  const secondary = buildThreadPersistenceMenuItems(
    {
      actions: [
        ...(archiveInDirect ? sections.secondary : withArchive(sections.secondary)),
        ...(archiveFamiliesSupported && canOperateThread
          ? [{ id: LINKED_ARCHIVE_STATUS_ACTION, title: m(LINKED_ARCHIVE_STATUS_LABEL) }]
          : []),
      ],
      persistent,
      supported: false,
    },
    m,
  );
  return withThreadMenuDividers(
    layoutThreadListV2RowMenuActions(
      {
        ...sections,
        nested,
        direct: [...directPrefix, ...direct],
        secondary: withThreadMenuDividers(secondary, supportsDividers),
      },
      m,
    ),
    supportsDividers,
  );
}
