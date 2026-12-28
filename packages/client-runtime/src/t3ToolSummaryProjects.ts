import { msg, plural, part } from "gt-i18n";

import {
  countedSummary,
  countEntities,
  countById,
  type SummaryHandlers,
  id,
  type SummaryCall,
} from "./t3ToolSummaryContext.ts";

function countProjects(calls: ReadonlyArray<SummaryCall>): number {
  return countEntities(
    calls.map(
      (call) => id(call.output?.id) ?? id(call.output?.projectId) ?? id(call.input?.projectId),
    ),
  );
}

export const projectSummaries = {
  "project-read": countedSummary({
    count: countProjects,
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Read ${{ count }} project`,
          other: part`Read ${{ count }} projects`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to read ${{ count }} project`,
          other: part`Tried to read ${{ count }} projects`,
        },
      )}`,
  }),

  "project-create": countedSummary({
    count: countProjects,
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Registered ${{ count }} project`,
          other: part`Registered ${{ count }} projects`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to register ${{ count }} project`,
          other: part`Tried to register ${{ count }} projects`,
        },
      )}`,
  }),

  "project-update": countedSummary({
    count: countProjects,
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Updated ${{ count }} project`,
          other: part`Updated ${{ count }} projects`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to update ${{ count }} project`,
          other: part`Tried to update ${{ count }} projects`,
        },
      )}`,
  }),

  "project-delete": countedSummary({
    count: countProjects,
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Deleted ${{ count }} project`,
          other: part`Deleted ${{ count }} projects`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to delete ${{ count }} project`,
          other: part`Tried to delete ${{ count }} projects`,
        },
      )}`,
  }),

  "project-clone": countedSummary({
    count: countById("cwd"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Cloned ${{ count }} repository`,
          other: part`Cloned ${{ count }} repositories`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to clone ${{ count }} repository`,
          other: part`Tried to clone ${{ count }} repositories`,
        },
      )}`,
  }),

  "project-list": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed projects ${{ count }} time`,
          other: part`Listed projects ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list projects ${{ count }} time`,
          other: part`Tried to list projects ${{ count }} times`,
        },
      )}`,
  }),

  "worktree-handoff": countedSummary({
    count: countById("worktreePath"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Handed off to ${{ count }} worktree`,
          other: part`Handed off to ${{ count }} worktrees`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to hand off to ${{ count }} worktree`,
          other: part`Tried to hand off to ${{ count }} worktrees`,
        },
      )}`,
  }),

  "worktree-list": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed workspace branches ${{ count }} time`,
          other: part`Listed workspace branches ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list workspace branches ${{ count }} time`,
          other: part`Tried to list workspace branches ${{ count }} times`,
        },
      )}`,
  }),

  "worktree-status": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Checked worktree status ${{ count }} time`,
          other: part`Checked worktree status ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to check worktree status ${{ count }} time`,
          other: part`Tried to check worktree status ${{ count }} times`,
        },
      )}`,
  }),
} satisfies SummaryHandlers;
