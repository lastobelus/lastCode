import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Image, Link, Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

import { DEFAULT_HOSTED_APP_URL } from "./connectAuth.ts";
import { UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { remarkKeepWindowsPaths } from "./markdownWindowsPaths.ts";
import { parseUrl } from "./url.ts";

export const THREAD_LINK_PROTOCOL = "t3-thread";
const V1_PREFIX = `${THREAD_LINK_PROTOCOL}://v1/`;
const V2_PREFIX = `${THREAD_LINK_PROTOCOL}://v2/`;
const HOSTED_PREFIX = `${DEFAULT_HOSTED_APP_URL}/threads/`;
const HOSTED_SEGMENT = "[A-Za-z0-9_%-]+(?:\\.+[A-Za-z0-9_%-]+)*";
const HOSTED_LINK = `${HOSTED_PREFIX.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}${HOSTED_SEGMENT}/${HOSTED_SEGMENT}`;
const THREAD_HREF = String.raw`t3-thread:\/\/v[12]\/`;
// Unescaped brackets end a label, so consecutive unclosed brackets cannot restart a long scan.
// Code spans and autolinks bind tighter than brackets, so a label holding ` or < is left to the parser.
const LABEL = String.raw`(?:\\[^\n]|[^\\[\]\n<\`])*`;
const FLAT_LABEL = new RegExp(`^${LABEL}$`);
const LIST_MARKERS = String.raw`(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*`;
const QUOTE_PREFIX = new RegExp(String.raw`^([ \t]*${LIST_MARKERS})(>(?:[ \t]*>)+)`, "gm");
// Move inter-marker spacing before the quote so fence depth matches and offsets stay intact. A label
// may span \r or U+2028, which multiline `^` follows, so labels and output are read from the original.
const threadLinkSource = (markdown: string) =>
  markdown.replace(QUOTE_PREFIX, (_source, indent: string, quote: string) => {
    const markers = quote.replace(/[ \t]/g, "");
    return indent + " ".repeat(quote.length - markers.length) + markers;
  });
// CommonMark fences start on their own line (optional blockquotes, indentation, or list markers)
// and close on a line with at least as many of the same marker; backtick info strings hold no `.
// Quote markers are compared from the first `>`, so lines may indent them differently.
// Space after the markers is matched only after a `>`: two adjacent `[ \t]*` backtrack quadratically.
const AFTER_QUOTE = String.raw`(?:(?<=>)[ \t]*)?`;
const OPENER_LIST_MARKERS = String.raw`(?:(?:[-*+]|\d{1,9}[.)])[ \t]{1,4}(?![ \t]))*`;
const fencedCode = (char: "`" | "~", name: string) => {
  const bq = `${name}Bq`;
  const info = char === "`" ? "[^`\\r\\n]*" : "[^\\r\\n]*";
  const closer = String.raw`[ \t]*\k<${bq}>${AFTER_QUOTE}\k<${name}>${char}*(?!${char})[ \t]*\r?$`;
  return String.raw`^[ \t]*${OPENER_LIST_MARKERS}(?<${bq}>(?:>(?:[ \t]*>)*)?)(?:(?<=>)[ \t]{0,4}(?![ \t])${OPENER_LIST_MARKERS})?(?<${name}>${char}{3,}(?!${char}))${info}(?=\r?$)(?:(?:\r\n?|\n)(?!${closer})[ \t]*\k<${bq}>[^\r\n]*)*(?:(?:\r\n?|\n)${closer})?`;
};
// A code span may wrap lines until its paragraph ends: a blank line, heading, list item, fence, rule,
// setext underline, or deeper blockquote.
const SPAN_BREAK_LINE =
  /[ \t>]*(?:\r?$|#{1,6}(?:[ \t]|\r?$)|(?:[-*+]|\d{1,9}[.)])[ \t]|`{3,}[^`\r\n]*\r?$|~{3,})/my;
const LINE_PREFIX = /([ \t]*)(>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+)?/y;
const THEMATIC_BREAK = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
const SETEXT_UNDERLINE = /^(?:-+|=+)[ \t]*\r?$/;
// Earlier alternatives claim text so later ones cannot match inside it: an escaped character opens
// nothing, code is literal, and a link to anywhere else keeps a thread URL in its label or href.
const ESCAPED_CHARACTER = String.raw`\\[!-/:-@[-\`{-~]`;
const LABEL_MARKER = new RegExp(String.raw`${ESCAPED_CHARACTER}|(\[|\]\(?)|[\n<\`]`, "g");
// A labeled link's destination may be angle-bracketed, as CommonMark allows: [label](<href>).
const DESTINATION_PADDING = String.raw`[ \t]*(?:(?:\r\n?|\n)[ \t]*)?`;
const DESTINATION_END = String.raw`${DESTINATION_PADDING}\)`;
const PADDED_DESTINATION_END = new RegExp(`^${DESTINATION_END}`);
const THREAD_DESTINATION = String.raw`(?:(?:<(?<angleHref>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>|(?<href>${HOSTED_LINK}))${DESTINATION_END}|(?<customHref>${THREAD_HREF}))`;
const PARSED_THREAD_DESTINATION = new RegExp(`^${THREAD_DESTINATION}`);
const TITLE_BREAK = String.raw`(?:\r\n?|\n)(?![ \t]*(?:\r|\n))`;
const titleChars = (forbidden: string) =>
  String.raw`(?:\\(?:[^\r\n]|(?=\r|\n))|[^${forbidden}\\\r\n]|${TITLE_BREAK})*`;
const LINK_TITLE = String.raw`(?:"${titleChars('"')}"|'${titleChars("'")}'|\(${titleChars("()")}\))`;
const TITLE_SEPARATOR = String.raw`(?=[ \t\r\n])${DESTINATION_PADDING}`;
const LINK_TITLE_END = new RegExp(`^${TITLE_SEPARATOR}${LINK_TITLE}${DESTINATION_END}`);
// GFM autolinks drop these after a URL, so a `?` followed only by them ends a sentence.
const TRAILING_PUNCTUATION = String.raw`?!.,:;*_~'")`;
const LINK_PATTERNS = [
  String.raw`\[(?<label>${LABEL})\]\(${DESTINATION_PADDING}${THREAD_DESTINATION}`,
  // A bare destination is read by readDestination, which balances nested parentheses and escapes.
  String.raw`\[${LABEL}\]\((?:${DESTINATION_PADDING}(?:<[^<>\r\n]*>(?:${TITLE_SEPARATOR}${LINK_TITLE})?${DESTINATION_END}|${LINK_TITLE}${DESTINATION_END}|(?<siteHref>(?=[^\s)])))|${DESTINATION_END})`,
  String.raw`<(?<autolink>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>`,
  // After a URL character the hosted link is part of a longer URL, such as a redirect target. Before
  // one, even past trailing punctuation or an entity GFM drops, the URL runs on past the thread ID.
  String.raw`(?<![A-Za-z0-9%/?#=&@+-])(?<bare>${HOSTED_LINK})(?!(?:[${TRAILING_PUNCTUATION}]|&[A-Za-z]+;)*(?:[\w%/#+=@$-]|&(?![A-Za-z]+;)))`,
].join("|");
const THREAD_LINK = new RegExp(`${ESCAPED_CHARACTER}|${LINK_PATTERNS}`, "gm");
const THREAD_LINK_OUTSIDE_CODE = new RegExp(
  [
    ESCAPED_CHARACTER,
    fencedCode("`", "bt"),
    fencedCode("~", "tl"),
    String.raw`(?<spanTicks>\`+)`,
    LINK_PATTERNS,
  ].join("|"),
  "gm",
);

function breaksSpanAsRuleOrUnderline(
  content: string,
  containerIndent: number,
  depth: number,
  paragraphDepth: number | undefined,
): boolean {
  const text = content.trimStart();
  const indent = content.slice(0, content.length - text.length).replace(/\t/g, "    ").length;
  const lazy = indent < containerIndent || depth < (paragraphDepth ?? 0);
  const effectiveIndent = lazy ? indent : indent - containerIndent;
  // A lazy continuation cannot start a setext underline.
  const allowsSetext = paragraphDepth !== undefined && !lazy;
  return (
    effectiveIndent <= 3 &&
    (THEMATIC_BREAK.test(text) || (allowsSetext && SETEXT_UNDERLINE.test(text)))
  );
}

type CodeSpanLine = { start: number; depth: number; breaksSpan: boolean };

function isOutdentedListLine(line: string, indent: number, listIndent: number): boolean {
  return indent < listIndent && line.trim().length > 0;
}

function canStartContainerMarker(indent: number, containerIndent: number): boolean {
  const continuedIndent = indent >= containerIndent ? containerIndent : 0;
  return indent - continuedIndent <= 3;
}

function readCodeSpanLinePrefix(line: string, listIndents: number[], paragraphOpen: boolean) {
  let offset = 0;
  let depth = 0;
  let hasList = false;
  let listOffset = 0;
  while (offset < line.length) {
    LINE_PREFIX.lastIndex = offset;
    // The sticky pattern can match an empty prefix at any valid offset.
    const prefix = LINE_PREFIX.exec(line)!;
    const indent = prefix[1]!.replace(/\t/g, "    ").length;
    let containerIndent = listIndents[depth] ?? 0;
    const canEndList = listOffset === 0 && !paragraphOpen;
    if (canEndList && isOutdentedListLine(line, indent, containerIndent)) {
      listIndents.length = depth;
      containerIndent = 0;
    }
    const marker = prefix[2];
    if (marker === undefined || !canStartContainerMarker(indent, containerIndent)) break;
    offset = LINE_PREFIX.lastIndex;
    if (marker[0] !== ">") {
      listOffset += indent + marker.replace(/\t/g, "    ").length;
      listIndents[depth] = listOffset;
      hasList = true;
      continue;
    }
    depth++;
    listOffset = 0;
  }
  return { content: line.slice(offset), depth, hasList };
}

function codeSpanLines(markdown: string) {
  const lines: CodeSpanLine[] = [];
  const listIndents: number[] = [];
  let paragraphDepth: number | undefined;
  let start = 0;
  const endings = /\r\n?|\n/g;
  while (start < markdown.length) {
    const ending = endings.exec(markdown);
    const line = markdown.slice(start, ending?.index);
    const { content, depth, hasList } = readCodeSpanLinePrefix(
      line,
      listIndents,
      paragraphDepth !== undefined,
    );
    const breaksSpan =
      !hasList &&
      breaksSpanAsRuleOrUnderline(content, listIndents[depth] ?? 0, depth, paragraphDepth);
    const endsParagraph =
      breaksSpan ||
      /^(?:[ \t\r]*$|[ \t]*#{1,6}(?:[ \t]|$)|[ \t]*`{3,}[^`]*$|[ \t]*~{3,})/.test(content);
    const effectiveDepth = endsParagraph || hasList ? depth : Math.max(depth, paragraphDepth ?? 0);
    lines.push({ start, depth: effectiveDepth, breaksSpan });
    paragraphDepth = endsParagraph ? undefined : effectiveDepth;
    start = ending ? endings.lastIndex : markdown.length;
  }
  return lines;
}

function breaksCodeSpanAtLine(markdown: string, line: CodeSpanLine, openDepth: number): boolean {
  SPAN_BREAK_LINE.lastIndex = line.start;
  return SPAN_BREAK_LINE.test(markdown) || line.breaksSpan || line.depth > openDepth;
}

function endOfBacktickRun(text: string, start: number): number {
  let end = start + 1;
  while (text[end] === "`") end++;
  return end;
}

function findCodeSpanOpenerLine(
  lines: readonly CodeSpanLine[],
  fromLineIndex: number,
  openIndex: number,
) {
  let index = fromLineIndex;
  let nextLine = lines[index + 1];
  while (nextLine && nextLine.start <= openIndex) {
    index++;
    nextLine = lines[index + 1];
  }
  return index;
}

function createCodeSpanFinder(text: string) {
  let lines: CodeSpanLine[] | undefined;
  let openerLineIndex = 0;
  return (openIndex: number, tickCount: number, scanText = text): number => {
    lines ??= codeSpanLines(text);
    openerLineIndex = findCodeSpanOpenerLine(lines, openerLineIndex, openIndex);
    // An unmatched span can look ahead beyond the next opener.
    let lineIndex = openerLineIndex;
    const openDepth = lines[lineIndex]!.depth;
    let offset = openIndex + tickCount;
    while (offset < scanText.length) {
      if (scanText[offset] === "`") {
        const runEnd = endOfBacktickRun(scanText, offset);
        if (runEnd - offset === tickCount) return runEnd;
        offset = runEnd;
        continue;
      }

      offset++;
      const nextLine = lines[lineIndex + 1];
      if (nextLine?.start !== offset) continue;
      lineIndex++;
      if (breaksCodeSpanAtLine(scanText, nextLine, openDepth)) return -1;
    }
    return -1;
  };
}

function advancePastCodeSpan(
  pattern: RegExp,
  findSpanEnd: ReturnType<typeof createCodeSpanFinder>,
  openIndex: number,
  tickCount: number,
) {
  const spanEnd = findSpanEnd(openIndex, tickCount);
  if (spanEnd !== -1) pattern.lastIndex = spanEnd;
}

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

export interface ThreadLink {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly hosted?: boolean;
  // Scoped V1 paths also name a legacy local ID; keep that ambiguity through client resolution.
  readonly version?: 1 | 2;
  readonly legacyThreadId?: ThreadId | undefined;
}

// Escapes even URL-safe punctuation, so a sentence's closing period never reads as part of an id.
const hostedSegment = (id: string) =>
  encodeURIComponent(id).replace(
    /[.!~*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Opens the thread from anywhere: the hosted app offers the desktop app, the mobile app, or itself. */
export function hostedThreadLink(ref: ScopedThreadRef, origin = DEFAULT_HOSTED_APP_URL): string {
  const path = `/threads/${hostedSegment(ref.environmentId)}/${hostedSegment(ref.threadId)}`;
  return new URL(path, origin).toString();
}

const HOSTED_PATH = new RegExp(`^(${HOSTED_SEGMENT})/(${HOSTED_SEGMENT})$`);

function parseV2ThreadLinkSegments(
  encodedEnvironmentId: string,
  encodedThreadId: string,
): ThreadLinkReference | null {
  try {
    const environmentId = Option.getOrNull(
      decodeEnvironmentId(decodeURIComponent(encodedEnvironmentId)),
    );
    const threadId = Option.getOrNull(decodeThreadId(decodeURIComponent(encodedThreadId)));
    return environmentId === null || threadId === null
      ? null
      : { environmentId, threadId, version: 2 };
  } catch {
    return null;
  }
}

export interface ThreadLinkReference {
  readonly threadId: ThreadId;
  readonly environmentId?: EnvironmentId | undefined;
  readonly version: 1 | 2;
  readonly legacyThreadId?: ThreadId | undefined;
}

function parseV1ThreadLinkPath(path: string): ThreadLinkReference | null {
  const separator = path.indexOf("/");
  const legacyThreadId = Option.getOrNull(decodeThreadId(path));
  if (separator !== -1) {
    const threadId = Option.getOrNull(decodeThreadId(path.slice(separator + 1)));
    if (threadId !== null) {
      const environmentId = Option.getOrNull(decodeEnvironmentId(path.slice(0, separator)));
      if (environmentId !== null) {
        return { environmentId, threadId, version: 1, legacyThreadId: legacyThreadId ?? undefined };
      }
    }
  }
  return legacyThreadId === null ? null : { threadId: legacyThreadId, version: 1 };
}

function parseHostedThreadLinkPath(path: string): ThreadLinkReference | null {
  const match = HOSTED_PATH.exec(path);
  return match ? parseV2ThreadLinkSegments(match[1]!, match[2]!) : null;
}

/** V2 segments decode once. V1 ids preserve their literal percent escapes. */
export function parseThreadLinkReference(href: string): ThreadLinkReference | null {
  if (href.startsWith(HOSTED_PREFIX)) {
    return parseHostedThreadLinkPath(href.slice(HOSTED_PREFIX.length));
  }
  if (href.startsWith(V2_PREFIX)) {
    const segments = href.slice(V2_PREFIX.length).split("/");
    return segments.length === 2 ? parseV2ThreadLinkSegments(segments[0]!, segments[1]!) : null;
  }
  return href.startsWith(V1_PREFIX) ? parseV1ThreadLinkPath(href.slice(V1_PREFIX.length)) : null;
}

function referenceCandidates(reference: ThreadLinkReference) {
  const primary = { threadId: reference.threadId, environmentId: reference.environmentId };
  const candidates = [primary];
  if (reference.version !== 1) return candidates;

  const decoded = percentDecodedThreadLinkId(reference.threadId);
  if (decoded !== null) candidates.push({ ...primary, threadId: decoded });
  if (reference.legacyThreadId === undefined) return candidates;

  candidates.push({ threadId: reference.legacyThreadId, environmentId: undefined });
  const decodedLegacy = percentDecodedThreadLinkId(reference.legacyThreadId);
  if (decodedLegacy !== null)
    candidates.push({ threadId: decodedLegacy, environmentId: undefined });
  return candidates;
}

/** Prefer existing scoped V1 targets; unresolved ambiguous V1 paths retain their legacy local target. */
export function resolveThreadLinkReference<T>(
  reference: ThreadLinkReference,
  lookup: (threadId: ThreadId, environmentId?: EnvironmentId) => T | undefined,
): {
  readonly threadId: ThreadId;
  readonly environmentId?: EnvironmentId | undefined;
  readonly value: T | undefined;
} {
  const primary = { threadId: reference.threadId, environmentId: reference.environmentId };
  const candidates = referenceCandidates(reference);
  for (const candidate of candidates) {
    const value = lookup(candidate.threadId, candidate.environmentId);
    if (value !== undefined) return { ...candidate, value };
  }
  if (reference.version === 1 && reference.legacyThreadId !== undefined) {
    return { threadId: reference.legacyThreadId, environmentId: undefined, value: undefined };
  }
  return { ...primary, value: undefined };
}

// First path segments the web app or its server serve as something other than `/$env/$thread`.
const NON_THREAD_SEGMENTS = new Set([
  "api",
  "assets",
  "attachments",
  "draft",
  "mcp",
  "oauth",
  "projects",
  "settings",
]);

function parseAppThreadLink(
  href: string,
  appOrigins: ReadonlyArray<string>,
): ThreadLinkReference | null {
  const url = parseUrl(href);
  // Opaque origins all serialize as "null", so they never name an app.
  if (!url || url.origin === "null" || url.search || url.hash) return null;
  if (!appOrigins.some((origin) => parseUrl(origin)?.origin === url.origin)) return null;
  if (url.pathname.startsWith("/threads/")) {
    return parseHostedThreadLinkPath(url.pathname.slice("/threads/".length));
  }
  const path = url.pathname.slice(1);
  return NON_THREAD_SEGMENTS.has(path.slice(0, path.indexOf("/")))
    ? null
    : parseHostedThreadLinkPath(path);
}

/** An app origin can also serve hosted thread routes. */
export function parseThreadLinkHref(
  href: string,
  appOrigins: ReadonlyArray<string> = [],
): ThreadLink | null {
  const isHosted = href.startsWith(HOSTED_PREFIX);
  const checkAppOrigin = !isHosted && appOrigins.length > 0 && /^https?:/i.test(href);
  const reference = checkAppOrigin
    ? parseAppThreadLink(href, appOrigins)
    : parseThreadLinkReference(href);
  if (reference === null) return null;
  const link = { environmentId: reference.environmentId ?? null, threadId: reference.threadId };
  if (isHosted || checkAppOrigin) return { ...link, hosted: true };
  return reference.legacyThreadId === undefined
    ? link
    : { ...link, version: reference.version, legacyThreadId: reference.legacyThreadId };
}

export function linkReference(link: ThreadLink): ThreadLinkReference {
  return {
    threadId: link.threadId,
    environmentId: link.environmentId ?? undefined,
    version: link.version ?? (link.environmentId === null ? 1 : 2),
    legacyThreadId: link.legacyThreadId,
  };
}

function percentDecodedThreadLinkId(threadId: ThreadId): ThreadId | null {
  try {
    const decoded = decodeURIComponent(threadId);
    return decoded === threadId ? null : Option.getOrNull(decodeThreadId(decoded));
  } catch {
    return null;
  }
}

/** V2 names one exact target. V1 tries literal, decoded, then legacy local slash IDs. */
export function threadLinkCandidates(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  return referenceCandidates(linkReference(link)).map(({ environmentId, threadId }) => ({
    environmentId: environmentId ?? messageEnvironmentId,
    threadId,
  }));
}

/** A v1 link its message's environment lacks opens a unique match elsewhere; a v2 link never does. */
export function guessThreadLinkRef(
  link: ThreadLink,
  refs: ReadonlyArray<ScopedThreadRef>,
): ScopedThreadRef | null {
  const reference = linkReference(link);
  if (reference.version === 2) return null;
  const legacyId = reference.legacyThreadId ?? reference.threadId;
  const decodedId = percentDecodedThreadLinkId(legacyId);
  for (const threadId of decodedId === null ? [legacyId] : [legacyId, decodedId]) {
    let match: ScopedThreadRef | null = null;
    for (const ref of refs) {
      if (ref.threadId !== threadId) continue;
      if (match !== null) return null;
      match = ref;
    }
    if (match !== null) return match;
  }
  return null;
}

export function resolveThreadLinkRef(
  source: ScopedThreadRef,
  refs: ReadonlyArray<ScopedThreadRef>,
): ScopedThreadRef | null {
  const link = { environmentId: null, threadId: source.threadId };
  for (const candidate of threadLinkCandidates(link, source.environmentId)) {
    const local = refs.find(
      (ref) => ref.environmentId === candidate.environmentId && ref.threadId === candidate.threadId,
    );
    if (local) return local;
  }
  return guessThreadLinkRef(link, refs);
}

// V1 readers try the literal spelling first, then decode IDs escaped for Markdown destinations.
const UNSAFE_HREF = /[\s<>\\\p{Cc}]/u;

function threadLinkHref({ environmentId, threadId }: ThreadLink): string {
  if (environmentId === null) {
    return V1_PREFIX + (UNSAFE_HREF.test(threadId) ? encodeURIComponent(threadId) : threadId);
  }
  return `${V2_PREFIX}${encodeLinkSegment(environmentId)}/${encodeLinkSegment(threadId)}`;
}

function encodeLinkSegment(id: string): string {
  return encodeURIComponent(id).replace(/[()]/g, (character) =>
    character === "(" ? "%28" : "%29",
  );
}

// A label is plain text, such as a thread's title: escaped, its brackets, backslashes and inline
// markup show as written. A label already written as Markdown is read with `threadLinkLabelText`.
// Renderers keep escapes inside a drive path literally (`remarkKeepWindowsPaths`), so there
// characters are written as character references instead.
const linkLabel = (label: string | undefined) =>
  label
    ?.replace(/\s+/g, " ")
    .trim()
    .replace(/[[\]\\*_`~<&|$]/g, (character, index: number, text: string) =>
      UNFINISHED_DRIVE_PATH.test(text.slice(text.lastIndexOf(" ", index) + 1, index))
        ? `&#${character.charCodeAt(0)};`
        : `\\${character}`,
    );

const LABEL_SYNTAX = /[\\&*_`~<[]/;
const plainText = (node: Nodes): string =>
  node.type === "break"
    ? " "
    : "value" in node
      ? node.value
      : "children" in node
        ? node.children.map(plainText).join("")
        : "alt" in node
          ? (node.alt ?? "")
          : "";

function createLabelParser() {
  return unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsPaths);
}
let labelParser: ReturnType<typeof createLabelParser> | undefined;

/** A written label as the text a Markdown renderer shows: escapes, entities and emphasis resolved. */
export function threadLinkLabelText(label: string): string {
  if (!LABEL_SYNTAX.test(label)) return label;
  // Parsed as link text, as the renderer reads it, so a label starting `#` or `-` stays inline.
  const link = (labelParser ??= createLabelParser()).parse(`[${label}](x)`).children[0];
  const text = link?.type === "paragraph" ? link.children[0] : undefined;
  return text?.type === "link" ? plainText(text) : label;
}

/** Without a label, an autolink: clients show the thread's current title. */
export function formatThreadLink(ref: ThreadLink, label?: string): string {
  const cleaned = linkLabel(label);
  const href = threadLinkHref(ref);
  const destination = /[()]/.test(href) ? `<${href}>` : href;
  return cleaned ? `[${cleaned}](${destination})` : `<${href}>`;
}

/** What a person copies out of T3 Code: a Markdown link that opens the thread anywhere. */
export function formatHostedThreadLink(
  ref: ScopedThreadRef,
  label: string,
  origin?: string,
): string {
  const href = hostedThreadLink(ref, origin);
  const cleaned = linkLabel(label);
  return cleaned ? `[${cleaned}](${href})` : href;
}

export function hasThreadLinks(markdown: string): boolean {
  return markdown.includes(`${THREAD_LINK_PROTOCOL}://v`) || markdown.includes(HOSTED_PREFIX);
}

/** Every thread the markdown's links can name, so their titles are keyed reads. */
export function threadLinkRefs(
  markdown: string,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const refs = new Map<string, ScopedThreadRef>();
  replaceThreadLinks(markdown, (link) => {
    for (const ref of threadLinkCandidates(link, messageEnvironmentId)) {
      refs.set(JSON.stringify([ref.environmentId, ref.threadId]), ref);
    }
    return undefined;
  });
  return [...refs.values()];
}

const resourceStarts = new WeakMap<Link | Image, number>();
const destinationRanges = new WeakMap<Link | Image, SourceRange>();

function readSourceRange(position: Nodes["position"]): SourceRange | undefined {
  if (!position) return undefined;
  const start = position.start.offset;
  const end = position.end.offset;
  return start === undefined || end === undefined ? undefined : { start, end };
}

function isLinkOrImage(
  node: Nodes | { readonly type: "fragment" } | undefined,
): node is Link | Image {
  return node?.type === "link" || node?.type === "image";
}

function recordLinkPositions(this: Processor) {
  (this.data().fromMarkdownExtensions ??= []).push({
    enter: {
      resourceDestination(token) {
        const node = this.stack.at(-1);
        if (!isLinkOrImage(node)) return;
        const range = readSourceRange(token);
        if (range) destinationRanges.set(node, range);
      },
      resource(token) {
        const node = this.stack.at(-1);
        if (isLinkOrImage(node) && token.start.offset !== undefined) {
          resourceStarts.set(node, token.start.offset);
        }
      },
    },
  });
}

// GFM like the chat renderer, so footnotes and other GFM containers hold prose, not code.
function createMarkdownParser() {
  return unified().use(remarkParse).use(remarkGfm).use(recordLinkPositions);
}
function createCommonMarkParser() {
  return unified().use(remarkParse).use(recordLinkPositions);
}
let markdownParser: ReturnType<typeof createMarkdownParser> | undefined;
let commonMarkParser: ReturnType<typeof createCommonMarkParser> | undefined;
const INDENTED_CODE_LINE = /^[ \t>*+\-\d.)]*(?: {4}|\t)/m;
const FENCE_LIKE_LINE = /^[ \t>*+\-\d.)]*(?:`{3}|~{3})/m;
const LIST_ITEM_LINE = /^[ \t>]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|\r?$)/m;

function hasComplexLabelMarkers(markdown: string) {
  const markers = new RegExp(LABEL_MARKER);
  let previousBracket: string | undefined;
  let complex = false;
  for (let match = markers.exec(markdown); match !== null; match = markers.exec(markdown)) {
    if (match[0].startsWith("\\")) continue;
    const bracketMarker = match[1];
    if (bracketMarker === undefined) {
      // Line breaks and inline HTML or code can make bracket order alone misleading.
      complex ||= previousBracket !== undefined;
      continue;
    }
    const bracket = bracketMarker[0]!;
    if (bracket === previousBracket) return true;
    if (bracketMarker !== "](") {
      previousBracket = bracket;
      continue;
    }
    if (complex) return true;
    previousBracket = undefined;
  }
  return false;
}

function parseMarkdown(markdown: string) {
  // GFM walks the tree recursively. Plain CommonMark can still parse deeply nested input.
  for (const parser of [
    (markdownParser ??= createMarkdownParser()),
    (commonMarkParser ??= createCommonMarkParser()),
  ]) {
    try {
      return parser.parse(markdown);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return undefined;
}

// An HTML tag's attribute may hold a backtick, which must not open a code span, or a thread URL,
// which must stay literal. As in CommonMark, escapes and code are read left to right first, so
// only real tags are masked.
const HTML_TAG_SCAN = new RegExp(
  String.raw`${ESCAPED_CHARACTER}|${fencedCode("`", "bt")}|${fencedCode("~", "tl")}|(?<ticks>\`+)|<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\`]+|'[^']*'|"[^"]*"))?)*\s*\/?>`,
  "gm",
);

function shouldMaskHtmlTag(token: string): boolean {
  return token.startsWith("<") && (token.includes("`") || hasThreadLinks(token));
}

// Masks whole tags, keeping offsets, line breaks, and the `<` that ends a bare URL touching one.
function maskHtmlTags(markdown: string) {
  if (!/<[A-Za-z][A-Za-z0-9-]*\s/.test(markdown)) return markdown;
  const pattern = new RegExp(HTML_TAG_SCAN);
  let findSpanEnd: ReturnType<typeof createCodeSpanFinder> | undefined;
  let masked = "";
  let cursor = 0;
  for (let match = pattern.exec(markdown); match !== null; match = pattern.exec(markdown)) {
    const ticks = match.groups?.ticks;
    const token = match[0];
    if (ticks !== undefined) {
      findSpanEnd ??= createCodeSpanFinder(markdown);
      advancePastCodeSpan(pattern, findSpanEnd, match.index, ticks.length);
    } else if (shouldMaskHtmlTag(token)) {
      masked += markdown.slice(cursor, match.index) + token.replace(/(?!^)[^\r\n]/g, ";");
      cursor = pattern.lastIndex;
    }
  }
  return masked + markdown.slice(cursor);
}

function listMayAffectCode(markdown: string) {
  // Column-one fences cannot belong to list items. Keep the parser for nested fences,
  // code spans that may cross a list boundary, and HTML blocks that may absorb a fence.
  const rest = markdown.replace(/(^|[\r\n])(?:`{3,}|~{3,})/g, "$1");
  return /`|~~~|<(?!t3-thread:\/\/|https?:\/\/)/.test(rest);
}

type SourceRange = { start: number; end: number };
type ComplexLabelLink = SourceRange & { href: string | undefined; label: string };

function readComplexLabelLink(markdown: string, node: Nodes): ComplexLabelLink | undefined {
  if (!isLinkOrImage(node)) return undefined;
  const position = readSourceRange(node.position);
  const resource = resourceStarts.get(node);
  if (!position || resource === undefined) return undefined;

  // Keep the image's leading !, matching the existing flat-label behavior.
  const opening = node.type === "image" ? position.start + 1 : position.start;
  const label = markdown.slice(opening + 1, resource - 1);
  if (FLAT_LABEL.test(label)) return undefined;

  const range = destinationRanges.get(node);
  const href =
    node.title == null && range
      ? readParsedThreadDestination(markdown.slice(range.start, range.end), node.url)
      : undefined;
  return { start: opening, end: position.end, href, label };
}

function appendHtmlCodeSpanRanges(
  block: string,
  start: number,
  findSpanEnd: ReturnType<typeof createCodeSpanFinder>,
  ranges: SourceRange[],
) {
  const ticks = new RegExp(String.raw`${ESCAPED_CHARACTER}|\`+`, "g");
  ticks.lastIndex = start;
  for (let match = ticks.exec(block); match; match = ticks.exec(block)) {
    if (match[0][0] !== "`") continue;
    const spanEnd = findSpanEnd(match.index, match[0].length, block);
    if (spanEnd === -1) continue;
    ranges.push({ start: match.index, end: spanEnd });
    ticks.lastIndex = spanEnd;
  }
}

const SKIPPED_MARKDOWN_NODE_TYPES = new Set<Nodes["type"]>([
  "code",
  "inlineCode",
  "definition",
  "linkReference",
  "imageReference",
]);

function needsParsedSkipRanges(markdown: string, hasMaskedHtml: boolean): boolean {
  return (
    markdown.includes("]:") ||
    INDENTED_CODE_LINE.test(markdown) ||
    (FENCE_LIKE_LINE.test(markdown) &&
      (hasMaskedHtml || (LIST_ITEM_LINE.test(markdown) && listMayAffectCode(markdown))))
  );
}

function parsedLinkSource(markdown: string) {
  const text = maskHtmlTags(markdown);
  const scanCode = needsParsedSkipRanges(markdown, text !== markdown);
  const scanLabels = markdown.includes("](") && hasComplexLabelMarkers(markdown);
  const source = threadLinkSource(text);
  const root = scanCode || scanLabels ? parseMarkdown(markdown) : undefined;
  if (!root) {
    return { text, source, links: new Map<number, ComplexLabelLink>(), skippedRanges: undefined };
  }

  const { links, skippedRanges } = collectParsedLinkRanges(root, {
    markdown,
    text,
    scanCode,
    scanLabels,
  });
  return { text, source: scanCode ? text : source, links, skippedRanges };
}

function collectParsedLinkRanges(
  root: Nodes,
  {
    markdown,
    text,
    scanCode,
    scanLabels,
  }: {
    markdown: string;
    text: string;
    scanCode: boolean;
    scanLabels: boolean;
  },
) {
  const links = new Map<number, ComplexLabelLink>();
  const skippedRanges = scanCode ? new Array<SourceRange>() : undefined;
  const collectSkippedNode = createParsedSkipRangeCollector(text, skippedRanges);
  const pending: Nodes[] = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (collectSkippedNode(node)) continue;
    const link = scanLabels ? readComplexLabelLink(markdown, node) : undefined;
    if (link) {
      links.set(link.start, link);
      continue;
    }
    if (!("children" in node)) continue;
    for (let index = node.children.length - 1; index >= 0; index--) {
      pending.push(node.children[index]!);
    }
  }
  return { links, skippedRanges };
}

function createParsedSkipRangeCollector(text: string, skippedRanges: SourceRange[] | undefined) {
  let findSpanEnd: ReturnType<typeof createCodeSpanFinder> | undefined;
  return (node: Nodes): boolean => {
    if (SKIPPED_MARKDOWN_NODE_TYPES.has(node.type)) {
      const range = readSourceRange(node.position);
      if (range) skippedRanges?.push(range);
      return true;
    }
    if (node.type !== "html" || !skippedRanges) return false;
    const range = readSourceRange(node.position);
    if (!range) return false;

    // Raw HTML has no inlineCode nodes. Keep document offsets and stop at the end of the block.
    findSpanEnd ??= createCodeSpanFinder(text);
    appendHtmlCodeSpanRanges(text.slice(0, range.end), range.start, findSpanEnd, skippedRanges);
    return true;
  };
}

function readDestination(markdown: string, match: RegExpExecArray) {
  const start = match.index + match[0].length - (match.groups!.customHref?.length ?? 0);
  for (let i = start, depth = 0; i < markdown.length; i++) {
    const ch = markdown[i]!;
    if (ch === "\\" && /[!-/:-@[-`{-~]/.test(markdown[i + 1] ?? "")) i++;
    // micromark rejects deeper nesting; the cap also bounds rescans of repeated `[x](` openers.
    else if (ch === "(" && ++depth > 32) break;
    else if (ch === ")" && depth-- === 0)
      return { href: markdown.slice(start, i).replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: i + 1 };
    else if (/[\s\p{Cc}]/u.test(ch)) {
      const padding = depth === 0 ? PADDED_DESTINATION_END.exec(markdown.slice(i)) : null;
      if (padding)
        return {
          href: markdown.slice(start, i).replace(/\\([!-/:-@[-`{-~])/g, "$1"),
          end: i + padding[0].length,
        };
      const skip = depth === 0 ? LINK_TITLE_END.exec(markdown.slice(i)) : null;
      return { href: undefined, end: skip ? i + skip[0].length : match.index + 1 };
    }
  }
  return { href: undefined, end: match.index + 1 };
}

function readParsedThreadDestination(destination: string, decoded: string) {
  // Hosted URLs allow Markdown escapes. Custom-scheme IDs keep their literal spelling.
  if (decoded.startsWith(HOSTED_PREFIX)) return decoded;
  const source = destination + ")";
  const match = PARSED_THREAD_DESTINATION.exec(source);
  return match?.groups?.customHref ? readDestination(source, match).href : match?.groups?.angleHref;
}

function consumeThreadLinkHref(
  markdown: string,
  pattern: RegExp,
  match: RegExpExecArray,
  parsed: ComplexLabelLink | undefined,
) {
  if (parsed) {
    pattern.lastIndex = parsed.end;
    return parsed.href;
  }
  const groups = match.groups;
  if (!groups) return undefined;
  if (groups.customHref) {
    const destination = readDestination(markdown, match);
    pattern.lastIndex = destination.end;
    return destination.href;
  }
  if (groups.siteHref !== undefined) {
    pattern.lastIndex = readDestination(markdown, match).end;
  }
  return groups.angleHref ?? groups.href ?? groups.autolink ?? groups.bare;
}

function createSkippedRangeCursor(ranges: readonly SourceRange[]) {
  let index = 0;
  let range = ranges[index];
  return (offset: number) => {
    while (range && range.end <= offset) {
      index++;
      range = ranges[index];
    }
    return range && range.start <= offset ? range.end : undefined;
  };
}

function createThreadLinkMatchSkipper(
  pattern: RegExp,
  text: string,
  skippedRanges: readonly SourceRange[] | undefined,
) {
  // With parsed ranges, the match pattern has no inline backtick alternative.
  if (skippedRanges) {
    const findSkippedRangeEnd = createSkippedRangeCursor(skippedRanges);
    return (match: RegExpExecArray) => {
      const end = findSkippedRangeEnd(match.index);
      if (end === undefined) return false;
      pattern.lastIndex = end;
      return true;
    };
  }

  let findSpanEnd: ReturnType<typeof createCodeSpanFinder> | undefined;
  return (match: RegExpExecArray) => {
    const spanTicks = match.groups?.spanTicks;
    if (spanTicks === undefined) return false;
    findSpanEnd ??= createCodeSpanFinder(text);
    advancePastCodeSpan(pattern, findSpanEnd, match.index, spanTicks.length);
    return true;
  };
}

function readThreadLinkLabel(
  markdown: string,
  match: RegExpExecArray,
  parsed: ComplexLabelLink | undefined,
) {
  if (parsed) return parsed.label;
  const label = match.groups?.label;
  return label && markdown.slice(match.index + 1, match.index + 1 + label.length);
}

type ThreadLinkReplacer = (link: ThreadLink, label: string | undefined) => string | undefined;

/** Rewrites each link outside code `replace` answers for. `label` is a Markdown link's own text. */
export function replaceThreadLinks(markdown: string, replace: ThreadLinkReplacer): string {
  if (!hasThreadLinks(markdown)) return markdown;
  // A leading BOM is not content: Markdown blocks such as fences start after it.
  if (markdown.startsWith("\uFEFF"))
    return `\uFEFF${replaceThreadLinks(markdown.slice(1), replace)}`;
  return replaceThreadLinksInMarkdown(markdown, replace);
}

function replaceThreadLinksInMarkdown(markdown: string, replace: ThreadLinkReplacer): string {
  // Hermes' matchAll yields matches without `groups`; exec keeps them.
  const { text, source, links, skippedRanges } = parsedLinkSource(markdown);
  const basePattern = skippedRanges ? THREAD_LINK : THREAD_LINK_OUTSIDE_CODE;
  const pattern = new RegExp(
    links.size ? String.raw`${basePattern.source}|\[` : basePattern.source,
    "gm",
  );
  let result = "";
  let cursor = 0;
  const skipMatch = createThreadLinkMatchSkipper(pattern, text, skippedRanges);
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    if (skipMatch(match)) continue;
    const parsed = links.get(match.index);
    const href = consumeThreadLinkHref(markdown, pattern, match, parsed);
    const link = href === undefined ? null : parseThreadLinkHref(href);
    if (link === null) continue;
    const rewritten = replace(link, readThreadLinkLabel(markdown, match, parsed));
    if (rewritten === undefined) continue;
    result += markdown.slice(cursor, match.index) + rewritten;
    cursor = pattern.lastIndex;
  }
  return result + markdown.slice(cursor);
}

/** Browser links keep explicit destinations so the app can show unavailable or missing threads. */
export function browserThreadLinkTarget(
  href: string,
  sourceEnvironmentId: EnvironmentId,
  refs: ReadonlyArray<ScopedThreadRef>,
): ScopedThreadRef | null {
  const reference = parseThreadLinkReference(href);
  if (reference === null) return null;
  const resolved = resolveThreadLinkReference(reference, (threadId, environmentId) =>
    refs.find(
      (ref) =>
        ref.threadId === threadId && ref.environmentId === (environmentId ?? sourceEnvironmentId),
    ),
  );
  if (resolved.value) return resolved.value;
  const link = {
    environmentId: reference.environmentId ?? null,
    threadId: reference.threadId,
    version: reference.version,
    legacyThreadId: reference.legacyThreadId,
  };
  return (
    guessThreadLinkRef(link, refs) ?? {
      environmentId: resolved.environmentId ?? sourceEnvironmentId,
      threadId: resolved.threadId,
    }
  );
}
