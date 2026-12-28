import { msg, plural, part, type M } from "gt-i18n";

import {
  countedSummary,
  asRecord,
  countEntities,
  countKnownThreads,
  type SummaryCall,
  id,
  countThreads,
  type SummaryHandlers,
} from "./t3ToolSummaryContext.ts";

function messagesToThreads(messages: number, threads: number, done: boolean, resolve: M) {
  return done
    ? resolve(
        msg`${plural(
          { messages },
          {
            one: part`Sent ${{ messages }} message to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )}`,
            other: part`Sent ${{ messages }} messages to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )}`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { messages },
          {
            one: part`Tried to send ${{ messages }} message to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )}`,
            other: part`Tried to send ${{ messages }} messages to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )}`,
          },
        )}`,
      );
}

function countCreatedThreads(calls: ReadonlyArray<SummaryCall>): number | undefined {
  const createdIds = new Set<string>();
  const resultsKnown = calls.every(({ output }) => {
    const threads = Array.isArray(output?.threads) ? output.threads : [output];
    return threads.every((thread) => {
      const record = asRecord(thread);
      if (record?.status === "rolled_back") return true;
      const threadId = id(record?.threadId);
      if (!threadId) return false;
      createdIds.add(threadId);
      return true;
    });
  });
  return resultsKnown ? createdIds.size : undefined;
}

export const threadSummaries = {
  "thread-interrupt": countedSummary({
    count: countThreads,
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Requested interrupts for ${{ count }} thread`,
          other: part`Requested interrupts for ${{ count }} threads`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to interrupt ${{ count }} thread`,
          other: part`Tried to interrupt ${{ count }} threads`,
        },
      )}`,
  }),

  "thread-fork": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Requested ${{ count }} thread fork`,
          other: part`Requested ${{ count }} thread forks`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to request ${{ count }} thread fork`,
          other: part`Tried to request ${{ count }} thread forks`,
        },
      )}`,
  }),

  "thread-merge": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Requested ${{ count }} context merge`,
          other: part`Requested ${{ count }} context merges`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to request ${{ count }} context merge`,
          other: part`Tried to request ${{ count }} context merges`,
        },
      )}`,
  }),

  "thread-update": countedSummary({
    count: countThreads,
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Updated ${{ count }} thread`,
          other: part`Updated ${{ count }} threads`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to update ${{ count }} thread`,
          other: part`Tried to update ${{ count }} threads`,
        },
      )}`,
  }),

  "thread-list": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Listed threads ${{ count }} time`,
          other: part`Listed threads ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to list threads ${{ count }} time`,
          other: part`Tried to list threads ${{ count }} times`,
        },
      )}`,
  }),

  "thread-configuration": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Checked thread configuration ${{ count }} time`,
          other: part`Checked thread configuration ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to check thread configuration ${{ count }} time`,
          other: part`Tried to check thread configuration ${{ count }} times`,
        },
      )}`,
  }),

  "thread-configure": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Set thread model ${{ count }} time`,
          other: part`Set thread model ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to set thread model ${{ count }} time`,
          other: part`Tried to set thread model ${{ count }} times`,
        },
      )}`,
  }),

  "thread-search": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Searched threads ${{ count }} time`,
          other: part`Searched threads ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to search threads ${{ count }} time`,
          other: part`Tried to search threads ${{ count }} times`,
        },
      )}`,
  }),

  "thread-transfers": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Checked thread transfers ${{ count }} time`,
          other: part`Checked thread transfers ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to check thread transfers ${{ count }} time`,
          other: part`Tried to check thread transfers ${{ count }} times`,
        },
      )}`,
  }),

  "thread-organize": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Organized threads ${{ count }} time`,
          other: part`Organized threads ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to organize threads ${{ count }} time`,
          other: part`Tried to organize threads ${{ count }} times`,
        },
      )}`,
  }),

  "thread-read"({ selected, done, resolve }) {
    const count = countKnownThreads(selected);
    if (count !== undefined) {
      return done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Read ${{ count }} thread`,
                other: part`Read ${{ count }} threads`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to read ${{ count }} thread`,
                other: part`Tried to read ${{ count }} threads`,
              },
            )}`,
          );
    } else {
      const count = selected.length;
      return done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Read threads ${{ count }} time`,
                other: part`Read threads ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to read threads ${{ count }} time`,
                other: part`Tried to read threads ${{ count }} times`,
              },
            )}`,
          );
    }
  },

  "thread-wait"({ selected, done, resolve }) {
    const count = countKnownThreads(selected);
    if (count !== undefined) {
      return done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Waited on ${{ count }} thread`,
                other: part`Waited on ${{ count }} threads`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to wait on ${{ count }} thread`,
                other: part`Tried to wait on ${{ count }} threads`,
              },
            )}`,
          );
    } else {
      const count = selected.length;
      return done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Waited on threads ${{ count }} time`,
                other: part`Waited on threads ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to wait on threads ${{ count }} time`,
                other: part`Tried to wait on threads ${{ count }} times`,
              },
            )}`,
          );
    }
  },

  "thread-send"({ selected, done, resolve }) {
    const messages = countEntities(selected.map((call) => id(call.output?.messageId)));
    const threads = countKnownThreads(selected);
    if (threads === undefined) {
      const count = messages;
      return done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Sent ${{ count }} message`,
                other: part`Sent ${{ count }} messages`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to send ${{ count }} message`,
                other: part`Tried to send ${{ count }} messages`,
              },
            )}`,
          );
    }
    if (messages === threads && messages > 1) {
      return done
        ? resolve(
            msg`${plural(
              { threads },
              {
                one: part`Sent messages to ${{ threads }} thread`,
                other: part`Sent messages to ${{ threads }} threads`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { threads },
              {
                one: part`Tried to send messages to ${{ threads }} thread`,
                other: part`Tried to send messages to ${{ threads }} threads`,
              },
            )}`,
          );
    }
    return messagesToThreads(messages, threads, done, resolve);
  },

  "thread-create"({ selected, done, resolve }) {
    const created = done ? countCreatedThreads(selected) : undefined;
    if (created !== undefined) {
      const count = created;
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Created ${{ count }} thread`,
            other: part`Created ${{ count }} threads`,
          },
        )}`,
      );
    }
    const count = selected.length;
    return resolve(
      msg`${plural(
        { count },
        {
          one: part`Requested thread creation ${{ count }} time`,
          other: part`Requested thread creation ${{ count }} times`,
        },
      )}`,
    );
  },

  "thread-archive-family": countedSummary({
    completed: (count) =>
      msg`${plural({ count }, { one: part`Inspected thread archive choices ${{ count }} time`, other: part`Inspected thread archive choices ${{ count }} times` })}`,
    attempted: (count) =>
      msg`${plural({ count }, { one: part`Tried to inspect thread archive choices ${{ count }} time`, other: part`Tried to inspect thread archive choices ${{ count }} times` })}`,
  }),

  "thread-repair": countedSummary({
    completed: (count) =>
      msg`${plural({ count }, { one: part`Opened repair conversations ${{ count }} time`, other: part`Opened repair conversations ${{ count }} times` })}`,
    attempted: (count) =>
      msg`${plural({ count }, { one: part`Tried to open repair conversations ${{ count }} time`, other: part`Tried to open repair conversations ${{ count }} times` })}`,
  }),

  "thread-recover": countedSummary({
    count: countThreads,
    completed: (count) =>
      msg`${plural({ count }, { one: part`Requested recovery of ${{ count }} thread`, other: part`Requested recovery of ${{ count }} threads` })}`,
    attempted: (count) =>
      msg`${plural({ count }, { one: part`Tried to request recovery of ${{ count }} thread`, other: part`Tried to request recovery of ${{ count }} threads` })}`,
  }),
} satisfies SummaryHandlers;
