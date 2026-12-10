import { msg } from "gt-react";

export const openDocketCopy = {
  ready: msg("Ready"),
  waiting: msg("Waiting"),
  jumpToResponse: msg("Go to agent’s message"),
  jumpToTrigger: msg("Go to start of turn"),
  reply: msg("Reply"),
  handled: msg("I’ve handled this"),
  dismiss: msg("Dismiss ask"),
  replyToAsk: msg("Reply to ask"),
  replyingToAsk: msg("Replying to ask"),
  replyUnverified: msg("Could not check whether this ask changed"),
  replyChanged: msg("This ask changed or closed while you were replying"),
  replySendAgain: msg("Your reply wasn’t sent. Send again to reply to the version you opened."),
  stashWrongThread: msg("Open this ask’s thread to restore the reply."),
  stashWrongThreadDetail: msg("It stays in the stash until then."),
  stashOtherReply: msg("Send or cancel the reply you’re writing, then restore this one."),
  stashOtherReplyDetail: msg("It stays in the stash."),
};
