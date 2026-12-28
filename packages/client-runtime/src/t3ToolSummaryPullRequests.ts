import { msg, plural, part } from "gt-i18n";

import { countedSummary, type SummaryHandlers } from "./t3ToolSummaryContext.ts";

/** One PR per single call; a batch counts what its result reports. Null when a count was lost. */
function pullRequestCount(
  calls: ReadonlyArray<{
    readonly input: Record<string, unknown> | undefined;
    readonly output: Record<string, unknown> | undefined;
  }>,
  countKey: "linkedCount" | "unlinkedCount",
): number | null {
  let count = 0;
  for (const call of calls) {
    const reported = call.output?.[countKey];
    if (typeof reported === "number") count += reported;
    else if (call.input?.url !== undefined || call.input?.number !== undefined) count += 1;
    // A batch result too large to compact loses its count, so the label drops the number.
    else return null;
  }
  return count;
}

export const pullRequestSummaries = {
  "watch-pr"({ selected, done, resolve }) {
    // No watch starts on a pull request that already merged or closed.
    const unwatched = selected.filter((call) => call.output?.watching === false).length;
    const watching = selected.length - unwatched;
    return !done
      ? resolve(
          msg`${plural(
            { count: selected.length },
            {
              one: part`Tried to watch ${{ count: selected.length }} pull request`,
              other: part`Tried to watch ${{ count: selected.length }} pull requests`,
            },
          )}`,
        )
      : watching === 0
        ? resolve(
            msg`${plural(
              { count: unwatched },
              {
                one: part`Did not watch ${{ count: unwatched }} pull request`,
                other: part`Did not watch ${{ count: unwatched }} pull requests`,
              },
            )}`,
          )
        : unwatched === 0
          ? resolve(
              msg`${plural(
                { count: watching },
                {
                  one: part`Watching ${{ count: watching }} pull request`,
                  other: part`Watching ${{ count: watching }} pull requests`,
                },
              )}`,
            )
          : resolve(
              msg`${plural(
                { watching },
                {
                  one: part`Watching ${{ watching }} pull request, ${{ unwatched }} not watched`,
                  other: part`Watching ${{ watching }} pull requests, ${{ unwatched }} not watched`,
                },
              )}`,
            );
  },

  "unwatch-pr": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Stopped watching ${{ count }} pull request`,
          other: part`Stopped watching ${{ count }} pull requests`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to stop watching ${{ count }} pull request`,
          other: part`Tried to stop watching ${{ count }} pull requests`,
        },
      )}`,
  }),

  "link-pr"({ selected, done, resolve }) {
    const count = pullRequestCount(selected, "linkedCount");
    if (count === null) {
      return done
        ? resolve(msg("Linked pull requests"))
        : resolve(msg("Tried to link pull requests"));
    } else {
      return done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Linked ${{ count }} pull request`,
                other: part`Linked ${{ count }} pull requests`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to link ${{ count }} pull request`,
                other: part`Tried to link ${{ count }} pull requests`,
              },
            )}`,
          );
    }
  },

  "unlink-pr"({ selected, done, resolve }) {
    const count = pullRequestCount(selected, "unlinkedCount");
    if (count === null) {
      return done
        ? resolve(msg("Unlinked pull requests"))
        : resolve(msg("Tried to unlink pull requests"));
    } else {
      return done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Unlinked ${{ count }} pull request`,
                other: part`Unlinked ${{ count }} pull requests`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to unlink ${{ count }} pull request`,
                other: part`Tried to unlink ${{ count }} pull requests`,
              },
            )}`,
          );
    }
  },

  "list-prs"({ selected, done, resolve }) {
    const count = selected.length;
    if (count === 1) {
      return done
        ? resolve(msg("Checked linked pull requests"))
        : resolve(msg("Tried to check linked pull requests"));
    } else {
      return done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Checked linked pull requests ${{ count }} time`,
                other: part`Checked linked pull requests ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to check linked pull requests ${{ count }} time`,
                other: part`Tried to check linked pull requests ${{ count }} times`,
              },
            )}`,
          );
    }
  },

  "read-pr": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Read ${{ count }} pull request`,
          other: part`Read ${{ count }} pull requests`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to read ${{ count }} pull request`,
          other: part`Tried to read ${{ count }} pull requests`,
        },
      )}`,
  }),

  "list-repo-prs": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed pull requests ${{ count }} time`,
          other: part`Listed pull requests ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list pull requests ${{ count }} time`,
          other: part`Tried to list pull requests ${{ count }} times`,
        },
      )}`,
  }),

  "search-repo-prs": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          "=1": "Searched pull requests",
          other: part`Searched pull requests ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          "=1": "Tried to search pull requests",
          other: part`Tried to search pull requests ${{ count }} times`,
        },
      )}`,
  }),

  "create-pr"({ selected, done, resolve }) {
    // An open PR for the branch is returned rather than duplicated.
    const existing = selected.filter((call) => call.output?.created === false).length;
    const opened = selected.length - existing;
    return !done
      ? resolve(
          msg`${plural(
            { count: selected.length },
            {
              one: part`Tried to open ${{ count: selected.length }} pull request`,
              other: part`Tried to open ${{ count: selected.length }} pull requests`,
            },
          )}`,
        )
      : opened === 0
        ? resolve(
            msg`${plural(
              { count: existing },
              {
                one: part`Found ${{ count: existing }} open pull request`,
                other: part`Found ${{ count: existing }} open pull requests`,
              },
            )}`,
          )
        : existing === 0
          ? resolve(
              msg`${plural(
                { count: opened },
                {
                  one: part`Opened ${{ count: opened }} pull request`,
                  other: part`Opened ${{ count: opened }} pull requests`,
                },
              )}`,
            )
          : resolve(
              msg`${plural(
                { opened },
                {
                  one: part`Opened ${{ opened }} pull request, found ${{ existing }} open`,
                  other: part`Opened ${{ opened }} pull requests, found ${{ existing }} open`,
                },
              )}`,
            );
  },

  "update-pr": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Updated ${{ count }} pull request`,
          other: part`Updated ${{ count }} pull requests`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to update ${{ count }} pull request`,
          other: part`Tried to update ${{ count }} pull requests`,
        },
      )}`,
  }),

  "respond-pr": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Responded on pull requests ${{ count }} time`,
          other: part`Responded on pull requests ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to respond on pull requests ${{ count }} time`,
          other: part`Tried to respond on pull requests ${{ count }} times`,
        },
      )}`,
  }),

  "merge-pr"({ selected, done, resolve }) {
    // Auto-merge and merge queues leave the PR open until it lands.
    const queued = selected.filter((call) =>
      call.output?.state === undefined ? call.input?.auto === true : call.output.state !== "merged",
    ).length;
    const merged = selected.length - queued;
    return !done
      ? resolve(
          msg`${plural(
            { count: selected.length },
            {
              one: part`Tried to merge ${{ count: selected.length }} pull request`,
              other: part`Tried to merge ${{ count: selected.length }} pull requests`,
            },
          )}`,
        )
      : merged === 0
        ? resolve(
            msg`${plural(
              { count: queued },
              {
                one: part`Queued ${{ count: queued }} pull request to merge`,
                other: part`Queued ${{ count: queued }} pull requests to merge`,
              },
            )}`,
          )
        : queued === 0
          ? resolve(
              msg`${plural(
                { count: merged },
                {
                  one: part`Merged ${{ count: merged }} pull request`,
                  other: part`Merged ${{ count: merged }} pull requests`,
                },
              )}`,
            )
          : resolve(
              msg`${plural(
                { merged },
                {
                  one: part`Merged ${{ merged }} pull request, queued ${{ queued }}`,
                  other: part`Merged ${{ merged }} pull requests, queued ${{ queued }}`,
                },
              )}`,
            );
  },

  "review-pr": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Reviewed ${{ count }} pull request`,
          other: part`Reviewed ${{ count }} pull requests`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to review ${{ count }} pull request`,
          other: part`Tried to review ${{ count }} pull requests`,
        },
      )}`,
  }),
} satisfies SummaryHandlers;
