import { msg, plural, part } from "gt-i18n";

import { countedSummary, type SummaryHandlers } from "./t3ToolSummaryContext.ts";

export const issueSummaries = {
  "list-issues": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed issues ${{ count }} time`,
          other: part`Listed issues ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list issues ${{ count }} time`,
          other: part`Tried to list issues ${{ count }} times`,
        },
      )}`,
  }),

  "read-issue": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Read ${{ count }} issue`,
          other: part`Read ${{ count }} issues`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to read ${{ count }} issue`,
          other: part`Tried to read ${{ count }} issues`,
        },
      )}`,
  }),

  "create-issue": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Filed ${{ count }} issue`,
          other: part`Filed ${{ count }} issues`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to file ${{ count }} issue`,
          other: part`Tried to file ${{ count }} issues`,
        },
      )}`,
  }),

  "comment-issue": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Commented on ${{ count }} issue`,
          other: part`Commented on ${{ count }} issues`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to comment on ${{ count }} issue`,
          other: part`Tried to comment on ${{ count }} issues`,
        },
      )}`,
  }),

  "set-issue-state": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Changed the state of ${{ count }} issue`,
          other: part`Changed the state of ${{ count }} issues`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to change the state of ${{ count }} issue`,
          other: part`Tried to change the state of ${{ count }} issues`,
        },
      )}`,
  }),

  "link-issue": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Linked ${{ count }} issue`,
          other: part`Linked ${{ count }} issues`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to link ${{ count }} issue`,
          other: part`Tried to link ${{ count }} issues`,
        },
      )}`,
  }),

  "unlink-issue": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Unlinked ${{ count }} issue`,
          other: part`Unlinked ${{ count }} issues`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to unlink ${{ count }} issue`,
          other: part`Tried to unlink ${{ count }} issues`,
        },
      )}`,
  }),

  "list-thread-issues"({ selected, done, resolve }) {
    const count = selected.length;
    if (count === 1) {
      return done
        ? resolve(msg("Checked linked issues"))
        : resolve(msg("Tried to check linked issues"));
    } else {
      return done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Checked linked issues ${{ count }} time`,
                other: part`Checked linked issues ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to check linked issues ${{ count }} time`,
                other: part`Tried to check linked issues ${{ count }} times`,
              },
            )}`,
          );
    }
  },
} satisfies SummaryHandlers;
