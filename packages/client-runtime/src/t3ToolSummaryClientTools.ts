import { msg, plural, part } from "gt-i18n";

import { countedSummary, type SummaryHandlers } from "./t3ToolSummaryContext.ts";

export const clientToolsSummaries = {
  feedback: countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Wrote ${{ count }} T3 feedback report`,
          other: part`Wrote ${{ count }} T3 feedback reports`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to write ${{ count }} T3 feedback report`,
          other: part`Tried to write ${{ count }} T3 feedback reports`,
        },
      )}`,
  }),

  "tool-search": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Searched T3 tools ${{ count }} time`,
          other: part`Searched T3 tools ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to search T3 tools ${{ count }} time`,
          other: part`Tried to search T3 tools ${{ count }} times`,
        },
      )}`,
  }),

  "widget-set": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Set a Home Screen widget ${{ count }} time`,
          other: part`Set Home Screen widgets ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to set a Home Screen widget ${{ count }} time`,
          other: part`Tried to set Home Screen widgets ${{ count }} times`,
        },
      )}`,
  }),

  "widget-list": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed Home Screen widgets ${{ count }} time`,
          other: part`Listed Home Screen widgets ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list Home Screen widgets ${{ count }} time`,
          other: part`Tried to list Home Screen widgets ${{ count }} times`,
        },
      )}`,
  }),

  "widget-delete": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Deleted a Home Screen widget ${{ count }} time`,
          other: part`Deleted Home Screen widgets ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to delete a Home Screen widget ${{ count }} time`,
          other: part`Tried to delete Home Screen widgets ${{ count }} times`,
        },
      )}`,
  }),
  "html-preview": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Previewed ${{ count }} HTML page`,
          other: part`Previewed ${{ count }} HTML pages`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to preview ${{ count }} HTML page`,
          other: part`Tried to preview ${{ count }} HTML pages`,
        },
      )}`,
  }),

  "html-render": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Rendered ${{ count }} HTML page`,
          other: part`Rendered ${{ count }} HTML pages`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to render ${{ count }} HTML page`,
          other: part`Tried to render ${{ count }} HTML pages`,
        },
      )}`,
  }),

  "send-to-user": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Sent ${{ count }} message`,
          other: part`Sent ${{ count }} messages`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to send ${{ count }} message`,
          other: part`Tried to send ${{ count }} messages`,
        },
      )}`,
  }),

  browser: countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Used browser ${{ count }} time`,
          other: part`Used browser ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to use browser ${{ count }} time`,
          other: part`Tried to use browser ${{ count }} times`,
        },
      )}`,
  }),

  device: countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Used device controls ${{ count }} time`,
          other: part`Used device controls ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to use device controls ${{ count }} time`,
          other: part`Tried to use device controls ${{ count }} times`,
        },
      )}`,
  }),
} satisfies SummaryHandlers;
