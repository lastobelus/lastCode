import { msg, plural, part } from "gt-i18n";

import { countedSummary, countById, type SummaryHandlers } from "./t3ToolSummaryContext.ts";

export const requestSummaries = {
  "queue-read": countedSummary({
    count: countById("queuedRunId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Read ${{ count }} queued message`,
          other: part`Read ${{ count }} queued messages`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to read ${{ count }} queued message`,
          other: part`Tried to read ${{ count }} queued messages`,
        },
      )}`,
  }),

  "queue-edit": countedSummary({
    count: countById("queuedRunId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Edited ${{ count }} queued message`,
          other: part`Edited ${{ count }} queued messages`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to edit ${{ count }} queued message`,
          other: part`Tried to edit ${{ count }} queued messages`,
        },
      )}`,
  }),

  "queue-cancel": countedSummary({
    count: countById("queuedRunId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Requested cancellation of ${{ count }} queued run`,
          other: part`Requested cancellation of ${{ count }} queued runs`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to cancel ${{ count }} queued run`,
          other: part`Tried to cancel ${{ count }} queued runs`,
        },
      )}`,
  }),

  "queue-reorder": countedSummary({
    count: countById("queuedRunId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Reordered ${{ count }} queued run`,
          other: part`Reordered ${{ count }} queued runs`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to reorder ${{ count }} queued run`,
          other: part`Tried to reorder ${{ count }} queued runs`,
        },
      )}`,
  }),

  "queue-steer": countedSummary({
    count: countById("queuedRunId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Requested steering with ${{ count }} queued message`,
          other: part`Requested steering with ${{ count }} queued messages`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to steer with ${{ count }} queued message`,
          other: part`Tried to steer with ${{ count }} queued messages`,
        },
      )}`,
  }),

  "queue-list": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed queued messages ${{ count }} time`,
          other: part`Listed queued messages ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list queued messages ${{ count }} time`,
          other: part`Tried to list queued messages ${{ count }} times`,
        },
      )}`,
  }),

  "question-read": countedSummary({
    count: countById("requestId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Read ${{ count }} pending question request`,
          other: part`Read ${{ count }} pending question requests`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to read ${{ count }} pending question request`,
          other: part`Tried to read ${{ count }} pending question requests`,
        },
      )}`,
  }),

  "question-respond": countedSummary({
    count: countById("requestId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Answered ${{ count }} pending question request`,
          other: part`Answered ${{ count }} pending question requests`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to answer ${{ count }} pending question request`,
          other: part`Tried to answer ${{ count }} pending question requests`,
        },
      )}`,
  }),

  "question-list": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed pending questions ${{ count }} time`,
          other: part`Listed pending questions ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list pending questions ${{ count }} time`,
          other: part`Tried to list pending questions ${{ count }} times`,
        },
      )}`,
  }),

  "secret-request": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Asked for ${{ count }} secret`,
          other: part`Asked for ${{ count }} secrets`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to ask for ${{ count }} secret`,
          other: part`Tried to ask for ${{ count }} secrets`,
        },
      )}`,
  }),
} satisfies SummaryHandlers;
