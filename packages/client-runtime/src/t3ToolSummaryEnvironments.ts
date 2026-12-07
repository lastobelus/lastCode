import { msg, plural, part } from "gt-i18n";

import { countedSummary, countById, type SummaryHandlers } from "./t3ToolSummaryContext.ts";

export const environmentSummaries = {
  "environment-link": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Asked to link ${{ count }} environment`,
          other: part`Asked to link ${{ count }} environments`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to ask to link ${{ count }} environment`,
          other: part`Tried to ask to link ${{ count }} environments`,
        },
      )}`,
  }),

  "environment-unlink": countedSummary({
    count: countById("environmentId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Forgot ${{ count }} linked environment`,
          other: part`Forgot ${{ count }} linked environments`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to forget ${{ count }} linked environment`,
          other: part`Tried to forget ${{ count }} linked environments`,
        },
      )}`,
  }),

  "environment-read": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Checked environment preferences ${{ count }} time`,
          other: part`Checked environment preferences ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to check environment preferences ${{ count }} time`,
          other: part`Tried to check environment preferences ${{ count }} times`,
        },
      )}`,
  }),

  "environment-update": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Updated environment preferences ${{ count }} time`,
          other: part`Updated environment preferences ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to update environment preferences ${{ count }} time`,
          other: part`Tried to update environment preferences ${{ count }} times`,
        },
      )}`,
  }),

  "environment-links": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed linked environments ${{ count }} time`,
          other: part`Listed linked environments ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list linked environments ${{ count }} time`,
          other: part`Tried to list linked environments ${{ count }} times`,
        },
      )}`,
  }),

  "environment-pause-status": countedSummary({
    completed: (count) =>
      msg`${plural({ count }, { one: part`Checked environment pause status ${{ count }} time`, other: part`Checked environment pause status ${{ count }} times` })}`,
    attempted: (count) =>
      msg`${plural({ count }, { one: part`Tried to check environment pause status ${{ count }} time`, other: part`Tried to check environment pause status ${{ count }} times` })}`,
  }),

  "environment-pause-start": countedSummary({
    completed: (count) =>
      msg`${plural({ count }, { one: part`Requested environment pause ${{ count }} time`, other: part`Requested environment pause ${{ count }} times` })}`,
    attempted: (count) =>
      msg`${plural({ count }, { one: part`Tried to request environment pause ${{ count }} time`, other: part`Tried to request environment pause ${{ count }} times` })}`,
  }),

  "environment-pause-retry": countedSummary({
    completed: (count) =>
      msg`${plural({ count }, { one: part`Retried environment pause deliveries ${{ count }} time`, other: part`Retried environment pause deliveries ${{ count }} times` })}`,
    attempted: (count) =>
      msg`${plural({ count }, { one: part`Tried to retry environment pause deliveries ${{ count }} time`, other: part`Tried to retry environment pause deliveries ${{ count }} times` })}`,
  }),

  "environment-pause-resume": countedSummary({
    completed: (count) =>
      msg`${plural({ count }, { one: part`Requested environment resume ${{ count }} time`, other: part`Requested environment resume ${{ count }} times` })}`,
    attempted: (count) =>
      msg`${plural({ count }, { one: part`Tried to request environment resume ${{ count }} time`, other: part`Tried to request environment resume ${{ count }} times` })}`,
  }),

  "theme-read": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Checked themes ${{ count }} time`,
          other: part`Checked themes ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to check themes ${{ count }} time`,
          other: part`Tried to check themes ${{ count }} times`,
        },
      )}`,
  }),

  "theme-set": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Set the theme ${{ count }} time`,
          other: part`Set the theme ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to set the theme ${{ count }} time`,
          other: part`Tried to set the theme ${{ count }} times`,
        },
      )}`,
  }),
} satisfies SummaryHandlers;
