import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  formatThreadLink,
  linkReference,
  replaceThreadLinks,
  resolveThreadLinkReference,
  threadLinkLabelText,
  type ThreadLink,
} from "./threadLinks.ts";

/** @public */
export function unknownThreadLinkLabel(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
  resolve: M = mSource,
): string {
  return link.legacyThreadId !== undefined ||
    link.environmentId === null ||
    link.environmentId === messageEnvironmentId
    ? resolve(msg("Thread no longer available"))
    : resolve(msg("Thread on another machine"));
}

/**
 * Writes each link with its thread's current title, a hosted link as a v2 link. A link `title`
 * cannot resolve becomes plain text, its written label or a neutral one, except a labeled v1
 * link, which may open elsewhere. A fallback title can keep a link usable while its title is
 * unavailable, without treating the fallback as evidence that the destination exists.
 */
export function relabelThreadLinks(
  markdown: string,
  messageEnvironmentId: EnvironmentId,
  title: (ref: ScopedThreadRef, label: string | undefined) => string | undefined,
  resolve: M = mSource,
  fallbackTitle?: (ref: ScopedThreadRef, label: string | undefined) => string | undefined,
): string {
  return replaceThreadLinks(markdown, (written, label) => {
    // A title is plain text; the written label is Markdown, read as text so it is escaped once.
    const text = label === undefined ? undefined : threadLinkLabelText(label);
    const reference = linkReference(written);
    const resolved = resolveThreadLinkReference(reference, (threadId, environmentId) =>
      title({ threadId, environmentId: environmentId ?? messageEnvironmentId }, text),
    );
    let current = resolved.value;
    if (current === undefined) {
      if (label !== undefined && reference.version === 1) return undefined;
      current = fallbackTitle?.(
        { threadId: resolved.threadId, environmentId: resolved.environmentId ?? messageEnvironmentId },
        text,
      );
      if (current === undefined) {
        return label?.trim() || unknownThreadLinkLabel(written, messageEnvironmentId, resolve);
      }
    }
    return formatThreadLink(
      { environmentId: resolved.environmentId ?? null, threadId: resolved.threadId },
      current.trim() || text || resolved.threadId,
    );
  });
}
