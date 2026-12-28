import { threadKey } from "@t3tools/client-runtime/state/entities";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { hiddenThreadKeys } from "@t3tools/shared/threadTags";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";
import { environmentSnapshotAtom } from "../../state/shell";
import { serverEnvironment } from "../../state/server";
import { tagMatches } from "./state";

const tagResultPages = Atom.family((key: string) => {
  const target = JSON.parse(key) as {
    environmentIds: EnvironmentId[];
    tag: string;
    archived: boolean;
    includeHidden?: boolean;
  };
  return Atom.make((get) => {
    let loading = false;
    let failed = false;
    const settings = target.environmentIds.map((environmentId) => ({
      environmentId,
      hiddenTags: target.includeHidden
        ? null
        : get(serverEnvironment.hiddenThreadTagsAtom(environmentId)),
    }));
    const hidingAnywhere = settings.some(({ hiddenTags }) => hiddenTags !== null);
    // The family registry includes these query pages, so use the shell stream before rows merge.
    const liveShells = hidingAnywhere
      ? settings.map((setting) => ({
          ...setting,
          threads: get(environmentSnapshotAtom(setting.environmentId))?.threads ?? [],
        }))
      : [];
    const hidden = hiddenThreadKeys(liveShells);
    const hiddenKeys = [...hidden];
    const loadedKeys = liveShells.flatMap(({ environmentId, threads }) =>
      threads.map(({ id }) => threadKey({ environmentId, threadId: id })),
    );
    const environments = settings.map(({ environmentId, hiddenTags }) => {
      const threads: OrchestrationV2ThreadShell[] = [];
      const reads: { snapshotSequence: number; threads: readonly OrchestrationV2ThreadShell[] }[] =
        [];
      const uiVisibility = hidingAnywhere
        ? {
            environmentId,
            hiddenTags,
            hiddenThreadKeys: hiddenKeys,
            loadedThreadKeys: loadedKeys,
            hidingAnywhere,
          }
        : undefined;
      let cursor = 0;
      while (true) {
        const result = get(
          tagMatches({
            environmentId,
            input: {
              tag: target.tag,
              archived: target.archived,
              cursor,
              limit: 100,
              ...(uiVisibility === undefined ? {} : { uiVisibility }),
            },
          }),
        );
        const page = Option.getOrNull(AsyncResult.value(result));
        loading ||= result.waiting || AsyncResult.isInitial(result);
        failed ||= AsyncResult.isFailure(result);
        if (uiVisibility !== undefined && (!AsyncResult.isSuccess(result) || result.waiting))
          return { environmentId, threads: [], reads: [] };
        if (page) {
          const rows = page.threads.filter(
            (thread) => !hidden.has(threadKey({ environmentId, threadId: thread.id })),
          );
          threads.push(...rows);
          reads.push({ snapshotSequence: page.snapshotSequence, threads: rows });
        }
        if (page?.nextCursor == null) break;
        if (page.nextCursor <= cursor) {
          failed = true;
          break;
        }
        cursor = page.nextCursor;
      }
      return { environmentId, threads, reads };
    });
    return { environments, loading, failed };
  });
});

export const tagResultRows = Atom.family((key: string) =>
  Atom.make((get) => {
    const result = get(tagResultPages(key));
    return {
      ...result,
      threads: result.environments
        .flatMap(({ environmentId, threads }) =>
          threads.map((thread) => presentThreadShell(environmentId, thread)),
        )
        .sort(
          (a, b) =>
            b.updatedAt.localeCompare(a.updatedAt) ||
            scopedThreadKey(scopeThreadRef(a.environmentId, a.id)).localeCompare(
              scopedThreadKey(scopeThreadRef(b.environmentId, b.id)),
            ),
        ),
    };
  }),
);

export const tagResultShells = Atom.family((key: string) => {
  const { queryKey, environmentId } = JSON.parse(key) as {
    queryKey: string;
    environmentId: EnvironmentId;
  };
  return Atom.map(
    tagResultPages(queryKey),
    (result) =>
      result.environments.find((environment) => environment.environmentId === environmentId)
        ?.reads ?? [],
  );
});
