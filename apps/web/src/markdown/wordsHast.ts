import type { Element, ElementContent, Root, Text } from "hast";
import {
  init as initWords,
  renderToHtml as wordsRenderToHtml,
  type RenderOptions as WordsRenderOptions,
} from "@pierre/words/core";
import wordsWasm from "@pierre/words/wasm";
import { decodeHTML, decodeHTMLAttribute } from "entities";
import { find, html as htmlSchema, svg as svgSchema } from "property-information";
import { resolveCodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { resolveCodexFileCitationLink } from "@t3tools/shared/codexFileCitations";
import { blankCodexQuestionFences } from "@t3tools/shared/codexQuestionBlocks";
import type { ReferenceAutolink } from "@t3tools/client-runtime/source-control-clients";
import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import { resolveChangeRequestMediaUrl } from "@t3tools/client-runtime/pull-request-references";
import { markdownWithWholeDisplayMath, mayContainMath } from "@t3tools/shared/markdownDisplayMath";
import { expandIndentedCodeTabs } from "@t3tools/shared/markdownListIndentation";
import { ascendingRangeLookup } from "@t3tools/shared/markdownRanges";
import { taskListMarkerOffset } from "@t3tools/shared/markdownTaskEdits";
import {
  GITHUB_ALERT_MARKER,
  GITHUB_ALERT_MARKER_PREFIX,
} from "@t3tools/shared/markdownGithubAlerts";
import { parseUrl } from "@t3tools/shared/url";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import {
  absoluteFilePathMatches,
  literalFileLinkLabel,
  escapeFileLinkDollars,
} from "@t3tools/shared/markdownLinks";
import {
  rehypeNormalizeLocalFileLinks,
  rehypePreserveImageSourceMeta,
  sanitizeChatHast,
} from "@t3tools/shared/markdownHast";
import { rehypeChipPunctuation } from "../components/chat/markdownChipPunctuation";
import { createHeadingIds, rehypeHeadingIds } from "../components/chat/markdownFragments";
import { rehypeTextDirection } from "../components/chat/markdownTextDirection";
import { setBareLinkMeasure } from "@t3tools/shared/markdownClipboard";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import { CLOSES_PARAGRAPH, hastSize, type HtmlBlock, htmlBlocks, TAG, VOID } from "./htmlBlocks";

/** What a kind of message adds to chat Markdown. Pass a stable object: renderers cache by it. */
export interface MarkdownExtensions {
  /**
   * A sent user message: a single `~` stays text, and a written list number that breaks the
   * sequence stays, so the bubble shows what the composer showed.
   */
  readonly userMessage?: boolean;
  /** Spaces typed at the start of a line show, as the composer showed them (keepLeadingWhitespace). */
  readonly leadingWhitespace?: boolean;
  /**
   * A saved file's Markdown, which must not load URLs or act: links, images and HTML are text.
   * Pictures saved in the file (`attachment:name`) load no URL and stay images.
   */
  readonly inert?: boolean;
  /**
   * The whole message flattened to one line of text and math, or `fallback` when empty.
   * `html: "text"` shows raw HTML as its source instead of dropping it.
   */
  readonly preview?: {
    readonly fallback: string;
    readonly maxLength: number;
    readonly html?: "text";
  };
  /** A change request's body: root-relative media resolve on its host, and references link. */
  readonly changeRequest?: {
    readonly provider: string;
    readonly url: string;
    readonly autolinks: ((text: string) => ReadonlyArray<ReferenceAutolink>) | null;
  };
  /** An issue's body: root-relative media resolve on its host, with no other forge formatting. */
  readonly mediaPage?: { readonly provider: string; readonly url: string };
  /** Expand GitHub `:alias:` emoji shortcodes in prose outside code. */
  readonly githubEmoji?: boolean;
  /**
   * Chunked Markdown footnote rendering mode:
   * - `"omit"` hides the per-chunk `<section data-footnotes>`.
   * - `"omit-seeded"` also strips the synthetic leading `<p>` used to seed prior footnote numbers.
   * - `"only"` keeps only the `<section data-footnotes>` element.
   */
  readonly footnotes?: "omit" | "omit-seeded" | "only";
}

export interface WordsHastOptions {
  /** `$…$`, `$$…$$` and `math` code blocks render as SVG. */
  readonly math: boolean;
  /** Soft line breaks render as `<br>`, as remark-breaks does. */
  readonly breaks: boolean;
  /** Raw HTML shows as the text it was written as. */
  readonly escapeHtml: boolean;
  /** `★ Insight ───` blocks render as insight callouts. */
  readonly insights: boolean;
  /** An agent's reply: a Codex question block that ends it renders without its `:::` lines. */
  readonly questions?: boolean;
  readonly localFileLinks?: boolean;
  /** Find is open: formulas carry the text the server searches, which costs a second parse. */
  readonly mathSearch?: boolean;
  readonly extensions: MarkdownExtensions;
}

const CODEX_DIRECTIVES = ["codex-file-citation", "codex-followup", "artifact-template"];

const RAW_HEADING = /<h[12][\s/>]/i;
const HEADING = /^h[1-6]$/;
const ATTRIBUTE =
  /([^\t\n\f\r "'>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'<>`]+)))?/g;

// The elements that scope the search for an open `<p>`.
const PARAGRAPH_SCOPE = new Set([
  "applet",
  "caption",
  "table",
  "td",
  "th",
  "marquee",
  "object",
  "template",
  "button",
]);
// HTML special elements stop implicit list item closing, except address, div, and p.
const LIST_ITEM_SCOPE = new Set(
  "applet area article aside base basefont bgsound blockquote body br button caption center col colgroup dd details dir dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe img input li link listing main marquee menu meta nav noembed noframes noscript object ol param plaintext pre script search section select source style summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp".split(
    " ",
  ),
);

// What a new ruby base or annotation container, or else a new reading or bracket, closes.
const RUBY_PARTS = new Set(["rb", "rp", "rt", "rtc"]);
const RUBY_READINGS = new Set(["rb", "rp", "rt"]);
const isRuby = (node: Root | Element) => node.type === "element" && node.tagName === "ruby";

// Where implicit cell and row closing stops, so a table inside a cell keeps its own.
const TABLE_SCOPE = new Set(["table", "tbody", "thead", "tfoot", "tr"]);
const TABLE_SECTIONS = new Set(["thead", "tbody", "tfoot"]);
// A caption or column group left open closes at the next row, cell or table part, as in HTML.
const CAPTION_AND_COLGROUP = new Set(["caption", "colgroup"]);
const TABLE_PARTS = new Set("caption col colgroup tbody td tfoot th thead tr".split(" "));

type RenderOptions = Omit<WordsRenderOptions, "frontmatter">;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

let wordsInitAttempted = false;

function renderToHtml(markdown: string, options: RenderOptions, fallback = markdown): Uint8Array {
  // Compiled on the first render, not at startup. Browsers can disable WebAssembly (JIT off by
  // policy, CSP); the render below then throws and falls back.
  if (!wordsInitAttempted) {
    wordsInitAttempted = true;
    try {
      initWords(new WebAssembly.Module(wordsWasm));
    } catch {}
  }
  try {
    return wordsRenderToHtml(markdown, options);
  } catch {
    return encoder.encode(
      `<p>${fallback.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("\n", "<br>")}</p>`,
    );
  }
}

const decode = (value: string) => (value.includes("&") ? decodeHTML(value) : value);

function properties(source: string | undefined, inSvg: boolean): Element["properties"] {
  const result: Element["properties"] = {};
  if (!source) return result;
  for (const match of source.matchAll(ATTRIBUTE)) {
    const name = match[1]!;
    const info = find(inSvg ? svgSchema : htmlSchema, inSvg ? name : name.toLowerCase());
    if (Object.hasOwn(result, info.property)) continue;
    const raw = match[2] ?? match[3] ?? match[4];
    if (raw === undefined) {
      result[info.property] = info.boolean || info.overloadedBoolean ? true : "";
      continue;
    }
    // Attribute values decode as attributes: `&copy=` in a query stays as written.
    const value = raw.includes("&") ? decodeHTMLAttribute(raw) : raw;
    result[info.property] =
      info.spaceSeparated || info.commaSeparated
        ? value.split(info.commaSeparated ? "," : /\s+/).filter(Boolean)
        : info.boolean
          ? true
          : value;
  }
  return result;
}

interface Tokenized {
  readonly root: Root;
  /** Elements with a `data-sourcepos`, which raw HTML can write too. */
  readonly positioned: Element[];
  /** Raw HTML line breaks can initially look like Markdown breaks. */
  readonly hardBreaks: Array<{ readonly element: Element; readonly raw: boolean }>;
  /** How much of the HTML was read. */
  readonly end: number;
}

const markdownHardBreaks = new WeakSet<Element>();

/** Whether the node is a Markdown hard line break from Words. */
export function isMarkdownHardBreak(node: ElementContent | undefined): boolean {
  return node?.type === "element" && markdownHardBreaks.has(node);
}

const escapedAlertQuotes = new WeakSet<Element>();

/** Whether `quote` opens with an alert marker its source escaped or entity-encoded. */
export function isEscapedAlertQuote(quote: Element): boolean {
  return escapedAlertQuotes.has(quote);
}

const WRITTEN_ALERT_MARKER = /(?<!\\)\[!(?=(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\])/gi;

// A loop, not recursion: raw HTML can nest deeper than the call stack.
function blockquotes(root: Root): Element[] {
  const found: Element[] = [];
  const pending: Array<Root | Element> = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === "element" && node.tagName === "blockquote") found.push(node);
    for (let index = node.children.length - 1; index >= 0; index--) {
      const child = node.children[index]!;
      if (child.type === "element") pending.push(child);
    }
  }
  return found;
}

function opensWithAlertMarker(quote: Element): boolean {
  const paragraph = quote.children.find((child) => child.type === "element");
  const first = paragraph?.tagName === "p" ? paragraph.children[0] : undefined;
  return first?.type === "text" && GITHUB_ALERT_MARKER_PREFIX.test(first.value);
}

/** The open elements while tokenize builds a tree, and what it records along the way. */
class TreeBuilder {
  readonly root: Root = { type: "root", children: [] };
  readonly positioned: Element[] = [];
  readonly hardBreaks: Tokenized["hardBreaks"] = [];
  // rehypePreserveBareAnchorPlaceholders: an `<a>` with no attributes that never closes is text.
  // A closed bare anchor also closes the attributed anchor it opened in.
  readonly anchors: Array<BareAnchor | null> = [];
  readonly unclosed = new Map<Element, { tag: string; parent: Root | Element }>();
  readonly #links: number[] = [];
  #link: Element | undefined;
  readonly #stack: Array<Root | Element> = [this.root];
  readonly #offsetOf: (byte: number) => number;
  #svgDepth = 0;

  constructor(offsetOf: (byte: number) => number) {
    this.#offsetOf = offsetOf;
  }

  text(value: string) {
    const parent = this.#stack.at(-1)!;
    const previous = parent.children.at(-1);
    if (previous?.type === "text") previous.value += value;
    else parent.children.push({ type: "text", value } as Text);
  }

  get hasWholeBlock() {
    return (
      this.#stack.length === 1 &&
      this.root.children.length > 0 &&
      !this.anchors.some((anchor) => anchor !== null)
    );
  }

  #popAnchor() {
    const anchor = this.anchors.pop();
    if (this.#links.at(-1) === this.anchors.length) this.#links.pop();
    return anchor;
  }

  endTag(tagName: string) {
    const anchor = tagName === "a" ? this.#popAnchor() : undefined;
    this.#svgDepth -= closeElement(this.#stack, tagName);
    if (!anchor?.nested) return;
    this.#popAnchor();
    const outer = this.#stack.findLastIndex(
      (node) => node.type === "element" && node.tagName === "a",
    );
    if (outer > 0) {
      this.#stack.length = outer;
      anchor.parent.children.splice(anchor.parent.children.indexOf(anchor.element), 1);
      (this.#stack.at(-1)!.children as ElementContent[]).push(anchor.element);
    }
  }

  isHtmlBreakEndTag(tagName: string): boolean {
    return tagName === "br" && this.#svgDepth === 0;
  }

  startTag(
    match: RegExpMatchArray,
    tagName: string,
    followedByNewline: boolean,
    rawBreakTag?: string,
  ) {
    const inSvg = this.#svgDepth > 0 || tagName === "svg";
    if (!inSvg) {
      // Ignore table parts outside a table so that they do not trap an open paragraph.
      if (
        TABLE_PARTS.has(tagName) &&
        !this.#stack.some((node) => node.type === "element" && node.tagName === "table")
      ) {
        return false;
      }
      closeImpliedElements(this.#stack, tagName);
    }
    const endBreak = Boolean(match[1]);
    const attributed = !endBreak && Boolean(match[3]?.trim());
    const outer = !inSvg && attributed && tagName === "a" ? (this.#links.pop() ?? -1) : -1;
    if (outer >= 0) {
      // Bare anchors opened inside the attributed one close with it and stay text.
      for (const anchor of this.anchors.splice(outer)) {
        if (anchor) this.unclosed.set(anchor.element, anchor);
      }
      const at = this.#link ? this.#stack.indexOf(this.#link) : -1;
      if (at > 0) this.#stack.length = at;
    }
    const element: Element = {
      type: "element",
      // SVG keeps its children's camelCase names; the svg element itself is `svg` in any case.
      tagName: inSvg && tagName !== "svg" ? match[2]! : tagName,
      properties: properties(endBreak ? undefined : match[3], inSvg),
      children: [],
    };
    if (takeSourcePosition(element, this.#offsetOf)) this.positioned.push(element);
    const parent = this.#stack.at(-1)!;
    (parent.children as ElementContent[]).push(element);
    if (
      !inSvg &&
      !endBreak &&
      tagName === "br" &&
      followedByNewline &&
      (match[0] === "<br />" || (rawBreakTag !== undefined && match[0] === rawBreakTag))
    ) {
      this.hardBreaks.push({ element, raw: match[0] !== "<br />" });
    }
    if (tagName === "a") {
      if (attributed && !inSvg) this.#link = element;
      if (attributed) this.#links.push(this.anchors.length);
      this.anchors.push(
        attributed
          ? null
          : { element, parent, tag: match[0], nested: this.anchors.at(-1) === null },
      );
    }
    // The HTML parser ignores `/>` on elements that are not void, such as `<a/>`.
    if (VOID.has(tagName) || (match[4] && inSvg)) return false;
    this.#stack.push(element);
    if (tagName === "svg") this.#svgDepth++;
    return !inSvg && (tagName === "pre" || tagName === "listing");
  }
}

/**
 * Hast for Words' HTML. Its own markup is well formed; raw HTML closes where its end tags say,
 * and is sanitized afterwards. With `blockAt`, read only the top-level block starting there.
 */
function tokenize(
  html: string,
  offsetOf: (byte: number) => number,
  rawBreakTag?: string,
  blockAt?: number,
): Tokenized {
  const builder = new TreeBuilder(offsetOf);
  let last = blockAt ?? 0;
  const text = (end: number) => {
    if (end > last) builder.text(decode(html.slice(last, end)));
  };
  const tags = new RegExp(TAG);
  tags.lastIndex = last;
  let isWholeBlock = false;
  for (const match of html.matchAll(tags)) {
    if (blockAt !== undefined && builder.hasWholeBlock) {
      isWholeBlock = true;
      break;
    }
    text(match.index);
    last = match.index + match[0].length;
    const tagName = match[2]?.toLowerCase();
    if (!tagName) continue;
    // An HTML parser treats a stray </br> as <br>.
    if (match[1] && !builder.isHtmlBreakEndTag(tagName)) builder.endTag(tagName);
    else if (builder.startTag(match, tagName, html[last] === "\n", rawBreakTag)) {
      // An HTML parser drops the line ending right after `<pre>` and `<listing>`.
      last += /^(?:\r\n?|\n)/.exec(html.slice(last, last + 2))?.[0].length ?? 0;
    }
  }
  const end = isWholeBlock ? last : html.length;
  if (!isWholeBlock) text(end);
  const { root, positioned, anchors, unclosed } = builder;
  for (const anchor of anchors) {
    if (anchor) unclosed.set(anchor.element, anchor);
  }
  // One pass per outermost placeholder, so a long chain of them moves each child once.
  for (const [element, { tag, parent }] of unclosed) {
    if (parent.type === "element" && unclosed.has(parent)) continue;
    const flat: ElementContent[] = [{ type: "text", value: tag }];
    const pending = element.children.toReversed();
    element.children = [];
    for (let node = pending.pop(); node; node = pending.pop()) {
      const nested = node.type === "element" ? unclosed.get(node) : undefined;
      if (node.type !== "element" || !nested) {
        flat.push(node);
        continue;
      }
      flat.push({ type: "text", value: nested.tag });
      for (let index = node.children.length - 1; index >= 0; index--) {
        pending.push(node.children[index]!);
      }
      node.children = [];
    }
    const siblings = parent.children as ElementContent[];
    const at = siblings.indexOf(element);
    // Not `splice(...flat)`: a long chain passes more arguments than a call allows.
    if (at >= 0) parent.children = siblings.slice(0, at).concat(flat, siblings.slice(at + 1));
  }
  normalizeRawTables(root);
  trimFinalLineEnding(root);
  return { root, positioned, hardBreaks: builder.hardBreaks, end };
}

/**
 * Pops the open element an end tag closes and all it encloses, and returns how many `<svg>`s
 * that closed. A stray `</p>` is an empty paragraph to an HTML parser.
 */
function closeElement(stack: Array<Root | Element>, tagName: string): number {
  if (tagName === "p" && openParagraph(stack) < 0) {
    (stack.at(-1)!.children as ElementContent[]).push({
      type: "element",
      tagName: "p",
      properties: {},
      children: [],
    });
    return 0;
  }
  // Any heading end tag closes the open heading, as `<h2>Title</h3>` does in an HTML parser.
  const heading = HEADING.test(tagName);
  const at = stack.findLastIndex(
    (node) =>
      node.type === "element" &&
      (node.tagName === tagName || (heading && HEADING.test(node.tagName))),
  );
  if (at <= 0) return 0;
  const closed = stack.splice(at);
  return closed.filter((node) => (node as Element).tagName === "svg").length;
}

interface BareAnchor {
  readonly element: Element;
  readonly parent: Root | Element;
  readonly tag: string;
  readonly nested: boolean;
}

/** Words ends each block with a newline; hast from remark has none after the last. */
function trimFinalLineEnding(root: Root) {
  const end = root.children.at(-1);
  if (end?.type !== "text") return;
  end.value = end.value.replace(/\n$/, "");
  if (end.value.trim() === "") root.children.pop();
}

const positionKey = (node: Element) =>
  `${node.tagName.toLowerCase()}:${node.position!.start.offset}-${node.position!.end.offset}`;

/**
 * Words marks neither an underlined heading nor a raw HTML one, so a raw one shows as a heading
 * that escaping the source's HTML takes away or changes.
 */
function hasRawHeading(source: string, options: RenderOptions): boolean {
  if (options.escapeHtml || options.skipHtml || !RAW_HEADING.test(source)) return false;
  const headings = (node: Root | Element): string[] =>
    node.children.flatMap((child) =>
      child.type !== "element"
        ? []
        : child.tagName === "h1" || child.tagName === "h2"
          ? [child.tagName]
          : headings(child),
    );
  const raw = headings(parse(source, options)).join();
  return raw !== headings(parse(source, { ...options, escapeHtml: true })).join();
}

/**
 * Words' HTML for `markdown` as hast. A position marks what Words generated, so raw HTML that
 * writes its own `data-sourcepos` keeps none: Words' elements are those it also writes with raw
 * HTML escaped, and a range claimed more often than that is trusted for none of its claimants.
 */
function parse(markdown: string, options: RenderOptions): Root {
  return parseHtml(markdownHtml(markdown, options), (html) => html);
}

interface MarkdownHtml {
  readonly markdown: string;
  readonly options: RenderOptions;
  readonly offsetOf: (byte: number) => number;
  /** Words' HTML, for the Markdown as written or as respelled to tell two spellings apart. */
  readonly render: (respell?: (markdown: string) => string, escapeHtml?: true) => string;
  readonly copiesPositions: boolean;
}

function markdownHtml(markdown: string, options: RenderOptions): MarkdownHtml {
  const wholeMath = (source: string) =>
    options.texDelimiters ? markdownWithWholeDisplayMath(source, false) : source;
  const originalSource = wholeMath(markdown);
  const copiesPositions = !options.escapeHtml && !options.skipHtml && /-sourcepos/i.test(markdown);
  const renderSource = (source: string, escapeHtml?: true) =>
    decoder.decode(
      renderToHtml(
        source,
        { ...options, ...(escapeHtml && { escapeHtml }), sourcePositions: true },
        markdown,
      ),
    );
  let originalHtml: string | undefined;
  const escaped =
    options.math && markdown.includes("$$")
      ? escapeFileLinkDollars(markdown, (links) => {
          originalHtml = renderSource(originalSource);
          const originalOffsets = utf16Offsets(originalSource);
          const { root, positioned } = tokenize(originalHtml, originalOffsets);
          if (copiesPositions) {
            verifyPositions(
              positioned,
              tokenize(renderSource(originalSource, true), originalOffsets).positioned,
            );
          }
          return mathRanges(root, links);
        })
      : null;
  const source = escaped ? wholeMath(escaped.source) : originalSource;
  const utf16 = utf16Offsets(source);
  const offsetOf = escaped ? (byte: number) => escaped.toOriginal(utf16(byte)) : utf16;
  return {
    markdown,
    options,
    offsetOf,
    render: (respell, escapeHtml) =>
      !escaped && !respell && !escapeHtml && originalHtml !== undefined
        ? originalHtml
        : renderSource(respell ? respell(source) : source, escapeHtml),
    copiesPositions,
  };
}

const RAW_BREAK_TAG = `<br data-t3-raw-br-${Math.random().toString(36).slice(2)} />`;
const tagRawBreaks = (markdown: string) => markdown.replaceAll("<br />", RAW_BREAK_TAG);
const respellAlerts = (markdown: string) => markdown.replace(WRITTEN_ALERT_MARKER, "[\uE000");

/** `part` picks what to read from the HTML: all of it, or the same blocks from each render. */
function parseHtml(
  { markdown, options, offsetOf, render, copiesPositions }: MarkdownHtml,
  part: (html: string, respell?: (markdown: string) => string) => string,
): Root {
  const htmlOf = (respell?: (markdown: string) => string) => part(render(respell), respell);
  const { root, positioned, hardBreaks } = tokenize(htmlOf(), offsetOf);
  // Only alert detection asks which breaks are Markdown's, so skip the probe render without a marker.
  if (hardBreaks.length > 0 && markdown.includes("[!")) {
    if (options.escapeHtml || options.skipHtml || !markdown.includes("<br />")) {
      for (const { element } of hardBreaks) markdownHardBreaks.add(element);
    } else {
      const probed = tokenize(htmlOf(tagRawBreaks), offsetOf, RAW_BREAK_TAG).hardBreaks;
      for (let index = 0; index < hardBreaks.length; index++) {
        if (probed[index]?.raw === false) markdownHardBreaks.add(hardBreaks[index]!.element);
      }
    }
  }
  const quotes = markdown.includes(">") ? blockquotes(root) : [];
  if (quotes.some(opensWithAlertMarker)) {
    // Escaped and entity-written markers render as the same text. Respelling each marker written
    // as is leaves the block structure alone, so a quote still showing one got it from an escape.
    const probed = blockquotes(tokenize(htmlOf(respellAlerts), offsetOf).root);
    quotes.forEach((quote, index) => {
      const twin = probed[index];
      if (twin && opensWithAlertMarker(twin) && opensWithAlertMarker(quote))
        escapedAlertQuotes.add(quote);
    });
  }
  if (copiesPositions) {
    verifyPositions(positioned, tokenize(part(render(undefined, true)), offsetOf).positioned);
  }
  if (options.math && markdown.includes("$")) {
    for (const node of positioned) {
      if (node.tagName !== "a" || !node.position || typeof node.properties.href !== "string")
        continue;
      const value = literalFileLinkLabel(markdown, node.properties.href, node.children);
      if (value !== null) node.children = [{ type: "text", value }];
    }
  }
  return root;
}

function verifyPositions(positioned: Element[], escaped: Element[]) {
  const generated = new Map<string, number>();
  for (const node of escaped) {
    const key = positionKey(node);
    generated.set(key, (generated.get(key) ?? 0) + 1);
  }
  const claimed = new Map<string, number>();
  for (const node of positioned) {
    const key = positionKey(node);
    claimed.set(key, (claimed.get(key) ?? 0) + 1);
  }
  for (const node of positioned) {
    const key = positionKey(node);
    if (claimed.get(key)! > (generated.get(key) ?? 0)) delete node.position;
  }
}

/** Pops what an HTML parser closes before an HTML start tag: an open `<li>` for `<li>`, and `<p>`. */
function closeImpliedElements(stack: Array<Root | Element>, tagName: string) {
  if (tagName === "li" || tagName === "dd" || tagName === "dt") {
    for (let index = stack.length - 1; index > 0; index--) {
      const openTag = (stack[index] as Element).tagName;
      if (tagName === "li" ? openTag === "li" : openTag === "dd" || openTag === "dt") {
        stack.length = index;
        break;
      }
      if (LIST_ITEM_SCOPE.has(openTag)) break;
    }
  }
  // A new cell closes the open cell and a new row the open row, as an HTML parser does.
  if (tagName === "td" || tagName === "th" || tagName === "tr") {
    for (let index = stack.length - 1; index > 0; index--) {
      const openTag = (stack[index] as Element).tagName;
      if (tagName === "tr" ? openTag === "tr" : openTag === "td" || openTag === "th") {
        stack.length = index;
        break;
      }
      if (CAPTION_AND_COLGROUP.has(openTag)) stack.length = index;
      if (TABLE_SCOPE.has(openTag) || CAPTION_AND_COLGROUP.has(openTag)) break;
    }
  }
  // A new section, caption or column group closes the open section, row and cell in its table.
  if (TABLE_SECTIONS.has(tagName) || CAPTION_AND_COLGROUP.has(tagName)) {
    for (let index = stack.length - 1; index > 0; index--) {
      const openTag = (stack[index] as Element).tagName;
      if (TABLE_SECTIONS.has(openTag)) stack.length = index;
      // Rows written straight in the table sat in an implicit section.
      else if (openTag === "table") stack.length = index + 1;
      if (TABLE_SECTIONS.has(openTag) || openTag === "table") break;
    }
  }
  if (RUBY_PARTS.has(tagName) && stack.some(isRuby)) {
    const parts = tagName === "rb" || tagName === "rtc" ? RUBY_PARTS : RUBY_READINGS;
    while (parts.has((stack.at(-1) as Element).tagName)) stack.pop();
  }
  if (CLOSES_PARAGRAPH.has(tagName)) {
    const paragraph = openParagraph(stack);
    if (paragraph > 0) stack.length = paragraph;
  }
  const current = stack.at(-1)!;
  if (HEADING.test(tagName) && current.type === "element" && HEADING.test(current.tagName)) {
    stack.pop();
  }
}

/** Moves Words' `data-sourcepos` byte range into the element's position; true when it had one. */
function takeSourcePosition(element: Element, offsetOf: (byte: number) => number): boolean {
  const sourcepos = element.properties.dataSourcepos;
  if (typeof sourcepos !== "string") return false;
  delete element.properties.dataSourcepos;
  const [start, end] = sourcepos.split("-").map((byte) => offsetOf(Number(byte)));
  element.position = {
    start: { line: 1, column: start! + 1, offset: start! },
    end: { line: 1, column: end! + 1, offset: end! },
  };
  return true;
}

/** The stack index of the `<p>` an HTML parser would close, or -1 when none is in scope. */
function openParagraph(stack: ReadonlyArray<Root | Element>): number {
  for (let index = stack.length - 1; index > 0; index--) {
    const tagName = (stack[index] as Element).tagName;
    if (tagName === "p") return index;
    if (PARAGRAPH_SCOPE.has(tagName)) return -1;
  }
  return -1;
}

/** parse5 puts a raw HTML table's rows in a `<tbody>`; Words' own tables start with `<thead>`. */
function normalizeRawTables(root: Root) {
  // A loop, not recursion: raw HTML can nest deeper than the call stack.
  const pending: Array<Root | Element> = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    for (const child of node.children) if (child.type === "element") pending.push(child);
    if (node.type === "element" && node.tagName === "table") normalizeRawTable(node);
  }
}

function normalizeRawTable(node: Element) {
  const first = node.children.findIndex((child) => isElement(child, "tr"));
  if (first < 0) return;
  const children = node.children.slice(0, first);
  let rows: ElementContent[] | undefined;
  for (const child of node.children.slice(first)) {
    if (isElement(child, "tr")) {
      if (!rows) {
        rows = [];
        children.push({ type: "element", tagName: "tbody", properties: {}, children: rows });
      }
      rows.push(child);
    } else if (rows && child.type === "text" && /^[\t\n\f\r ]*$/.test(child.value)) {
      rows.push(child);
    } else {
      rows = undefined;
      children.push(child);
    }
  }
  node.children = children;
}

// Words leaves these raw in Markdown destinations, where micromark percent-encodes them.
const UNSAFE_URL_CHARACTERS = /[\\[\]`{}|^"<> ]/g;
const normalizeUri = (value: string) =>
  value.replace(UNSAFE_URL_CHARACTERS, (character) => encodeURIComponent(character));

// Words also escapes the brackets delimiting an IPv6 host. Restore only those, not URL data.
const restoreIpv6Host = (href: string) => {
  const restored = href.replace(
    /^(https?:\/\/)%5B([\da-f:.]+)%5D(?=(?::\d+)?(?:[/?#]|$))/i,
    "$1[$2]",
  );
  return restored !== href && parseUrl(restored) ? restored : href;
};

const windowsPath = (url: string) => {
  const path = url.replace(/%5C/gi, "\\");
  return /^[A-Za-z]:[\\/]/.test(path) ? path : undefined;
};

const normalizeDriveSegment = (value: string) => {
  const escaped = value.replace(/%(?![0-9A-Fa-f]{2})/g, "%25");
  try {
    decodeURIComponent(escaped);
    return normalizeUri(escaped);
  } catch {
    return normalizeUri(value.replaceAll("%", "%25"));
  }
};

const driveFileUrl = (path: string) =>
  `file:///${path
    .replaceAll("\\", "/")
    .split(/([?#])/)
    .map(normalizeDriveSegment)
    .join("")}`;

const isElement = (node: unknown, tagName?: string): node is Element =>
  (node as Element | undefined)?.type === "element" &&
  (tagName === undefined || (node as Element).tagName === tagName);

const isElementNode = (node: ElementContent): node is Element => node.type === "element";

/** Visits each element under `node` depth first, descending into those `visit` returns true for. */
function walkElements(node: Root | Element, visit: (element: Element) => boolean) {
  for (const child of node.children) {
    if (child.type === "element" && visit(child)) walkElements(child, visit);
  }
}

const isMarkdownImage = (node: unknown): boolean =>
  (isElement(node, "img") && node.position !== undefined) ||
  (isElement(node, "a") &&
    node.position !== undefined &&
    node.children.length === 1 &&
    isMarkdownImage(node.children[0]));

const BREAK: ElementContent = { type: "element", tagName: "br", properties: {}, children: [] };

// Words' math: these elements and presentation attributes, and no links or handlers.
const MATH_ELEMENTS = new Set(["svg", "g", "text", "tspan", "rect", "path"]);
const MATH_PROPERTIES = new Set([
  "xmlns",
  "width",
  "height",
  "viewBox",
  "fill",
  "fontFamily",
  "fontSize",
  "fontStyle",
  "fontWeight",
  "role",
  "ariaLabel",
  "x",
  "y",
  "dx",
  "dy",
  "d",
  "transform",
  "stroke",
  "strokeWidth",
  "textAnchor",
]);
const MATH_STYLE = /^(?:display|vertical-align|overflow|margin|white-space)$/;

function sanitizeMath(node: Element): Element | null {
  if (!MATH_ELEMENTS.has(node.tagName)) return null;
  const properties: Element["properties"] = {};
  for (const [key, value] of Object.entries(node.properties)) {
    if (MATH_PROPERTIES.has(key)) properties[key] = value;
  }
  if (typeof node.properties.style === "string") {
    const style = node.properties.style
      .split(";")
      .filter((rule) => MATH_STYLE.test(rule.split(":")[0]!.trim()))
      .join(";");
    if (style) properties.style = style;
  }
  const children: ElementContent[] = [];
  for (const child of node.children) {
    if (child.type === "text") children.push(child);
    else if (child.type === "element") {
      const clean = sanitizeMath(child);
      if (clean) children.push(clean);
    }
  }
  return { ...node, properties, children };
}

interface StashedMath {
  readonly svg: Element;
  searchText: string;
}

interface Walk {
  readonly inLink: boolean;
  readonly inCode: boolean;
  readonly looseLists: WeakMap<Root | Element, boolean>;
  /** Words' hast for more Markdown, rendered with the same options; `indent` as leadingWhitespace's. */
  readonly render: (markdown: string, indent: number) => Root;
  /** Reference definitions for re-rendering `markdown`; its own come first, as the first one wins. */
  readonly definitions: (markdown: string) => string;
  readonly source: string;
  readonly options: WordsHastOptions;
  readonly renderOptions: RenderOptions;
  readonly mathEnabled: boolean;
  readonly math: Map<string, StashedMath>;
  readonly mathEntries: StashedMath[];
  /** A per-render id prefix for math placeholders, which authored ids cannot share. */
  readonly mathKey: string;
  /** What insightSource opened each insight block with, when it opened any. */
  readonly insightMarker: RegExp | null;
  /** Soft breaks apply to headings: breaks are on and every heading is Markdown, not raw HTML. */
  readonly breakHeadings: boolean;
}

const OFFSET_STEP = 256;

/** UTF-16 offsets for the UTF-8 byte offsets in Words' `data-sourcepos`. */
function utf16Offsets(source: string): (byte: number) => number {
  if (!/[^\x00-\x7f]/.test(source)) return (byte) => byte;
  const bytesAt = (index: number) => {
    const code = source.charCodeAt(index);
    if (code < 0x80) return 1;
    if (code < 0x800) return 2;
    return source.codePointAt(index)! >= 0x10000 ? 4 : 3;
  };
  // Every OFFSET_STEP bytes, the character there and the byte it starts at; the rest is counted.
  // Read only as far as asked, since a preview shows the start of a file first.
  const steps: number[] = [];
  let readIndex = 0;
  let readByte = 0;
  return (byte) => {
    while (readIndex < source.length && readByte <= byte) {
      const bytes = bytesAt(readIndex);
      if (readByte + bytes > (steps.length / 2) * OFFSET_STEP) steps.push(readIndex, readByte);
      readByte += bytes;
      readIndex += bytes === 4 ? 2 : 1;
    }
    const step = Math.min(Math.floor(byte / OFFSET_STEP), steps.length / 2 - 1) * 2;
    let index = steps[step]!;
    let start = steps[step + 1]!;
    while (index < source.length) {
      const bytes = bytesAt(index);
      if (start + bytes > byte) return index;
      start += bytes;
      index += bytes === 4 ? 2 : 1;
    }
    return source.length;
  };
}

const sourceOf = (node: Element, source: string) =>
  node.position ? source.slice(node.position.start.offset, node.position.end.offset) : "";

const textOf = (node: ElementContent): string =>
  node.type === "text"
    ? node.value
    : node.type === "element"
      ? node.children.map(textOf).join("")
      : "";

/** A directive's attributes, as strings; anything else Words would never write reads as none. */
function directiveAttributes(node: Element): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(node.properties.dataAttributes ?? "{}"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

type DirectiveAttributes = Record<string, string>;

/** A directive shown as the text it was written as; a block one keeps its paragraph. */
function directiveAsText(node: Element, source: string): ElementContent {
  const value: ElementContent = { type: "text", value: sourceOf(node, source) };
  return node.tagName === "div"
    ? { type: "element", tagName: "p", properties: {}, children: [value] }
    : value;
}

function fileCitationLink(node: Element, attributes: DirectiveAttributes): Element | null {
  const citation = resolveCodexFileCitationLink(attributes);
  if (!citation) return null;
  return {
    type: "element",
    tagName: "a",
    properties: { href: citation.href },
    children: [{ type: "text", value: citation.label }],
    ...(node.position ? { position: node.position } : {}),
  };
}

function followupSpan(node: Element, attributes: DirectiveAttributes): Element | null {
  if (!attributes.prompt?.trim() || !node.children.map(textOf).join("").trim()) return null;
  return { type: "element", tagName: "span", properties: {}, children: node.children };
}

function artifactTemplateCard(attributes: DirectiveAttributes): Element | null {
  const template = resolveCodexArtifactTemplate(attributes);
  if (!template) return null;
  return {
    type: "element",
    tagName: "div",
    properties: {
      dataCodexArtifactTemplate: "true",
      dataArtifactKind: template.artifactKind,
      dataDisplayName: template.displayName,
      ...(template.galleryKind === undefined ? {} : { dataGalleryKind: template.galleryKind }),
      dataSkillDirectory: template.skillDirectory,
      dataSkillName: template.skillName,
    },
    children: [],
  };
}

/** What a directive builds, or null when it stays text. A file citation inside a link stays text. */
function buildDirective(node: Element, inLink: boolean): Element | null {
  const attributes = directiveAttributes(node);
  switch (node.properties.dataDirective) {
    case "codex-file-citation":
      return inLink ? null : fileCitationLink(node, attributes);
    case "codex-followup":
      return followupSpan(node, attributes);
    default:
      return artifactTemplateCard(attributes);
  }
}

/** remarkCodexDirectives: what a directive Words parsed becomes, as the remark plugin builds it. */
function codexDirective(node: Element, walk: Walk): ElementContent {
  return buildDirective(node, walk.inLink) ?? directiveAsText(node, walk.source);
}

const INLINE_PREFIX = "t3-markdown-inline-prefix ";

function stripPositions(node: ElementContent) {
  delete node.position;
  if (node.type === "element") node.children.forEach(stripPositions);
}

/** Indented code that starts on its list marker's line, tabs expanded; null for other code. */
function codeOnMarkerLine(code: Element, item: Element, source: string): string | null {
  const start = code.position?.start.offset;
  const itemStart = item.position?.start.offset;
  if (start === undefined || itemStart === undefined) return null;
  const value = textOf(code);
  if (!/^[\t ]/.test(value)) return null;
  if (/[\r\n]/.test(source.slice(itemStart, start)) || /[`~]/.test(source[start]!)) return null;
  return expandIndentedCodeTabs(value, source, itemStart);
}

/** The column `value`'s leading spaces and tabs reach, with a tab stop every four columns. */
const leadingColumn = (value: string) =>
  [.../^[\t ]*/.exec(value)![0]].reduce(
    (column, character) => (character === "\t" ? (Math.floor(column / 4) + 1) * 4 : column + 1),
    0,
  );

/** The first block of `recovered` without INLINE_PREFIX, when it is a paragraph or heading. */
function stripInlinePrefix(recovered: Root): Element | null {
  const block = recovered.children.find((child) => child.type === "element");
  if (!block || !/^(?:p|h[1-6])$/.test(block.tagName)) return null;
  const first = block.children[0];
  if (first?.type !== "text" || !first.value.startsWith(INLINE_PREFIX)) return null;
  first.value = first.value.slice(INLINE_PREFIX.length);
  if (first.value === "") block.children.shift();
  return block;
}

const isBlankText = (node: Root["children"][number] | undefined): boolean =>
  node?.type === "text" && node.value.trim() === "";

/** A tight item shows its text bare, as remark-rehype unwraps its paragraphs. */
const unwrapTightBlocks = (blocks: ElementContent[]): ElementContent[] =>
  blocks.flatMap((block, index) => [
    ...(index > 0 ? [{ type: "text", value: "\n" } as Text] : []),
    ...(isElement(block, "p") ? block.children : [block]),
  ]);

/** Where bare paragraph text replaces the code in a tight item: with the blank text around it. */
function bareParagraphRange(item: Element, at: number): [start: number, remove: number] {
  let [start, remove] = at === 1 && isBlankText(item.children[0]) ? [0, 2] : [at, 1];
  if (start + remove === item.children.length - 1 && isBlankText(item.children.at(-1))) remove++;
  return [start, remove];
}

/**
 * remarkNormalizeListItemIndentation: four spaces after a list marker make indented code, but
 * agents mean wide indentation, so code starting on the marker's line is Markdown again. True
 * when it recovered the item, whose children it then has transformed.
 */
function recoverIndentedCode(
  code: Element,
  item: Element,
  loose: () => boolean,
  walk: Walk,
): boolean {
  const value = codeOnMarkerLine(code, item, walk.source);
  if (value === null) return false;
  // The prefix keeps block syntax at the start, such as `#`, from opening a block.
  const source = `${walk.definitions(value)}${INLINE_PREFIX}${value.trim()}`;
  // The trimmed first line sets where the item's content starts.
  const recovered = walk.render(source, leadingColumn(value));
  const block = stripInlinePrefix(recovered);
  if (!block) return false;
  const recoveredWalk: Walk = { ...walk, source, mathEntries: [] };
  transform(recovered, recoveredWalk);
  if (recoveredWalk.mathEntries.length > 0) {
    populateMathSearchText(recoveredWalk);
    for (const entry of recoveredWalk.mathEntries) delete entry.svg.position;
  }
  transform(item, walk);
  const blocks = recovered.children.filter((child) => !isBlankText(child)) as ElementContent[];
  // Their positions point into `source`, not the message.
  blocks.forEach(stripPositions);
  const at = item.children.indexOf(code);
  if (loose()) {
    item.children.splice(at, 1, ...blocks);
  } else {
    const [start, remove] = block.tagName === "p" ? bareParagraphRange(item, at) : [at, 1];
    item.children.splice(start, remove, ...unwrapTightBlocks(blocks));
  }
  return true;
}

/** remark-rehype's listLoose: a blank line between items, or an item Words wrote as paragraphs. */
function isLooseList(list: Root | Element, source: string): boolean {
  const items = (list.children as ElementContent[]).filter((child): child is Element =>
    isElement(child, "li"),
  );
  return items.some(
    (item, index) =>
      item.children.some((child) => isElement(child, "p")) ||
      (index > 0 &&
        /(?:\r\n|\r(?!\n)|\n)[ \t>]*[\r\n]/.test(
          source.slice(
            items[index - 1]!.position?.end.offset ?? 0,
            item.position?.start.offset ?? 0,
          ),
        )),
  );
}

const WRITTEN_NUMBER = /[ \t]*(\d{1,9})[.)]/y;

function keepListNumbers(list: Element, source: string) {
  let expected = Number(list.properties.start ?? 1);
  for (const item of list.children) {
    if (!isElement(item, "li")) continue;
    const offset = item.position?.start.offset;
    WRITTEN_NUMBER.lastIndex = offset ?? 0;
    const digits = offset === undefined ? undefined : WRITTEN_NUMBER.exec(source)?.[1];
    const value = digits === undefined ? expected : Number(digits);
    if (value !== expected) item.properties.value = String(value);
    expected = value + 1;
  }
}

/** What the chat's remark plugins add that Words does not. */
const link = (href: string, label: string, properties: Element["properties"] = {}): Element => ({
  type: "element",
  tagName: "a",
  properties: { href, ...properties },
  children: [{ type: "text", value: label }],
});

/** A link to put in place of `length` characters of text at `index`. */
interface TextLink {
  readonly index: number;
  readonly length: number;
  readonly link: Element;
}

/** `value` with each of `links`, which come in order without overlapping, in place of its text. */
function spliceLinks(value: string, links: readonly TextLink[]): ElementContent[] {
  const parts: ElementContent[] = [];
  let offset = 0;
  for (const { index, length, link } of links) {
    if (index > offset) parts.push({ type: "text", value: value.slice(offset, index) });
    parts.push(link);
    offset = index + length;
  }
  if (offset < value.length) parts.push({ type: "text", value: value.slice(offset) });
  return parts;
}

/** A change request's references in a text part, linked. */
function autolinkPart(
  part: ElementContent,
  autolinks: (text: string) => ReadonlyArray<ReferenceAutolink>,
): ElementContent[] {
  if (part.type !== "text") return [part];
  const found = autolinks(part.value);
  if (found.length === 0) return [part];
  return spliceLinks(
    part.value,
    found.map((reference) => ({
      index: reference.index,
      length: reference.text.length,
      link: link(reference.url, reference.label, { dataPullRequestAutolink: reference.kind }),
    })),
  );
}

/** Links in text: absolute file paths (remarkLinkAbsoluteFilePaths), then a change request's references. */
function linkText(value: string, walk: Walk): ElementContent[] | null {
  const paths = (walk.options.localFileLinks === false ? [] : absoluteFilePathMatches(value)).map(
    ({ index, path, href, isDrivePath }) => ({
      index,
      length: path.length,
      link: link(
        isWindowsDrivePath(path) ? driveFileUrl(href) : href,
        path,
        isDrivePath ? { dataBareDrivePath: "" } : {},
      ),
    }),
  );
  let parts = spliceLinks(value, paths);
  const autolinks = walk.options.extensions.changeRequest?.autolinks;
  if (autolinks) parts = parts.flatMap((part) => autolinkPart(part, autolinks));
  return parts.length === 1 && parts[0]!.type === "text" ? null : parts;
}

function transformText(child: Text, walk: Walk): ElementContent[] | null {
  if (walk.inCode) return null;
  if (walk.options.extensions.githubEmoji && child.value.includes(":")) {
    child.value = expandGithubEmojiAliases(child.value);
  }
  return walk.inLink ? null : linkText(child.value, walk);
}

// Sanitizing drops SVG, so math waits under a placeholder until after it.
function mathPlaceholder(svg: Element, walk: Walk): Element {
  const clean = walk.mathEnabled && svg.position ? sanitizeMath(svg) : null;
  if (!clean) return svg;
  const key = `${walk.mathKey}-${walk.math.size}`;
  const entry: StashedMath = { svg: clean, searchText: "" };
  walk.mathEntries.push(entry);
  walk.math.set(key, entry);
  return { type: "element", tagName: "span", properties: { id: key }, children: [] };
}

const footnoteHref = (href: unknown) => `#user-content-${String(href).slice(1)}`;

/** remark-rehype's footnote markup, before rehype-sanitize prefixes ids again; false for other links. */
function transformFootnoteAnchor(anchor: Element): boolean {
  const props = anchor.properties;
  if (props.dataFootnoteRef !== undefined) {
    props.href = footnoteHref(props.href);
    props.id = `user-content-${String(props.id)}`;
    props.ariaDescribedBy = ["footnote-label"];
    return true;
  }
  if (props.dataFootnoteBackref === undefined) return false;
  anchor.properties = {
    href: footnoteHref(props.href),
    dataFootnoteBackref: "",
    ariaLabel: props.ariaLabel,
    className: ["data-footnote-backref"],
  };
  return true;
}

/** A link destination as the chat's remark pipeline wrote it. */
function transformAnchor(anchor: Element, walk: Walk) {
  if (transformFootnoteAnchor(anchor)) return;
  const { href } = anchor.properties;
  if (typeof href !== "string") return;
  const path = windowsPath(href);
  const page = walk.options.extensions.changeRequest ?? walk.options.extensions.mediaPage;
  const url = page ? resolveChangeRequestMediaUrl(href, page) : href;
  const normalized = path ? driveFileUrl(path) : normalizeUri(url);
  anchor.properties.href = anchor.position ? restoreIpv6Host(normalized) : normalized;
}

function transformFootnotesSection(section: Element) {
  if (section.properties.dataFootnotes === undefined) return;
  section.properties = { dataFootnotes: "", className: ["footnotes"] };
  section.children.unshift({
    type: "element",
    tagName: "h2",
    properties: { className: ["sr-only"], id: "footnote-label" },
    children: [{ type: "text", value: "Footnotes" }],
  });
}

function transformImage(image: Element, walk: Walk) {
  const { src } = image.properties;
  if (typeof src !== "string") return;
  const page = walk.options.extensions.changeRequest ?? walk.options.extensions.mediaPage;
  const url = page ? resolveChangeRequestMediaUrl(src, page) : src;
  image.properties.src = windowsPath(url) ?? normalizeUri(url);
  // Sanitizing drops the scheme from `src`.
  if (walk.options.extensions.inert && url.startsWith("attachment:")) {
    image.properties.dataLocalSrc = url;
  }
}

function transformCode(code: Element, parent: Root | Element, walk: Walk) {
  const props = code.properties;
  if (isElement(parent, "pre")) {
    if (props.dataMeta === undefined) return;
    props.dataCodeMeta = props.dataMeta;
    delete props.dataMeta;
  } else if (!walk.inLink) {
    props.dataInlineCode = "";
  }
}

function markTaskItem(
  item: Element,
  list: Root | Element,
  firstBlock: Element | undefined,
  source: string,
) {
  // Tight items put the checkbox directly in `<li>`, loose ones inside its first `<p>`.
  const checkbox = isElement(firstBlock, "p") ? firstBlock.children[0] : item.children[0];
  if (!isElement(checkbox, "input")) return;
  item.properties.className = ["task-list-item"];
  const { checked } = checkbox.properties;
  checkbox.properties = { type: "checkbox", checked, disabled: true };
  // Only the generated checkbox owns the marker, not raw HTML inputs in the same item.
  const start = item.position?.start.offset;
  const marker = start === undefined ? null : taskListMarkerOffset(source, start);
  if (marker !== null) {
    checkbox.position = {
      start: { line: 1, column: marker + 1, offset: marker },
      end: { line: 1, column: marker + 4, offset: marker + 3 },
    };
  }
  if (list.type === "element") list.properties.className = ["contains-task-list"];
}

function transformListItem(item: Element, list: Root | Element, walk: Walk): Walk | null {
  const { id } = item.properties;
  if (typeof id === "string" && id.startsWith("fn-")) {
    item.properties.id = `user-content-${id}`;
  } else {
    const firstBlock = item.children.find(isElementNode);
    if (
      item.children.some(
        (part) => isElementNode(part) && part.properties.dataDirective !== undefined,
      )
    ) {
      walk.looseLists.delete(list);
    }
    const listIsLoose = () => {
      const cached = walk.looseLists.get(list);
      if (cached !== undefined) return cached;
      const loose = isLooseList(list, walk.source);
      walk.looseLists.set(list, loose);
      return loose;
    };
    if (isElement(firstBlock, "pre") && recoverIndentedCode(firstBlock, item, listIsLoose, walk))
      return null;
    markTaskItem(item, list, firstBlock, walk.source);
    if (item.position) breakLines(item, walk.options.breaks);
  }
  return walk;
}

function transformBlockquote(quote: Element, walk: Walk) {
  const paragraph = quote.children.find(isElementNode);
  if (isElement(paragraph, "p")) {
    const leadingSpace =
      isElement(paragraph.children[0], "span") &&
      "dataLeadingWhitespace" in paragraph.children[0].properties
        ? 1
        : 0;
    const first = paragraph.children[leadingSpace];
    const text = first?.type === "text" ? first.value : "";
    const insight = leadingSpace === 0 ? walk.insightMarker?.exec(text) : null;
    const alert = insight || isEscapedAlertQuote(quote) ? null : GITHUB_ALERT_MARKER.exec(text);
    const hardBreak =
      alert !== null &&
      !/[\r\n]$/.test(alert[0]) &&
      isMarkdownHardBreak(paragraph.children[leadingSpace + 1]);
    // An alert marker followed by more inline content on its line is text, as remarkGithubAlerts reads it.
    const match = insight
      ? ([insight[0], "insight"] as const)
      : alert &&
          (hardBreak ||
            (leadingSpace === 0 && (alert[0].endsWith("\n") || paragraph.children.length === 1)))
        ? alert
        : null;
    if (match && first?.type === "text") {
      if (hardBreak) {
        paragraph.children.splice(0, leadingSpace + 2);
        const next = paragraph.children[0];
        if (next?.type === "text") {
          next.value = next.value.replace(/^\r?\n/, "");
          if (next.value === "") paragraph.children.shift();
        }
      } else {
        first.value = first.value.slice(match[0].length);
        if (first.value === "") paragraph.children.shift();
      }
      if (paragraph.children.length === 0) {
        const at = quote.children.indexOf(paragraph);
        const next = quote.children[at + 1];
        // The line ending after it goes too, as remark leaves none for a removed paragraph.
        const blank = next?.type === "text" && next.value.trim() === "" ? 2 : 1;
        quote.children.splice(at, blank);
      }
      quote.properties.dataAlert = match[1]!.toLowerCase();
    }
  }
}

type ElementTransform = (element: Element, parent: Root | Element, walk: Walk) => Walk | null;

const transformHeading: ElementTransform = (heading, _parent, walk) => {
  // An underlined heading can span lines; a raw HTML one keeps its lines as written.
  if (walk.breakHeadings) breakLines(heading, true);
  return walk;
};

/** How each element is prepared: each returns the walk for its children, or null if done. */
const ELEMENT_TRANSFORMS = new Map<string, ElementTransform>([
  [
    "a",
    (anchor, _parent, walk) => {
      transformAnchor(anchor, walk);
      return { ...walk, inLink: true };
    },
  ],
  [
    "code",
    (code, parent, walk) => {
      transformCode(code, parent, walk);
      return { ...walk, inCode: true };
    },
  ],
  ["pre", (_pre, _parent, walk) => ({ ...walk, inCode: true })],
  ["li", transformListItem],
  ["h1", transformHeading],
  ["h2", transformHeading],
  [
    "ol",
    (list, _parent, walk) => {
      if (walk.options.extensions.userMessage) keepListNumbers(list, walk.source);
      return walk;
    },
  ],
  [
    "p",
    (paragraph, _parent, walk) => {
      // Words writes a Markdown paragraph bare; raw HTML with attributes keeps its line endings.
      if (Object.keys(paragraph.properties).length === 0)
        breakLines(paragraph, walk.options.breaks);
      return walk;
    },
  ],
  [
    "section",
    (section, _parent, walk) => {
      transformFootnotesSection(section);
      return walk;
    },
  ],
  [
    "img",
    (image, _parent, walk) => {
      transformImage(image, walk);
      return walk;
    },
  ],
  [
    "blockquote",
    (quote, _parent, walk) => {
      transformBlockquote(quote, walk);
      return walk;
    },
  ],
]);

/** Prepare the element and return the walk for its children, or null if already transformed. */
function transformElement(child: Element, parent: Root | Element, walk: Walk): Walk | null {
  const transformTag = ELEMENT_TRANSFORMS.get(child.tagName);
  return transformTag ? transformTag(child, parent, walk) : walk;
}

// Copy untouched runs only when the next expansion arrives, so intervening edits stay visible.
function expandChildren(children: ElementContent[]) {
  const output: ElementContent[] = [];
  let next = 0;
  function copyUntil(end: number) {
    while (next < end) output.push(children[next++]!);
  }
  return {
    replace(index: number, parts: ElementContent[]) {
      copyUntil(index);
      next = index + 1;
      for (const part of parts) output.push(part);
    },
    finish() {
      copyUntil(children.length);
      return output;
    },
  };
}

/** Transforms the child at `index` and returns the index of the next child to transform. */
function transformChild(node: Root | Element, index: number, walk: Walk): number {
  const children = node.children as ElementContent[];
  const child = children[index]!;
  if (child.type !== "element") return index + 1;
  // Words gives what it generates a source position; raw HTML that copies its attributes has none.
  if (child.properties.dataDirective !== undefined && child.position) {
    // What the directive became is transformed in turn.
    children[index] = codexDirective(child, walk);
    return index;
  }
  if (child.tagName === "svg") {
    children[index] = mathPlaceholder(child, walk);
  } else {
    const childWalk = transformElement(child, node, walk);
    if (childWalk) transform(child, childWalk);
  }
  return index + 1;
}

function transform(node: Root | Element, walk: Walk) {
  const children = node.children as ElementContent[];
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let index = 0; index < children.length;) {
    const child = children[index]!;
    if (child.type !== "text") {
      index = transformChild(node, index, walk);
      continue;
    }
    const parts = transformText(child, walk);
    if (parts?.length === 1) children[index] = parts[0]!;
    else if (parts) (expanded ??= expandChildren(children)).replace(index, parts);
    index++;
  }
  if (expanded) node.children = expanded.finish();
}

/** A line starts after `before`: the paragraph's start, a line ending or a `<br>`. */
function lineStartsAfter(before: ElementContent | undefined): boolean {
  if (before === undefined) return true;
  if (before.type === "text") return /\n[ \t]*$/.test(before.value);
  return isElement(before, "br");
}

/** A line ends before `after`: the paragraph's end or a line ending. */
function lineEndsBefore(after: ElementContent | undefined): boolean {
  if (after === undefined) return true;
  return after.type === "text" && /^[ \t]*\n/.test(after.value);
}

/** A Markdown image alone on its line: nothing but a line ending (or the paragraph's edge) around it. */
function imageOwnsLine(items: ElementContent[], at: number): boolean {
  if (!isMarkdownImage(items[at])) return false;
  return lineStartsAfter(items[at - 1]) && lineEndsBefore(items[at + 1]);
}

const isBlockElement = (node: ElementContent | undefined) =>
  node?.type === "element" && CLOSES_PARAGRAPH.has(node.tagName);

/** Where the images that end a paragraph after its text start: a caption, then its screenshots. */
function trailingImagesStart(items: ElementContent[]): number | undefined {
  let start: number | undefined;
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at]!;
    if (isMarkdownImage(item)) start = at;
    else if (!isElement(item, "br") && !(item.type === "text" && !item.value.trim())) return start;
  }
  return undefined;
}

/** A line already ends after `node`: it is a `<br>`, kept indentation, or text ending a line. */
function endsLine(node: ElementContent): boolean {
  if (node.type === "text") return /\n[ \t]*$/.test(node.value);
  if (node.type !== "element") return false;
  return (
    node.tagName === "br" || (node.tagName === "span" && "dataLeadingWhitespace" in node.properties)
  );
}

/** Trailing images start their own line in paragraphs and list items. */
function startTrailingImageLine(paragraph: Element): ElementContent | undefined {
  if (paragraph.tagName !== "p" && paragraph.tagName !== "li") return;
  const items = paragraph.children;
  const trailing = trailingImagesStart(items);
  if (trailing === undefined) return;
  const image = items[trailing];
  const before = items[trailing - 1];
  if (!before || endsLine(before)) return image;
  items.splice(trailing, 0, BREAK, { type: "text", value: "\n" });
  if (before.type === "text") {
    before.value = before.value.replace(/[ \t]+$/, "");
    if (!before.value) items.splice(trailing - 1, 1);
  }
  return image;
}

/** What surrounds a text node's line endings, which decides where they break. */
interface LineEdges {
  readonly breaks: boolean;
  readonly afterHardBreak: boolean;
  readonly afterImage: boolean;
  readonly beforeImage: boolean;
  readonly afterBlock: boolean;
  readonly beforeBlock: boolean;
}

function lineEdges(
  paragraph: Element,
  at: number,
  trailingImage: ElementContent | undefined,
  breaks: boolean,
): LineEdges {
  const items = paragraph.children;
  const inItem = paragraph.tagName === "li";
  return {
    breaks,
    afterHardBreak: isElement(items[at - 1], "br"),
    afterImage: imageOwnsLine(items, at - 1),
    beforeImage:
      imageOwnsLine(items, at + 1) ||
      (trailingImage !== undefined && items[at + 1] === trailingImage),
    afterBlock: isBlockElement(items[at - 1]) || (at === 0 && inItem),
    beforeBlock: isBlockElement(items[at + 1]) || (at === items.length - 1 && inItem),
  };
}

function* lineEndingsWithin(value: string, start: number, end: number) {
  for (
    let at = value.indexOf("\n", start);
    at !== -1 && at < end;
    at = value.indexOf("\n", at + 1)
  ) {
    yield at;
  }
}

/** Which line endings get a `<br>` in a text node that contains at least one newline. */
function lineBreakOffsets(value: string, edges: LineEdges): Iterable<number> {
  const first = value.indexOf("\n");
  const last = value.lastIndexOf("\n");
  // Hard breaks and structural line endings stay as they are, even next to an image.
  const startsAtBlock = first === 0 && edges.afterBlock;
  const endsAtBlock = last === value.length - 1 && edges.beforeBlock;
  const start = first === 0 && (edges.afterHardBreak || startsAtBlock) ? first + 1 : first;
  const end = endsAtBlock ? last : last + 1;
  if (edges.breaks) return lineEndingsWithin(value, start, end);

  const imageEndings = new Set<number>();
  if (edges.afterImage) imageEndings.add(first);
  if (edges.beforeImage) imageEndings.add(last);
  return [...imageEndings].filter((at) => at >= start && at < end);
}

/** Text with a `<br>` before each line ending that breaks, joined as remark's text nodes are. */
function splitLineEndings(value: string, edges: LineEdges): ElementContent[] {
  const parts: ElementContent[] = [];
  let from = 0;
  for (const at of lineBreakOffsets(value, edges)) {
    if (at > from) {
      parts.push({ type: "text", value: value.slice(from, at).replace(/[ \t]+$/, "") });
    }
    parts.push(BREAK);
    from = at;
  }
  parts.push({ type: "text", value: value.slice(from) });
  return parts;
}

/** An inline element whose own line endings break under `breaks`; code keeps its line endings. */
function breaksWithin(item: ElementContent): item is Element {
  if (item.type !== "element") return false;
  return item.tagName !== "code" && !CLOSES_PARAGRAPH.has(item.tagName);
}

/**
 * remark-breaks puts a `<br>` before every soft line ending, and remarkBreakAroundImageLines
 * before those next to a Markdown image. Both keep the line ending after it.
 */
function breakLines(paragraph: Element, breaks: boolean) {
  const items = paragraph.children;
  const trailingImage = startTrailingImageLine(paragraph);
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let at = 0; at < items.length; at++) {
    const item = items[at]!;
    if (breaks && breaksWithin(item)) breakLines(item, breaks);
    if (item.type !== "text" || !item.value.includes("\n")) continue;
    const parts = splitLineEndings(item.value, lineEdges(paragraph, at, trailingImage, breaks));
    if (parts.length === 1) items[at] = parts[0]!;
    else (expanded ??= expandChildren(items)).replace(at, parts);
  }
  if (expanded) paragraph.children = expanded.finish();
}

/**
 * The wrapper copying reads (markdownClipboard's MATH_SELECTOR): the formula's TeX, as the source
 * Words drew it from, so copying any part of a formula copies the whole of it.
 */
// A formula wider than its block scrolls, with room for the glyphs that reach past its box; in a
// table it keeps its width and the table scrolls.
const MATH_SCROLL = [
  "max-w-full",
  "overflow-x-auto",
  "overflow-y-hidden",
  "py-0.75",
  "in-[.chat-markdown-table-container]:max-w-none",
  "in-[.chat-markdown-table-container]:overflow-visible",
];

const THREAD_FIND_MATH_SEGMENT_SEPARATOR = "\u001e";
const MATH_SEARCH_MARKDOWN_SYNTAX = /[\\*_~&<`[\]!@:|\r\n]|www\./i;
// Non-CJK Unicode Po punctuation keeps CommonMark/GFM/CJK flanking identical to `$`, `\`, `)`, `]`.
const MATH_MARKER_BOUND = "\u205c";
const MATH_MARKER_OPEN = "\u205d";
const MATH_MARKER_CLOSE = "\u205e";
const MATH_MARKER_DIGITS = ["\u2058", "\u2059", "\u205a", "\u205b"] as const;

function encodeMathMarker(fence: string, kind: string, index: number): string {
  let digits = "";
  let value = index;
  do {
    digits = MATH_MARKER_DIGITS[value % 4]! + digits;
    value = Math.floor(value / 4);
  } while (value > 0);
  return `${fence}${kind}${digits}${fence}`;
}

function decodeMathMarkerIndex(digits: string): number {
  let value = 0;
  for (let index = 0; index < digits.length; index++) {
    value = value * 4 + (digits.charCodeAt(index) - 0x2058);
  }
  return value;
}

interface MathSearchTarget {
  readonly entry: { searchText: string };
  readonly start: number;
  readonly end: number;
  readonly raw: string;
}

/** Search text normalized as ordinary Markdown without math, matching `threadFindText.ts`. */
function populateMathSearchText(walk: Walk): void {
  const targets: MathSearchTarget[] = [];
  let needsParse = false;
  for (const entry of walk.mathEntries) {
    const tex = String(entry.svg.properties.ariaLabel ?? "").trim();
    const start = entry.svg.position?.start.offset;
    const end = entry.svg.position?.end.offset;
    if (start === undefined || end === undefined || start >= end) {
      entry.searchText = tex;
      continue;
    }
    const raw = walk.source.slice(start, end);
    if (/^(?:`{3,}|~{3,})/.test(raw)) {
      entry.searchText = tex;
      continue;
    }
    entry.searchText = raw;
    if (MATH_SEARCH_MARKDOWN_SYNTAX.test(raw)) needsParse = true;
    targets.push({ entry, start, end, raw });
  }
  if (!needsParse || !walk.options.mathSearch) return;
  normalizeMathSearchText(targets, walk);
}

const SVG_POSITION = /<svg [^>]*?data-sourcepos="(\d+)-(\d+)"/g;

/** Search text for all of a file's math at once, by `positionKey`: it takes a parse of the file. */
function documentMathSearchTexts(
  html: string,
  walk: Walk,
  offsetOf: (byte: number) => number,
): ReadonlyMap<string, string> {
  const targets = new Map<string, MathSearchTarget>();
  for (const match of html.matchAll(SVG_POSITION)) {
    const start = offsetOf(Number(match[1]));
    const end = offsetOf(Number(match[2]));
    const raw = walk.source.slice(start, end);
    if (raw && !/^(?:`{3,}|~{3,})/.test(raw)) {
      targets.set(`svg:${start}-${end}`, { entry: { searchText: raw }, start, end, raw });
    }
  }
  if ([...targets.values()].some(({ raw }) => MATH_SEARCH_MARKDOWN_SYNTAX.test(raw))) {
    normalizeMathSearchText([...targets.values()], walk);
  }
  return new Map([...targets].map(([key, { entry }]) => [key, entry.searchText]));
}

function normalizeMathSearchText(targets: MathSearchTarget[], walk: Walk): void {
  targets.sort((left, right) => left.start - right.start);
  const disjoint: MathSearchTarget[] = [];
  let prevEnd = 0;
  for (const target of targets) {
    if (target.start < prevEnd) continue;
    disjoint.push(target);
    prevEnd = target.end;
  }

  let fence = MATH_MARKER_BOUND;
  while (walk.source.includes(fence)) fence += MATH_MARKER_BOUND;

  let marked = "";
  let cursor = 0;
  for (let index = 0; index < disjoint.length; index++) {
    const target = disjoint[index]!;
    marked += walk.source.slice(cursor, target.start);
    marked += encodeMathMarker(fence, MATH_MARKER_OPEN, index);
    marked += target.raw;
    marked += encodeMathMarker(fence, MATH_MARKER_CLOSE, index);
    cursor = target.end;
  }
  marked += walk.source.slice(cursor);

  const plain = sanitizeChatHast(
    tokenize(
      decoder.decode(
        renderToHtml(marked, {
          ...walk.renderOptions,
          math: false,
          texDelimiters: false,
          leadingWhitespace: false,
        }),
      ),
      () => 0,
    ).root,
  );

  const markerRe = new RegExp(`${fence}([\u205d\u205e])([\u2058-\u205b]+)${fence}`, "g");
  const results: Array<string | undefined> = Array.from({ length: disjoint.length });
  const sawOpen = new Uint8Array(disjoint.length);
  const sawClose = new Uint8Array(disjoint.length);
  const breaks = walk.options.breaks;
  let active = -1;
  let segments: string[] = [];
  let text = "";
  let crossedBlock = false;

  const resetActive = () => {
    active = -1;
    segments = [];
    text = "";
    crossedBlock = false;
  };
  const flushActive = () => {
    if (active < 0) return;
    crossedBlock = true;
    if (text.trim()) segments.push(text);
    text = "";
  };
  const appendText = (chunk: string, inPre: boolean) => {
    if (active < 0 || chunk.length === 0) return;
    if (inPre) {
      text += chunk;
    } else if (breaks && /[\r\n]/.test(chunk)) {
      const [first, ...rest] = chunk.split(/\r\n|\r|\n/);
      text += first!;
      for (const line of rest) {
        flushActive();
        text = ` ${line}`;
      }
    } else {
      text += chunk.replace(/\r\n|\r|\n/g, " ");
    }
  };

  const visit = (current: Root | Root["children"][number], inPre: boolean) => {
    if (current.type === "text") {
      const value = current.value;
      if (!value.includes(fence)) {
        appendText(value, inPre);
        return;
      }
      markerRe.lastIndex = 0;
      let offset = 0;
      for (const match of value.matchAll(markerRe)) {
        const matchIndex = match.index;
        if (matchIndex > offset) appendText(value.slice(offset, matchIndex), inPre);
        const idx = decodeMathMarkerIndex(match[2]!);
        if (idx < disjoint.length) {
          if (match[1] === MATH_MARKER_OPEN) {
            sawOpen[idx] = 1;
            resetActive();
            active = idx;
          } else {
            sawClose[idx] = 1;
            if (active === idx) {
              if (crossedBlock ? text.trim() : text.length > 0) segments.push(text);
              results[idx] = segments.join(THREAD_FIND_MATH_SEGMENT_SEPARATOR);
            }
            resetActive();
          }
        }
        offset = matchIndex + match[0].length;
      }
      if (offset < value.length) appendText(value.slice(offset), inPre);
      return;
    }
    if (current.type !== "element") return;
    const className = current.properties.className;
    if (Array.isArray(className) && className.includes("sr-only")) return;
    const block = THREAD_FIND_BLOCK_TAGS.has(current.tagName);
    if (block) flushActive();
    const outer = active;
    for (const child of current.children) visit(child, inPre || current.tagName === "pre");
    if (block) flushActive();
    // An unescaped pipe splits cells, and a row drops extra cells, closing marker included.
    if (current.tagName === "tr" && active >= 0 && active !== outer) {
      results[active] = segments.join(THREAD_FIND_MATH_SEGMENT_SEPARATOR);
      resetActive();
    }
  };

  for (const child of plain.children) visit(child, false);

  for (let index = 0; index < disjoint.length; index++) {
    const result = results[index];
    const target = disjoint[index]!;
    if (result !== undefined) {
      target.entry.searchText = result;
    } else if (!sawOpen[index] && !sawClose[index]) {
      target.entry.searchText = "";
    }
  }
}

function mathWrapper(svg: Element, searchText?: string): Element {
  const tex = String(svg.properties.ariaLabel ?? "").trim();
  const display = /display:\s*block/.test(String(svg.properties.style ?? ""));
  // Read aloud tints the formula whose words it is saying by this markdown range.
  const source = svg.position && {
    dataMathStart: svg.position.start.offset,
    dataMathEnd: svg.position.end.offset,
  };
  return {
    type: "element",
    tagName: "span",
    properties: {
      ...source,
      dataThreadFindMath: searchText ?? tex,
      // An inherited rtl direction misplaces and clips the SVG's glyphs.
      dir: "ltr",
      ...(display
        ? {
            className: ["chat-markdown-math-display", "block", "px-0.5", ...MATH_SCROLL],
            dataMarkdownMath: "display",
            dataMarkdownCopy: `\\[\n${tex}\n\\]\n\n`,
          }
        : {
            className: ["inline-block", "align-middle", "px-[0.25em]", ...MATH_SCROLL],
            dataMarkdownMath: "inline",
            dataMarkdownCopy: `\\(${tex}\\)`,
          }),
    },
    children: [svg],
  };
}

function restoreMath(node: Root | Element, math: Map<string, StashedMath>) {
  const children = node.children as ElementContent[];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "element") continue;
    const id = child.properties.id;
    const entry = typeof id === "string" ? math.get(id.replace(/^user-content-/, "")) : undefined;
    if (entry) children[index] = mathWrapper(entry.svg, entry.searchText);
    else restoreMath(child, math);
  }
}

const addHeadingIds = rehypeHeadingIds();
const addTextDirection = rehypeTextDirection();
const preserveImageSourceMeta = rehypePreserveImageSourceMeta();
const normalizeLocalFileLinks = rehypeNormalizeLocalFileLinks();
const groupChipPunctuation = rehypeChipPunctuation();

const INSIGHT_OPENING = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSING = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;

interface InsightSource {
  readonly source: string;
  readonly tree: Root;
  readonly marker: RegExp;
  /** The offset in the message for an offset in `source`. */
  readonly toOriginal: (offset: number) => number;
}

type SourceRange = readonly [start: number, end: number];

/** The source ranges of the code blocks in `tree`. */
function codeRanges(tree: Root): SourceRange[] {
  const ranges: SourceRange[] = [];
  walkElements(tree, (element) => {
    if (element.tagName !== "pre" || !element.position) return true;
    ranges.push([element.position.start.offset!, element.position.end.offset!]);
    return false;
  });
  return ranges;
}

/** A line's offset in the message and in the rewritten source, and how much longer it got. */
interface LineOffset {
  readonly original: number;
  readonly source: number;
  readonly length: number;
  readonly delta: number;
}

/** What every pass of insightSource shares. */
interface InsightPass {
  readonly code: readonly SourceRange[];
  readonly nonce: string;
  readonly anywhere: RegExp;
  /** Openings an earlier pass found opened no quote, which later passes leave as text. */
  readonly skipped: Set<number>;
}

const lineText = (line: string) => line.replace(/[\r\n]+$/u, "");

/** The text of the blockquote's first paragraph, when it starts with text. */
function quoteFirstText(node: Element): Text | undefined {
  const paragraph = node.tagName === "blockquote" ? node.children.find(isElementNode) : undefined;
  const first = isElement(paragraph, "p") ? paragraph.children[0] : undefined;
  return first?.type === "text" ? first : undefined;
}

/** Each insight marker in `tree`'s text, and whether it starts a quote's first paragraph. */
function insightMarkers(
  tree: Root,
  anywhere: RegExp,
): Array<{ line: number; opensQuote: boolean }> {
  const markers: Array<{ line: number; opensQuote: boolean }> = [];
  const visit = (node: Root | Element, quoteStart: Text | undefined) => {
    for (const child of node.children) {
      if (child.type === "text") {
        for (const found of child.value.matchAll(anywhere)) {
          markers.push({
            line: Number(found[1]),
            opensQuote: child === quoteStart && found.index === 0,
          });
        }
      } else if (child.type === "element") visit(child, quoteFirstText(child) ?? quoteStart);
    }
  };
  visit(tree, undefined);
  return markers;
}

/** One pass that rewrites each insight block as a quote opening with its line's numbered marker. */
class InsightQuoting {
  readonly offsets: LineOffset[] = [];
  /** The lines that opened an insight. */
  readonly opened = new Set<number>();
  readonly #pass: InsightPass;
  readonly #isCode: (offset: number) => boolean;
  #original = 0;
  #rewritten = 0;
  #indent: string | undefined;

  constructor(pass: InsightPass) {
    this.#pass = pass;
    this.#isCode = ascendingRangeLookup(pass.code);
  }

  quote(lines: readonly string[]): string {
    return lines.map((line, lineIndex) => this.#line(line, lineIndex)).join("");
  }

  /** Skips each opening that started no quote in `tree`; true when one is newly skipped. */
  skipUnopened(tree: Root): boolean {
    const unopened = new Set(this.opened);
    let stranded = false;
    for (const { line, opensQuote } of insightMarkers(tree, this.#pass.anywhere)) {
      if (opensQuote) unopened.delete(line);
      else {
        this.#pass.skipped.add(line);
        stranded = true;
      }
    }
    // A marker the parser dropped, as in an HTML comment, opened no quote.
    for (const line of unopened) this.#pass.skipped.add(line);
    return stranded || unopened.size > 0;
  }

  #line(line: string, lineIndex: number): string {
    const inCode = this.#isCode(this.#original);
    const output =
      this.#indent === undefined
        ? this.#opening(line, lineIndex, inCode)
        : this.#inside(line, inCode);
    this.offsets.push({
      original: this.#original,
      source: this.#rewritten,
      length: line.length,
      delta: output.length - line.length,
    });
    this.#original += line.length;
    this.#rewritten += output.length;
    return output;
  }

  #opening(line: string, lineIndex: number, inCode: boolean): string {
    if (inCode || this.#pass.skipped.has(lineIndex)) return line;
    const value = lineText(line);
    const opening = INSIGHT_OPENING.exec(lineIndex === 0 ? value.replace(/^﻿/u, "") : value);
    if (!opening) return line;
    this.#indent = opening[1] ?? "";
    this.opened.add(lineIndex);
    return `> [!T3-INSIGHT-${this.#pass.nonce}-${lineIndex}]${line.slice(value.length)}`;
  }

  #inside(line: string, inCode: boolean): string {
    const value = lineText(line);
    if (inCode || INSIGHT_CLOSING.exec(value)?.[1] !== this.#indent) return `> ${line}`;
    this.#indent = undefined;
    return line.slice(value.length);
  }
}

/** The offset in the message for `offset` in the rewritten source. */
function originalOffset(offsets: readonly LineOffset[], offset: number): number {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (offsets[mid]!.source <= offset) low = mid;
    else high = mid - 1;
  }
  const line = offsets[low]!;
  return line.original + Math.min(Math.max(offset - line.source - line.delta, 0), line.length);
}

/**
 * remarkAssistantInsights: a `★ Insight ───` line opens a quoted insight block, which a `───` line
 * at the same indentation closes; the end of the text closes one that never does. Lines in code
 * neither open nor close one, and an opening Words does not read as a quote's first line, as in
 * an HTML block or a quote's lazy line, stays text.
 */
function insightSource(text: string, options: RenderOptions): InsightSource | null {
  if (!text.includes("★ Insight")) return null;
  const nonce = Math.random().toString(36).slice(2);
  const pass: InsightPass = {
    code: codeRanges(parse(text, options)).sort((left, right) => left[0] - right[0]),
    nonce,
    anywhere: new RegExp(String.raw`\[!T3-INSIGHT-${nonce}-(\d+)\]`, "g"),
    skipped: new Set(),
  };
  const marker = new RegExp(String.raw`^\[!T3-INSIGHT-${nonce}-(\d+)\](?:\r?\n)?`);
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/u);
  for (;;) {
    const quoting = new InsightQuoting(pass);
    const source = quoting.quote(lines);
    if (quoting.opened.size === 0) return null;
    const tree = parse(source, options);
    if (quoting.skipUnopened(tree)) continue;
    return {
      source,
      tree,
      marker,
      toOriginal: (offset) => originalOffset(quoting.offsets, offset),
    };
  }
}

/** Positions that point into an insight's rewritten source, moved back into the message. */
function restorePositions(node: Root | Element, toOriginal: (offset: number) => number) {
  walkElements(node, (element) => {
    if (!element.position) return true;
    const start = toOriginal(element.position.start.offset!);
    const end = toOriginal(element.position.end.offset!);
    element.position = {
      start: { line: 1, column: start + 1, offset: start },
      end: { line: 1, column: end + 1, offset: end },
    };
    return true;
  });
}

const PREVIEW_SEPARATED = new Set([
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
]);

const isFootnoteMarkup = (node: Element) =>
  node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined;

/** One line has no room for display math, which a preview shows inline. */
function inlinePreviewMath(wrapper: Element): Element {
  const svg = wrapper.children[0];
  if (wrapper.properties.dataMarkdownMath !== "display" || svg?.type !== "element") return wrapper;
  const searchText = wrapper.properties.dataThreadFindMath;
  return mathWrapper(
    {
      ...svg,
      properties: {
        ...svg.properties,
        style: "display:inline;vertical-align:middle;overflow:visible",
      },
    },
    typeof searchText === "string" ? searchText : undefined,
  );
}

/** A preview shows an image as its alt text and a `<br>` as a space. */
function previewLeafText(node: Element): string | undefined {
  if (node.tagName === "img") return String(node.properties.alt ?? "");
  if (node.tagName === "br") return " ";
  return undefined;
}

/** remarkThoughtPreview: the message as one line of text, keeping math, cut at `maxLength`. */
function flattenPreview(tree: Root, preview: NonNullable<MarkdownExtensions["preview"]>): Root {
  const children: ElementContent[] = [];
  let remaining = preview.maxLength;
  let fragments: string[] = [];
  const flush = () => {
    if (fragments.length === 0) return;
    children.push({ type: "text", value: fragments.join("").replace(/\s+/g, " ") });
    fragments = [];
  };
  const take = (value: string) => {
    const text = value.slice(0, remaining);
    remaining = text.length < value.length ? 0 : remaining - text.length;
    // A cut must not leave half a surrogate pair.
    return text.replace(/[\uD800-\uDBFF]$/, "");
  };
  const visit = (node: Root | ElementContent) => {
    if (remaining === 0) return;
    if (node.type === "text") {
      fragments.push(take(node.value));
      return;
    }
    if (node.type === "root") {
      visitChildren(node.children as ElementContent[], true);
      return;
    }
    if (node.type !== "element" || isFootnoteMarkup(node)) return;
    if (node.properties.dataMarkdownMath !== undefined) {
      flush();
      children.push(inlinePreviewMath(node));
      return;
    }
    const leaf = previewLeafText(node);
    if (leaf !== undefined) fragments.push(take(leaf));
    else visitChildren(node.children, PREVIEW_SEPARATED.has(node.tagName));
  };
  const visitChildren = (nodes: ElementContent[], separates: boolean) => {
    let first = true;
    for (const child of nodes) {
      if (remaining === 0) break;
      if (child.type === "text" && child.value.trim() === "" && separates) continue;
      if (!first && separates) fragments.push(take(" "));
      first = false;
      visit(child);
    }
  };
  visit(tree);
  flush();
  const head = children[0];
  const tail = children.at(-1);
  if (head?.type === "text") head.value = head.value.trimStart();
  if (tail?.type === "text") tail.value = tail.value.trimEnd();
  const visible = children.some((child) => child.type !== "text" || child.value);
  return {
    type: "root",
    children: visible ? children : [{ type: "text", value: preview.fallback }],
  };
}

/** The text an inert message shows for an image or inline code, or null for other elements. */
function inertText(element: Element): Text | null {
  if (element.tagName === "img") {
    if (String(element.properties.dataLocalSrc ?? "").startsWith("attachment:")) return null;
    return { type: "text", value: String(element.properties.alt ?? "") };
  }
  if (element.tagName === "code" && element.properties.dataInlineCode !== undefined) {
    return { type: "text", value: textOf(element) };
  }
  return null;
}

function showMermaidAsText(element: Element) {
  if (element.tagName !== "code") return;
  if (String(element.properties.className ?? "").includes("language-mermaid")) {
    element.properties.className = ["language-text"];
  }
}

/** A notebook keeps images saved in the file. Other images, links and inline code become text. */
function makeInert(node: Root | Element) {
  const children = node.children as ElementContent[];
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "element") continue;
    if (child.tagName === "a") {
      makeInert(child);
      if (child.children.length === 1) children[index] = child.children[0]!;
      else (expanded ??= expandChildren(children)).replace(index, child.children);
      continue;
    }
    const text = inertText(child);
    if (text) {
      children[index] = text;
      continue;
    }
    showMermaidAsText(child);
    makeInert(child);
  }
  if (expanded) node.children = expanded.finish();
}

function isFootnotesSection(node: Root["children"][number]): boolean {
  return (
    node.type === "element" &&
    node.tagName === "section" &&
    node.properties.dataFootnotes !== undefined
  );
}

function isFootnoteSeedParagraph(node: Root["children"][number]): boolean {
  if (node.type !== "element" || node.tagName !== "p") return false;
  let hasRef = false;
  for (const child of node.children) {
    if (child.type === "text") {
      if (child.value.trim() !== "") return false;
      continue;
    }
    if (
      child.type === "element" &&
      child.tagName === "sup" &&
      child.children.length === 1 &&
      child.children[0]?.type === "element" &&
      child.children[0].tagName === "a" &&
      child.children[0].properties.dataFootnoteRef !== undefined
    ) {
      hasRef = true;
      continue;
    }
    return false;
  }
  return hasRef;
}

function applyFootnoteMode(hast: Root, mode: NonNullable<MarkdownExtensions["footnotes"]>) {
  if (mode === "only") {
    hast.children = hast.children.filter(isFootnotesSection);
    return;
  }
  let droppedSeed = mode !== "omit-seeded";
  const kept: Root["children"] = [];
  for (const child of hast.children) {
    if (isFootnotesSection(child)) continue;
    if (!droppedSeed && isFootnoteSeedParagraph(child)) {
      droppedSeed = true;
      continue;
    }
    if (kept.length === 0 && child.type === "text" && child.value.trim() === "") continue;
    kept.push(child);
  }
  while (kept.length > 0) {
    const tail = kept.at(-1);
    if (tail?.type === "text" && tail.value.trim() === "") kept.pop();
    else break;
  }
  hast.children = kept;
}

/** ChatMarkdown's sanitized hast for `text`, rendered by Words. */
function wordsOptions(options: WordsHastOptions): RenderOptions {
  const { extensions } = options;
  const math = options.math && !extensions.userMessage;
  return {
    math,
    // llm-math's `\(…\)` and `\[…\]`, which agents write as often as `$`. Forges read them as
    // escaped brackets, so change request bodies keep them as text.
    texDelimiters: math && !extensions.changeRequest,
    autolinkBoundaries: true,
    // CommonMark's flanking rules leave `**文本。**后续` unclosed; this lets CJK emphasis close.
    cjk: true,
    singleTilde: !extensions.userMessage,
    leadingWhitespace: extensions.leadingWhitespace === true,
    windowsPaths: true,
    codeMeta: true,
    directives: CODEX_DIRECTIVES,
    // Previews and inert Markdown drop raw HTML, as their remark plugins dropped html nodes.
    ...(extensions.preview?.html === "text"
      ? { escapeHtml: true }
      : extensions.preview || extensions.inert
        ? { skipHtml: true }
        : { escapeHtml: options.escapeHtml }),
  };
}

/** Makes the state for one `transform`. Those for parts of a file share what reads all of it. */
function walks(
  source: string,
  options: WordsHastOptions,
  renderOptions: RenderOptions,
  insightMarker: RegExp | null = null,
): () => Walk {
  const { leadingWhitespace } = options.extensions;
  let documentDefinitions: string[] | undefined;
  const breakHeadings = options.breaks && !hasRawHeading(source, renderOptions);
  return () => ({
    inCode: false,
    looseLists: new WeakMap(),
    inLink: false,
    definitions: (markdown) =>
      [
        ...markdownReferenceDefinitions(markdown),
        ...(documentDefinitions ??= markdownReferenceDefinitions(source)),
      ]
        .map((definition) => `${definition}\n\n`)
        .join(""),
    render: (markdown, indent) =>
      parse(markdown, {
        ...renderOptions,
        leadingWhitespace: leadingWhitespace === true && { indent },
      }),
    source,
    options,
    renderOptions,
    mathEnabled: renderOptions.math === true,
    math: new Map(),
    mathEntries: [],
    mathKey: `t3-math-${Math.random().toString(36).slice(2)}`,
    insightMarker,
    breakHeadings,
  });
}

/** Words' hast with the chat's additions, sanitized. Its math waits for `restoreMath`. */
function chatHast(tree: Root, walk: Walk): Root {
  transform(tree, walk);
  if (walk.mathEntries.length > 0) populateMathSearchText(walk);
  preserveImageSourceMeta(tree as never);
  normalizeLocalFileLinks(tree as never);
  return sanitizeChatHast(tree);
}

export function wordsHast(markdown: string, options: WordsHastOptions): Root {
  const { extensions } = options;
  const text = options.questions === true ? blankCodexQuestionFences(markdown) : markdown;
  const renderOptions = wordsOptions(options);
  const insights = options.insights ? insightSource(text, renderOptions) : null;
  const source = insights?.source ?? text;
  const walk = walks(source, options, renderOptions, insights?.marker)();
  const hast = chatHast(insights?.tree ?? parse(source, renderOptions), walk);
  if (insights) {
    restorePositions(hast, insights.toOriginal);
    // Stashed math sits outside the tree, and its wrapper copies the offsets when restored.
    restorePositions(
      { type: "root", children: [...walk.math.values()].map((entry) => entry.svg) },
      insights.toOriginal,
    );
  }
  if (walk.math.size > 0) restoreMath(hast, walk.math);
  if (extensions.footnotes) applyFootnoteMode(hast, extensions.footnotes);
  if (extensions.inert) makeInert(hast);
  if (extensions.preview) return flattenPreview(hast, extensions.preview);
  addHeadingIds(hast);
  addTextDirection(hast as never);
  groupChipPunctuation(hast as never);
  return hast;
}

export interface WordsBlocks {
  /** The file's top-level blocks. One without a `tagName` stands for the whole file. */
  readonly blocks: ReadonlyArray<Omit<HtmlBlock, "tagName"> & { readonly tagName?: string }>;
  /** Blocks `first` up to `last` as `wordsHast` gives them for the whole file. */
  readonly hast: (first: number, last: number, mathSearch?: boolean) => Root;
  /** The ids in those blocks when headings have them all, which is quicker to tell than `hast`. */
  readonly headingIds: (first: number, last: number) => readonly string[] | null;
}

/**
 * A file's Markdown for a list that shows a few blocks at a time. Words reads the whole file, so
 * references and footnotes resolve, but making hast of its HTML takes over ten times as long, so
 * that waits until blocks are asked for.
 */
export function wordsBlocks(markdown: string, math: boolean): WordsBlocks {
  const options: WordsHastOptions = {
    math,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: {},
  };
  const source = markdownHtml(markdown, wordsOptions(options));
  const renders = new Map<
    ((markdown: string) => string) | undefined,
    { readonly html: string; readonly blocks: readonly HtmlBlock[] }
  >();
  const render = (respell?: (markdown: string) => string) => {
    let result = renders.get(respell);
    if (!result) {
      const html = source.render(respell);
      const blocks = htmlBlocks(html, (start) => {
        const { root, end } = tokenize(html, () => 0, undefined, start);
        return { end, size: hastSize(root) };
      });
      result = { html, blocks };
      renders.set(respell, result);
    }
    return result;
  };
  const part = (first: number, last: number, respell?: (markdown: string) => string) => {
    const { html, blocks } = render(respell);
    return html.slice(first === 0 ? 0 : blocks[first]?.start, blocks[last]?.start);
  };
  // Telling Words' positions from copied ones compares renders whose blocks differ.
  const isWhole = source.copiesPositions || render().blocks.length === 0;
  const parseRange = (first: number, last: number) =>
    parseHtml(
      isWhole ? source : { ...source, render: (respell) => part(first, last, respell) },
      (html) => html,
    );
  const nextWalk = walks(markdown, options, source.options);
  let searchTexts: ReadonlyMap<string, string> | undefined;
  const contentOf = (first: number, last: number, mathSearch: boolean) => {
    const walk = nextWalk();
    const hast = chatHast(parseRange(first, last), walk);
    if (walk.math.size === 0) return hast;
    if (mathSearch) {
      searchTexts ??= documentMathSearchTexts(render().html, walk, source.offsetOf);
      for (const entry of walk.mathEntries) {
        entry.searchText = searchTexts.get(positionKey(entry.svg)) ?? entry.searchText;
      }
    }
    restoreMath(hast, walk.math);
    return hast;
  };

  // A repeated heading's id counts those before it, so they are read once the blocks after are.
  const headingIds = createHeadingIds();
  const idsByBlock = new Map<number, ReadonlyArray<string | undefined>>();
  let idsUpTo = 0;
  let isReserved = false;
  const readIdsUpTo = (block: number) => {
    if (!isReserved) {
      isReserved = true;
      // Words' own footnote ids get two prefixes, so no heading's id meets one.
      if (HAS_ID.test(markdown)) {
        const { blocks } = render();
        for (let index = 0; index < blocks.length; index++) {
          if (HAS_ID.test(part(index, index + 1))) {
            headingIds.reserve(contentOf(index, index + 1, false));
          }
        }
      }
    }
    for (; idsUpTo < block; idsUpTo++) {
      if (!HEADING_TAG.test(part(idsUpTo, idsUpTo + 1))) continue;
      idsByBlock.set(idsUpTo, headingIds.assign(contentOf(idsUpTo, idsUpTo + 1, false)));
    }
  };

  const idsIn = (first: number, last: number) => {
    const ids: Array<string | undefined> = [];
    for (let index = first; index < last; index++) ids.push(...(idsByBlock.get(index) ?? []));
    return ids;
  };

  return {
    blocks: isWhole ? [{ start: 0, end: markdown.length, size: markdown.length }] : render().blocks,
    hast: (first, last, mathSearch = false) => {
      const hast = contentOf(first, last, mathSearch);
      if (isWhole) addHeadingIds(hast);
      else {
        readIdsUpTo(first);
        if (idsUpTo === first) {
          idsByBlock.set(first, headingIds.assign(hast));
          idsUpTo = last;
        } else {
          headingIds.restore(hast, idsIn(first, last));
        }
      }
      addTextDirection(hast as never);
      groupChipPunctuation(hast as never);
      return hast;
    },
    headingIds: (first, last) => {
      if (isWhole || HAS_ID.test(part(first, last))) return null;
      readIdsUpTo(last);
      return idsIn(first, last).filter((id) => id !== undefined);
    },
  };
}

// An attribute can follow a quoted value or a `/` with no space.
const HAS_ID = /[\s"'/]id\s*=/i;
const HEADING_TAG = /<h[1-6][\s>]/i;

export interface CodexDirectiveSource {
  readonly name: string;
  readonly attributes: Record<string, string>;
  /** UTF-16 offsets of the whole directive in the source. */
  readonly start: number;
  readonly end: number;
  /** The label's text as written. */
  readonly label: string;
  /** Inside a link, where a file citation stays text. */
  readonly inLink: boolean;
}

/** The Codex directives in `markdown`, as Words reads them. */
export function codexDirectiveSources(markdown: string): CodexDirectiveSource[] {
  const found: CodexDirectiveSource[] = [];
  const visit = (node: Root | Element, inLink: boolean) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const source = directiveSource(markdown, child, inLink);
      if (source) found.push(source);
      if (source && isTextFollowup(source, child)) continue;
      visit(child, inLink || child.tagName === "a");
    }
  };
  visit(
    parse(markdown, {
      windowsPaths: true,
      autolinkBoundaries: true,
      directives: CODEX_DIRECTIVES,
    }),
    false,
  );
  return found;
}

/** The directive `node` is, as written in `markdown`, or null when Words did not parse one. */
function directiveSource(
  markdown: string,
  node: Element,
  inLink: boolean,
): CodexDirectiveSource | null {
  const name = node.properties.dataDirective;
  if (typeof name !== "string" || !node.position) return null;
  const { start, end } = node.position;
  return {
    name,
    attributes: directiveAttributes(node),
    start: start.offset!,
    end: end.offset!,
    label: textOf(node).trim() ? directiveLabel(markdown, node) : "",
    inLink,
  };
}

/** A follow-up with no label or prompt stays text, so nothing in it is a directive. */
function isTextFollowup(source: CodexDirectiveSource, node: Element): boolean {
  if (source.name !== "codex-followup") return false;
  return !textOf(node).trim() || !source.attributes.prompt?.trim();
}

/** Where each positioned descendant of `directive` starts and ends, relative to the directive. */
function descendantRanges(directive: Element): Map<number, number> {
  const ranges = new Map<number, number>();
  const offset = directive.position!.start.offset!;
  walkElements(directive, (element) => {
    if (!element.position) return true;
    ranges.set(element.position.start.offset! - offset, element.position.end.offset! - offset);
    return false;
  });
  return ranges;
}

/** The index of the `]` closing the `[` at `open`, skipping `skip`'s ranges whole; -1 if none. */
function closingBracket(written: string, open: number, skip: ReadonlyMap<number, number>): number {
  let depth = 0;
  for (let index = open; index < written.length; index++) {
    const character = written[index];
    if (index > open && skip.has(index)) index = skip.get(index)! - 1;
    else if (character === "\\") index++;
    else if (character === "[") depth++;
    else if (character === "]" && --depth === 0) return index;
  }
  return -1;
}

/** The label of a directive as written, `:name[label]{…}`: brackets nest in it, and `\` escapes. */
function directiveLabel(markdown: string, directive: Element): string {
  const written = markdown.slice(directive.position!.start.offset, directive.position!.end.offset);
  const open = written.indexOf("[");
  if (open < 0) return "";
  // A nested link's destination can hold `]`, so skip each positioned descendant whole.
  const close = closingBracket(written, open, descendantRanges(directive));
  return close < 0 ? "" : written.slice(open + 1, close);
}

/**
 * Words' HTML for `markdown` as hast, unsanitized and without the chat's additions. Code blocks,
 * links, list items and math carry source positions.
 */
export function markdownTree(
  markdown: string,
  options: { skipHtml?: boolean; escapeHtml?: boolean; singleTilde?: boolean; math?: boolean } = {},
): Root {
  return parse(markdown, {
    windowsPaths: true,
    autolinkBoundaries: true,
    cjk: true,
    skipHtml: options.skipHtml === true,
    escapeHtml: options.escapeHtml === true,
    singleTilde: options.singleTilde !== false,
    math: options.math === true,
    texDelimiters: options.math === true,
  });
}

// Raw HTML can hide a formula in an open quote or comment, or write its own `<svg>`.
const RAW_HTML = /<[a-z/!?]/i;
// `parseHtml` turns formulas in a file link's label back into text.
const DOLLAR_LINK = /<a [^>]*?href="[^"]*(?:\$|%24)/;

/** The formulas Words reads in `text`, as source offsets, for editors that keep math as source. */
export function markdownMathRanges(text: string): Array<{ start: number; end: number }> {
  // Most drafts hold none of these, and one scan settles that.
  if (!/[$\\`~]/.test(text)) return [];
  // Words also reads a `$` formula across a line that ends in a backslash.
  if (!mayContainMath(text) && !(text.includes("$") && /\\[\r\n]/.test(text))) return [];
  const rendered = markdownHtml(text, { math: true, texDelimiters: true });
  const html = rendered.render();
  if (!html.includes("<svg")) return [];
  // The composer asks on every key press, and most of the HTML is glyph paths.
  if (!RAW_HTML.test(text) && !DOLLAR_LINK.test(html)) {
    return Array.from(html.matchAll(SVG_POSITION), (match) => ({
      start: rendered.offsetOf(Number(match[1])),
      end: rendered.offsetOf(Number(match[2])),
    }));
  }
  return mathRanges(
    parseHtml(
      {
        ...rendered,
        render: (respell, escapeHtml) =>
          respell || escapeHtml ? rendered.render(respell, escapeHtml) : html,
      },
      (part) => part,
    ),
  );
}

function mathRanges(tree: Root, linkStarts?: Set<number>) {
  const ranges: Array<{ start: number; end: number }> = [];
  walkElements(tree, (element) => {
    if (element.tagName === "a" && element.position)
      linkStarts?.add(element.position.start.offset!);
    if (element.tagName !== "svg") return true;
    if (element.position) {
      ranges.push({ start: element.position.start.offset!, end: element.position.end.offset! });
    }
    return false;
  });
  return ranges;
}

// Backslashes before a `*` are doubled too, or `\\*` would leave the `*` unescaped.
// The lookbehind starts each match at a run's first backslash, keeping long runs linear.
const escapeAsterisks = (text: string) => text.replace(/(?<!\\)(\\*)\*/g, "$1$1\\*");

/** Text whose emphasis is already resolved, for a Markdown preview: `*` stays literal, formulas stay math. */
export function escapeAsterisksOutsideMath(text: string): string {
  if (!text.includes("*")) return text;
  let escaped = "";
  let from = 0;
  for (const { start, end } of markdownMathRanges(text)) {
    escaped += escapeAsterisks(text.slice(from, start)) + text.slice(start, end);
    from = end;
  }
  return escaped + escapeAsterisks(text.slice(from));
}

/** The HTML comments Words reads as raw HTML in `markdown`, not as code or text, as source offsets. */
export function markdownHtmlComments(markdown: string): Array<{ start: number; end: number }> {
  const openers = [...markdown.matchAll(/<!--(?!-?>)/g)].map((match) => match.index);
  if (openers.length === 0) return [];
  // A mark after each opener keeps a comment a comment; Words writes only real ones unescaped.
  let marked = "";
  let from = 0;
  for (const [index, at] of openers.entries()) {
    marked += `${markdown.slice(from, at + 4)}\uE000${index}\uE001`;
    from = at + 4;
  }
  const html = decoder.decode(renderToHtml(marked + markdown.slice(from), { windowsPaths: true }));
  return [...html.matchAll(/<!--\uE000(\d+)\uE001/g)].map((match) => {
    const start = openers[Number(match[1])]!;
    const close = markdown.indexOf("-->", start + 4);
    return { start, end: close < 0 ? markdown.length : close + 3 };
  });
}

const footnoteRefAnchor = (node: Element) => {
  const [sup] = node.children;
  return isElement(sup, "sup") && isElement(sup.children[0], "a") ? sup.children[0] : undefined;
};

/** Labels of the footnotes `markdown` defines, in quotes and lists too, as Words reads them. */
export function markdownFootnoteLabels(markdown: string): string[] {
  const candidates = new Map<string, string>();
  for (const match of markdown.matchAll(/\[\^((?:[^\s\\[\]]|\\.)+)\]:/g)) {
    const key = match[1]!.toLowerCase();
    if (!candidates.has(key)) candidates.set(key, match[1]!);
  }
  const labels = [...candidates.values()];
  if (labels.length === 0) return [];
  // Each label is cited in its own paragraph ahead of the text; it links only when defined.
  const probe = `${labels.map((label) => `[^${label}]`).join("\n\n")}\n\n`;
  const paragraphs = parse(probe + markdown.replace(/^\uFEFF/, ""), { windowsPaths: true })
    .children.filter((child) => isElement(child, "p"))
    .slice(0, labels.length);
  return labels.filter((_, index) => {
    const paragraph = paragraphs[index];
    return (
      paragraph !== undefined &&
      footnoteRefAnchor(paragraph)?.properties.dataFootnoteRef !== undefined
    );
  });
}

/** The footnote number an `<li id="fn-N">` defines, or undefined for any other element. */
function footnoteItemNumber(node: Element): string | undefined {
  const id = typeof node.properties.id === "string" ? node.properties.id : "";
  return node.tagName === "li" && id.startsWith("fn-") ? id.slice(3) : undefined;
}

/** The label whose `[^label]: index` stub a footnote item holds. */
function stubLabel(item: Element, labels: readonly string[]): string | undefined {
  const text = item.children.find((child) => isElement(child, "p"))?.children[0];
  return text?.type === "text" ? labels[Number(text.value.trim())] : undefined;
}

/** The labels `markdown` cites, in order and once per citation, when `labels` are defined. */
export function markdownFootnoteCitations(markdown: string, labels: readonly string[]): string[] {
  if (labels.length === 0 || !markdown.includes("[^")) return [];
  const stubs = labels.map((label, index) => `[^${label}]: ${index}`).join("\n");
  const tree = parse(`${stubs}\n\n<!-- -->\n\n${markdown}`, { windowsPaths: true });
  const numbers: string[] = [];
  const labelByNumber = new Map<string, string>();
  walkElements(tree, (element) => {
    const number = footnoteItemNumber(element);
    if (element.tagName === "a" && element.properties.dataFootnoteRef !== undefined) {
      numbers.push(String(element.properties.href).replace(/^#fn-/, ""));
      return false;
    }
    if (number === undefined) return true;
    const label = stubLabel(element, labels);
    if (label !== undefined) labelByNumber.set(number, label);
    return false;
  });
  return numbers.flatMap((number) => labelByNumber.get(number) ?? []);
}

/**
 * The first definition of each label in `markdown`, as one line of Markdown. Words decides which
 * `[label]:` text defines one: each label is looked up before the text so an unclosed trailing
 * block cannot consume the lookups.
 */
export function markdownReferenceDefinitions(markdown: string): string[] {
  const labels = new Map<string, string>();
  for (const match of markdown.matchAll(/\[((?:[^\\[\]]|\\.){1,999})\]:/g)) {
    // A label wrapped inside a blockquote continues after `>` prefixes, which may also be text.
    for (const raw of [match[1]!, match[1]!.replace(/(\r\n?|\n)(?:[ \t]*>)+/g, "$1")]) {
      const label = raw.replace(/[ \t\r\n\f\v]+/g, " ");
      const key = label.replace(/^ | $/g, "").toLowerCase();
      if (key !== "" && !labels.has(key)) labels.set(key, label);
    }
  }
  if (labels.size === 0) return [];
  let probe = "";
  const lookups = new Map<number, string>();
  for (const label of labels.values()) {
    lookups.set(probe.length, label);
    probe += `[${label}]\n\n`;
  }
  probe += markdown.replace(/^\uFEFF/, "");
  const definitions: string[] = [];
  walkElements(parse(probe, { windowsPaths: true }), (element) => {
    const label = lookups.get(element.position?.start.offset ?? -1);
    if (
      element.tagName !== "a" ||
      label === undefined ||
      element.properties.dataFootnoteRef !== undefined
    ) {
      return true;
    }
    const href = String(element.properties.href ?? "")
      .replace(/&/g, "&amp;")
      .replace(/[<>\\\n]/g, encodeURIComponent);
    const title = element.properties.title;
    definitions.push(
      `[${label}]: <${href}>${typeof title === "string" ? ` "${title.replace(/\s+/g, " ").replace(/["\\]/g, "\\$&").replace(/&/g, "&amp;")}"` : ""}`,
    );
    return false;
  });
  return definitions;
}

// Copy and paste ask Words where a bare URL ends: a trailing "?" stays outside, but "?q" joins it.
setBareLinkMeasure((text) => {
  const [paragraph] = markdownTree(text, { singleTilde: false }).children;
  const link = paragraph?.type === "element" ? paragraph.children[0] : undefined;
  return link?.type === "element" && link.tagName === "a" ? link.position?.end.offset : undefined;
});
