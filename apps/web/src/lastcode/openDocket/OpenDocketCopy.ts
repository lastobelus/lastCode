import { msg } from "gt-react";

export const openDocketCopy = {
  ready: msg("Ready"),
  waiting: msg("Waiting"),
  jumpToResponse: msg("Go to agent’s message"),
  jumpToTrigger: msg("Go to start of turn"),
  reply: msg("Reply"),
  yes: msg("Yes"),
  no: msg("No"),
  handled: msg("I’ve handled this"),
  dismiss: msg("Dismiss ask"),
  replyToAsk: msg("Reply to ask"),
  questionAboutAsk: msg("Question about ask"),
  closed: msg({ context: "state label for an ask that is no longer open" })`Closed`,
  questionServerOutdated: msg(
    "Update the server to send questions about asks, or remove the ask from your message to send without it.",
  ),
  questionDetailUnavailable: msg(
    "Could not load this ask’s details. Remove the ask from your message to send without it.",
  ),
  replyingToAsk: msg("Replying to ask"),
  confirmViewedAskReply: msg(
    "Choose Reply to answer this ask, or close it to go back to your draft. Your draft is kept either way.",
  ),
  replyUnverified: msg("Could not check whether this ask changed"),
  replyChanged: msg("This ask changed or closed while you were replying"),
  replySendAgain: msg("Your reply wasn’t sent. Send again to reply to the version you opened."),
};
