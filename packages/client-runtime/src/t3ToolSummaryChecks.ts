import { msg, plural, part, type M } from "gt-i18n";

import {
  asRecord,
  countedSummary,
  type SummaryCall,
  type SummaryHandlers,
} from "./t3ToolSummaryContext.ts";

function countOutcomes(
  calls: ReadonlyArray<SummaryCall>,
  field: "guides" | "checks",
  matches: (item: unknown) => boolean,
) {
  const outcomes = calls.flatMap(({ output }) => {
    const items = output?.[field];
    return Array.isArray(items) ? items.map(matches) : [];
  });
  const matched = outcomes.filter(Boolean).length;
  return { matched, remaining: outcomes.length - matched, total: outcomes.length };
}

function guideRequestLabel(count: number, done: boolean, resolve: M): string {
  if (count === 1) {
    return resolve(
      done ? msg("Started writing review guides") : msg("Tried to start writing review guides"),
    );
  }
  return resolve(
    done
      ? msg`${plural(
          { count },
          {
            one: part`Started writing review guides ${{ count }} time`,
            other: part`Started writing review guides ${{ count }} times`,
          },
        )}`
      : msg`${plural(
          { count },
          {
            one: part`Tried to start writing review guides ${{ count }} time`,
            other: part`Tried to start writing review guides ${{ count }} times`,
          },
        )}`,
  );
}

function ciRerunRequestLabel(count: number, done: boolean, resolve: M): string {
  return resolve(
    done
      ? msg`${plural(
          { count },
          {
            one: part`Re-ran CI ${{ count }} time`,
            other: part`Re-ran CI ${{ count }} times`,
          },
        )}`
      : msg`${plural(
          { count },
          {
            one: part`Tried to re-run CI ${{ count }} time`,
            other: part`Tried to re-run CI ${{ count }} times`,
          },
        )}`,
  );
}

export function guideWriteFailed(guide: unknown): boolean {
  return asRecord(guide)?.outcome === "failed";
}

export function checkWasRerun(check: unknown): boolean {
  return asRecord(check)?.rerun === true;
}

export const checkSummaries = {
  "read-pr-guide": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Read ${{ count }} review guide`,
          other: part`Read ${{ count }} review guides`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to read ${{ count }} review guide`,
          other: part`Tried to read ${{ count }} review guides`,
        },
      )}`,
  }),

  "write-pr-guides"({ selected, done, resolve }) {
    let label: string;
    // One call writes many guides, and reports a refusal per guide rather than failing.
    const {
      matched: failed,
      remaining: started,
      total,
    } = countOutcomes(selected, "guides", guideWriteFailed);
    if (total === 0) {
      label = guideRequestLabel(selected.length, done, resolve);
    } else if (started === 0) {
      label = resolve(
        msg`${plural(
          { failed },
          {
            one: part`Could not start ${{ failed }} review guide`,
            other: part`Could not start ${{ failed }} review guides`,
          },
        )}`,
      );
    } else if (failed > 0) {
      label = done
        ? resolve(
            msg`${plural(
              { started },
              {
                one: part`Started ${{ started }} review guide, ${{ failed }} failed`,
                other: part`Started ${{ started }} review guides, ${{ failed }} failed`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { started },
              {
                one: part`Tried to start ${{ started }} review guide, ${{ failed }} failed`,
                other: part`Tried to start ${{ started }} review guides, ${{ failed }} failed`,
              },
            )}`,
          );
    } else {
      label = done
        ? resolve(
            msg`${plural(
              { started },
              {
                one: part`Started ${{ started }} review guide`,
                other: part`Started ${{ started }} review guides`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { started },
              {
                one: part`Tried to start ${{ started }} review guide`,
                other: part`Tried to start ${{ started }} review guides`,
              },
            )}`,
          );
    }
    return { label, extraFailures: failed };
  },

  "ci-logs": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Read CI logs ${{ count }} time`,
          other: part`Read CI logs ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to read CI logs ${{ count }} time`,
          other: part`Tried to read CI logs ${{ count }} times`,
        },
      )}`,
  }),

  "ci-rerun"({ selected, done, resolve }) {
    let label: string;
    // A host can refuse a check it cannot re-run, such as one outside its CI.
    const {
      matched: rerun,
      remaining: refused,
      total,
    } = countOutcomes(selected, "checks", checkWasRerun);
    if (!done) {
      label = ciRerunRequestLabel(selected.length, false, resolve);
    } else if (total === 0) {
      // An empty list means no check had failed, so nothing was asked of the host.
      label = selected.some((call) => Array.isArray(call.output?.checks))
        ? resolve(msg("Found no failed checks to re-run"))
        : ciRerunRequestLabel(selected.length, true, resolve);
    } else if (rerun === 0) {
      label = resolve(
        msg`${plural(
          { count: refused },
          {
            one: part`Could not re-run ${{ count: refused }} check`,
            other: part`Could not re-run ${{ count: refused }} checks`,
          },
        )}`,
      );
    } else if (refused === 0) {
      label = resolve(
        msg`${plural(
          { count: rerun },
          {
            one: part`Re-ran ${{ count: rerun }} check`,
            other: part`Re-ran ${{ count: rerun }} checks`,
          },
        )}`,
      );
    } else {
      label = resolve(
        msg`${plural(
          { rerun },
          {
            one: part`Re-ran ${{ rerun }} check, ${{ refused }} refused`,
            other: part`Re-ran ${{ rerun }} checks, ${{ refused }} refused`,
          },
        )}`,
      );
    }
    return { label, extraFailures: refused };
  },
} satisfies SummaryHandlers;
