import { msg, plural, part, type M } from "gt-i18n";

import {
  countedSummary,
  countById,
  id,
  countKnownThreads,
  type SummaryHandlers,
  type SummaryCall,
} from "./t3ToolSummaryContext.ts";

function countKnownAttachments(calls: ReadonlyArray<SummaryCall>): number | undefined {
  const messages = new Map<string, SummaryCall>();
  calls.forEach((call, index) => messages.set(id(call.output?.messageId) ?? `call-${index}`, call));
  let count = 0;
  for (const call of messages.values()) {
    const attachments = call.input?.attachments;
    if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
    count += attachments.length;
  }
  return count;
}

function attachmentsToThreads(attachments: number, threads: number, done: boolean, resolve: M) {
  return resolve(
    done
      ? msg`${plural(
          { attachments },
          {
            one: part`Sent ${{ attachments }} attachment to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )}`,
            other: part`Sent ${{ attachments }} attachments to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )}`,
          },
        )}`
      : msg`${plural(
          { attachments },
          {
            one: part`Tried to send ${{ attachments }} attachment to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )}`,
            other: part`Tried to send ${{ attachments }} attachments to ${plural(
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

function sendsToThreads(count: number, threads: number, done: boolean, resolve: M) {
  return resolve(
    done
      ? msg`${plural(
          { count },
          {
            one: part`Sent attachments to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )} ${{ count }} time`,
            other: part`Sent attachments to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )} ${{ count }} times`,
          },
        )}`
      : msg`${plural(
          { count },
          {
            one: part`Tried to send attachments to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )} ${{ count }} time`,
            other: part`Tried to send attachments to ${plural(
              { threads },
              {
                one: part`${{ threads }} thread`,
                other: part`${{ threads }} threads`,
              },
            )} ${{ count }} times`,
          },
        )}`,
  );
}

function attachmentCountLabel(attachments: number, done: boolean, resolve: M) {
  return resolve(
    done
      ? msg`${plural(
          { attachments },
          {
            one: part`Sent ${{ attachments }} attachment`,
            other: part`Sent ${{ attachments }} attachments`,
          },
        )}`
      : msg`${plural(
          { attachments },
          {
            one: part`Tried to send ${{ attachments }} attachment`,
            other: part`Tried to send ${{ attachments }} attachments`,
          },
        )}`,
  );
}

function sendCountLabel(count: number, done: boolean, resolve: M) {
  return resolve(
    done
      ? msg`${plural(
          { count },
          {
            one: part`Sent attachments ${{ count }} time`,
            other: part`Sent attachments ${{ count }} times`,
          },
        )}`
      : msg`${plural(
          { count },
          {
            one: part`Tried to send attachments ${{ count }} time`,
            other: part`Tried to send attachments ${{ count }} times`,
          },
        )}`,
  );
}

export const attachmentSummaries = {
  "attachment-prepare": countedSummary({
    count: countById("attachmentId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Prepared ${{ count }} attachment upload`,
          other: part`Prepared ${{ count }} attachment uploads`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to prepare ${{ count }} attachment upload`,
          other: part`Tried to prepare ${{ count }} attachment uploads`,
        },
      )}`,
  }),

  "attachment-discard": countedSummary({
    count: countById("attachmentId"),
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Discarded ${{ count }} pending attachment`,
          other: part`Discarded ${{ count }} pending attachments`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to discard ${{ count }} pending attachment`,
          other: part`Tried to discard ${{ count }} pending attachments`,
        },
      )}`,
  }),

  "attachment-send"({ selected, done, resolve }) {
    const threads = countKnownThreads(selected);
    const attachments = countKnownAttachments(selected);
    if (threads === undefined) {
      return attachments === undefined
        ? sendCountLabel(selected.length, done, resolve)
        : attachmentCountLabel(attachments, done, resolve);
    }
    return attachments === undefined
      ? sendsToThreads(selected.length, threads, done, resolve)
      : attachmentsToThreads(attachments, threads, done, resolve);
  },
} satisfies SummaryHandlers;
