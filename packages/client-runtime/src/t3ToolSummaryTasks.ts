import { msg, plural, part } from "gt-i18n";

import { countedSummary, countById, type SummaryHandlers } from "./t3ToolSummaryContext.ts";

export const taskSummaries = {
  delegate: countedSummary({
    count: countById("taskId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Delegated ${{ count }} task`,
          other: part`Delegated ${{ count }} tasks`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to delegate ${{ count }} task`,
          other: part`Tried to delegate ${{ count }} tasks`,
        },
      )}`,
  }),

  "task-status": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Checked task status ${{ count }} time`,
          other: part`Checked task status ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to check task status ${{ count }} time`,
          other: part`Tried to check task status ${{ count }} times`,
        },
      )}`,
  }),

  "task-cancel": countedSummary({
    count: countById("taskId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Requested cancellation of ${{ count }} task`,
          other: part`Requested cancellation of ${{ count }} tasks`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to cancel ${{ count }} task`,
          other: part`Tried to cancel ${{ count }} tasks`,
        },
      )}`,
  }),

  "workflow-stop": countedSummary({
    count: countById("subagentId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Requested stops for ${{ count }} workflow`,
          other: part`Requested stops for ${{ count }} workflows`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to stop ${{ count }} workflow`,
          other: part`Tried to stop ${{ count }} workflows`,
        },
      )}`,
  }),

  "background-wait": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Updated background waits ${{ count }} time`,
          other: part`Updated background waits ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to update background waits ${{ count }} time`,
          other: part`Tried to update background waits ${{ count }} times`,
        },
      )}`,
  }),

  capabilities: countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Checked orchestration capabilities ${{ count }} time`,
          other: part`Checked orchestration capabilities ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to check orchestration capabilities ${{ count }} time`,
          other: part`Tried to check orchestration capabilities ${{ count }} times`,
        },
      )}`,
  }),

  "schedule-create": countedSummary({
    count: countById("scheduledTaskId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Scheduled ${{ count }} task`,
          other: part`Scheduled ${{ count }} tasks`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to schedule ${{ count }} task`,
          other: part`Tried to schedule ${{ count }} tasks`,
        },
      )}`,
  }),

  "schedule-update": countedSummary({
    count: countById("scheduledTaskId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Updated ${{ count }} scheduled task`,
          other: part`Updated ${{ count }} scheduled tasks`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to update ${{ count }} scheduled task`,
          other: part`Tried to update ${{ count }} scheduled tasks`,
        },
      )}`,
  }),

  "schedule-delete": countedSummary({
    count: countById("scheduledTaskId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Requested deletion of ${{ count }} scheduled task`,
          other: part`Requested deletion of ${{ count }} scheduled tasks`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to delete ${{ count }} scheduled task`,
          other: part`Tried to delete ${{ count }} scheduled tasks`,
        },
      )}`,
  }),

  "schedule-run": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Requested ${{ count }} scheduled task run`,
          other: part`Requested ${{ count }} scheduled task runs`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to request ${{ count }} scheduled task run`,
          other: part`Tried to request ${{ count }} scheduled task runs`,
        },
      )}`,
  }),

  "schedule-list": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed scheduled tasks ${{ count }} time`,
          other: part`Listed scheduled tasks ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list scheduled tasks ${{ count }} time`,
          other: part`Tried to list scheduled tasks ${{ count }} times`,
        },
      )}`,
  }),
} satisfies SummaryHandlers;
