// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Playwright callbacks run outside the Effect runtime.

import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { BrowserRecordingFrameRate } from "@t3tools/contracts/preview";
import type {
  PreviewAutomationClickInput,
  PreviewAutomationConsoleEntry,
  PreviewAutomationDragInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationHoverInput,
  PreviewAutomationNetworkEntry,
  PreviewAutomationPressInput,
  PreviewAutomationScrollInput,
  PreviewAutomationSelectInput,
  PreviewAutomationSelectResult,
  PreviewAutomationSnapshot,
  PreviewAutomationSnapshotMetadata,
  PreviewAutomationSnapshotStage,
  PreviewAutomationTypeInput,
  PreviewAutomationUploadInput,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts/previewAutomation";
import * as Function from "effect/Function";
import * as Schema from "effect/Schema";
import type { CDPSession, ConsoleMessage, Frame, Locator, Page, Route } from "playwright-core";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import { BrowserControlInterrupted } from "./SessionControl.ts";
import { rawAsset } from "../rawAsset.ts";
import {
  describeClickAmbiguity,
  readMatchingControls,
  strictClickMatchCount,
} from "./ServerBrowserClickAmbiguity.ts";

const isBrowserControlInterrupted = Schema.is(BrowserControlInterrupted);

const MAX_EVALUATION_BYTES = 64_000;
const MAX_VISIBLE_TEXT_LENGTH = 20_000;
const MAX_SCREENSHOT_WIDTH = 1280;
// Bound isolated-world JPEG shrinking so a JS dialog or busy page falls back instead of dropping stills.
const SHRINK_STILL_TIMEOUT_MS = 500;
const WAIT_POLL_MS = 100;
const FRAME_TEXT_PROBE_MS = 500;
export const DIAGNOSTIC_BUFFER_LIMIT = 200;

export class ServerBrowserOperationError extends Schema.TaggedError<ServerBrowserOperationError>()(
  "ServerBrowserOperationError",
  {
    tag: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isServerBrowserOperationError = Schema.is(ServerBrowserOperationError);

/** Install access in this page's cookie context before navigating; never put credentials in URLs. */
export async function prepareBrowserCredential(
  page: Page,
  destination: string,
  credential: string,
  timeoutMs: number,
): Promise<void> {
  // Playwright cannot abort this request with our signal. Drain it before handing off
  // control so a cancelled operation cannot write cookies into later work.
  let status: number | undefined;
  try {
    const response = await page
      .context()
      .request.post(new URL("/api/auth/browser-session", destination).href, {
        data: { credential },
        maxRedirects: 0,
        timeout: Math.max(1, Math.min(timeoutMs, 5_000)),
      });
    try {
      status = response.status();
      if (!response.ok()) throw new Error("Browser session exchange was rejected.");
    } finally {
      await response.dispose();
    }
  } catch (cause) {
    const failure = cause instanceof Error ? cause.message : "";
    const category =
      status !== undefined && (status < 200 || status >= 300)
        ? "http"
        : /Storage\.(getCookies|setCookies)/.test(failure)
          ? "cookie-context"
          : /timeout|timed out|ETIMEDOUT/i.test(failure)
            ? "timeout"
            : /certificate|TLS|SSL|ERR_CERT|CERT_|UNABLE_TO_VERIFY/i.test(failure)
              ? "TLS error"
              : "network error";
    const message =
      category === "http"
        ? `Couldn't sign this browser in to the development server: the server answered with HTTP ${status}. Check that this address is the app's development server and that it was launched with the same development credential.`
        : category === "cookie-context"
          ? "Couldn't sign this browser in to the development server: this browser couldn't set up its sign-in cookies. This browser connection doesn't support development sign-in."
          : `Couldn't sign this browser in to the development server: the server couldn't be reached (${category}). If this browser runs on a different machine than the app, use the HTTPS address published by --share.`;
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: message,
      detail: {
        boundary: "browser-credential",
        category,
        ...(status === undefined ? {} : { status }),
      },
    });
  }
}

export const toOperationError = (
  cause: unknown,
  timeoutMs?: number,
): ServerBrowserOperationError => {
  if (isBrowserControlInterrupted(cause))
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationControlInterruptedError",
      message: cause.message,
      detail: cause.reason,
    });
  if (isServerBrowserOperationError(cause)) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const firstLine = message.split("\n")[0] ?? message;
  if (
    cause instanceof Error &&
    (cause.name === "TimeoutError" ||
      /Desktop browser \S+ exceeded its [\d.]+ms deadline\./.test(message))
  ) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: withActionabilityReason(firstLine, cause),
      detail: timeoutMs === undefined ? undefined : { timeoutMs },
    });
  }
  if (/while parsing selector|Unknown engine|Unexpected token/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationInvalidSelectorError",
      message: firstLine,
    });
  }
  if (/not an <input>|not editable|not an editable/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: firstLine,
    });
  }
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: firstLine,
  });
};

/** Playwright puts why an element was not actionable in its call log, below the first line. */
const withActionabilityReason = (message: string, cause: Error) => {
  // Call logs can include page text, markup and URLs. Only pass through known wait states.
  const lines = NodeUtil.stripVTControlCharacters(cause.message).split("\n");
  for (const entry of lines.reverse()) {
    const line = entry.trim().replace(/^(?:-|\d+ ×) /, "");
    if (line.endsWith(" intercepts pointer events")) {
      return `${message} Playwright last saw: another element intercepts pointer events.`;
    }
    if (
      /^element is (?:not (?:visible|enabled|stable|editable)|outside of the viewport)$/.test(
        line,
      ) ||
      line === "waiting for scheduled navigations to finish" ||
      line === "element was detached from the DOM, retrying"
    ) {
      return `${message} Playwright last saw: ${line}.`;
    }
    if (line.startsWith("locator resolved to ")) break;
    if (line.startsWith("waiting for locator(")) {
      return `${message} Playwright was waiting for the locator to match.`;
    }
  }
  return message;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const TARGET_COUNT_MS = 250;
const DEFAULT_READ_TIMEOUT_MS = 10_000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 3_000;
const monotonicNow = () => performance.now();

/** Redirect an existing navigation without appending a new history entry. */
export const navigateWithRedirect = async (
  page: Page,
  storedUrl: string,
  destination: string,
  navigate: (redirected: boolean) => Promise<unknown>,
  signal?: AbortSignal,
) => {
  signal?.throwIfAborted();
  if (destination === storedUrl) {
    await navigate(false);
    return;
  }
  const requestUrl = new URL(storedUrl);
  requestUrl.hash = "";
  const matches = (url: URL) => url.href === requestUrl.href;
  const pending = new Set<Promise<void>>();
  const redirect = (route: Route) => {
    const work = (async () => {
      const request = route.request();
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) {
        await route.fallback();
      } else if (signal?.aborted) {
        await route.abort("aborted");
      } else {
        await route.fulfill({ status: 302, headers: { location: destination } });
      }
    })();
    pending.add(work);
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    );
    return work;
  };
  await page.route(matches, redirect);
  try {
    signal?.throwIfAborted();
    await navigate(true);
    signal?.throwIfAborted();
    // Cached and same-document history traversal can commit without a request to redirect.
    if (page.url() === storedUrl) {
      const committed = page.waitForURL((url) => url.href !== storedUrl, {
        waitUntil: "commit",
        timeout: DEFAULT_TIMEOUT_MS,
      });
      void committed.catch(Function.constVoid);
      await page.evaluate(`location.replace(${JSON.stringify(destination)})`);
      await committed;
    }
  } finally {
    try {
      await page.unroute(matches, redirect);
    } finally {
      await Promise.allSettled(pending);
    }
  }
};

type ReadOptions = {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
};
type ReadStage = <T>(stage: string, operation: (timeoutMs: number) => Promise<T>) => Promise<T>;

/** Shares one deadline across parallel and sequential stages, revoking later stages on expiry. */
export const withReadBudget = async <T>(
  options: ReadOptions,
  operation: (read: ReadStage) => Promise<T>,
  maximumTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
  now = Date.now,
): Promise<T> => {
  const signal = options.signal;
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
      ? Math.max(1, Math.min(options.timeoutMs, maximumTimeoutMs))
      : DEFAULT_READ_TIMEOUT_MS;
  const interrupted = (stage?: string) => {
    const reason: unknown = signal?.reason;
    return isBrowserControlInterrupted(reason)
      ? reason
      : new ServerBrowserOperationError({
          tag: "PreviewAutomationControlInterruptedError",
          message:
            stage === undefined
              ? "Browser read was interrupted."
              : `Browser read was interrupted during ${stage}.`,
          detail: stage === undefined ? undefined : { stage },
        });
  };
  // Reject before snapshot setup can revoke the last usable element refs.
  if (signal?.aborted) throw interrupted();
  const deadline = now() + timeoutMs;
  const pending = new Set<() => void>();
  let closed = false;
  const read: ReadStage = (stage, start) =>
    new Promise((resolve, reject) => {
      const timedOut = (cause?: unknown) => {
        const error = new ServerBrowserOperationError({
          tag: "PreviewAutomationTimeoutError",
          message: `Browser read timed out after ${timeoutMs}ms during ${stage}.`,
          detail: { stage, timeoutMs },
          cause,
        });
        error.name = "TimeoutError";
        return error;
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        pending.delete(onAbort);
        complete();
      };
      const onAbort = () => finish(() => reject(interrupted(stage)));
      if (closed || signal?.aborted) {
        onAbort();
        return;
      }
      const remainingMs = deadline - now();
      if (remainingMs <= 0) {
        finish(() => reject(timedOut()));
        return;
      }
      pending.add(onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => finish(() => reject(timedOut())), remainingMs);
      const fail = (cause: unknown) =>
        finish(() =>
          reject(
            now() >= deadline || (cause instanceof Error && cause.name === "TimeoutError")
              ? timedOut(cause)
              : cause,
          ),
        );
      try {
        // CDP and Playwright cannot cancel an individual in-flight call. Keep both
        // handlers attached after expiry, without terminating the shared page.
        start(remainingMs).then(
          (value) => finish(() => (now() >= deadline ? reject(timedOut()) : resolve(value))),
          fail,
        );
      } catch (cause) {
        fail(cause);
      }
    });
  try {
    return await operation(read);
  } finally {
    // A failed parallel stage must also release its siblings' timers/listeners.
    closed = true;
    for (const cancel of pending) cancel();
  }
};

const pageRefs = new WeakMap<Page, { generation: string; refs: Map<string, string> }>();
// A compact runtime namespace prevents old refs from aliasing after a server restart.
const refNamespace = NodeCrypto.randomUUID().slice(0, 8);
let snapshotSequence = 0;
const nextRefGeneration = () => `${refNamespace}-${(++snapshotSequence).toString(36)}`;

/** A takeover revokes previously issued refs even when the document stays unchanged. */
export const invalidateRefs = (page: Page) => {
  const state = pageRefs.get(page);
  if (state) {
    state.generation = nextRefGeneration();
    state.refs.clear();
  }
};

const refsFor = (page: Page) => {
  let state = pageRefs.get(page);
  if (!state) {
    state = { generation: nextRefGeneration(), refs: new Map<string, string>() };
    pageRefs.set(page, state);
    page.on("framenavigated", () => invalidateRefs(page));
    page.on("framedetached", () => invalidateRefs(page));
  }
  return state;
};

const targetLocator = (
  page: Page,
  input: { readonly locator?: string | undefined; readonly selector?: string | undefined },
): Locator | null => {
  const selector = input.locator ?? input.selector;
  if (selector === undefined) return null;
  const engines = selector.replace(
    /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
    " ",
  );
  if (/(?:^|>>)\s*\*?aria-ref\s*=/.test(engines)) {
    const ref = /^\s*aria-ref\s*=\s*(\S+)\s*$/.exec(selector)?.[1];
    const nativeRef = ref === undefined ? undefined : pageRefs.get(page)?.refs.get(ref);
    if (nativeRef === undefined) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationInvalidSelectorError",
        message:
          "This element ref is stale or belongs to another tab. Take a fresh snapshot and use its locator.",
        detail: { staleRef: true },
      });
    }
    return page.locator(`aria-ref=${nativeRef}`);
  }
  // Playwright's strict locators reject ambiguous controls rather than acting on row one.
  return page.locator(selector);
};

export type PointerReporter = (
  point: { readonly x: number; readonly y: number },
  phase: "move" | "click",
) => Promise<void>;
const noPointer: PointerReporter = async () => {};

// Locator.scrollIntoViewIfNeeded resolves its node once and fails when the page replaces it; the
// input actions after it re-resolve, so the scroll does too, within the same timeout.
const DETACHED = /^locator\.scrollIntoViewIfNeeded: Element is not attached to the DOM(?:\n|$)/;

const scrollIntoView = async (locator: Locator, timeout: number) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await locator.scrollIntoViewIfNeeded({ timeout: Math.max(1, deadline - Date.now()) });
    } catch (cause) {
      if (!(cause instanceof Error && DETACHED.test(cause.message)) || Date.now() >= deadline) {
        throw cause;
      }
    }
  }
};

const targetPoint = async (
  page: Page,
  locator: Locator | null,
  input: { readonly x?: number | undefined; readonly y?: number | undefined },
  timeout: () => number,
  signal?: AbortSignal,
) => {
  signal?.throwIfAborted();
  if (locator === null) return { x: input.x ?? 0, y: input.y ?? 0 };
  await scrollIntoView(locator, timeout());
  signal?.throwIfAborted();
  const box = await locator.boundingBox({ timeout: timeout() });
  signal?.throwIfAborted();
  if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const viewport = page.viewportSize();
  return { x: (viewport?.width ?? 0) / 2, y: (viewport?.height ?? 0) / 2 };
};

const SNAPSHOT_SCRIPT = rawAsset("preview/snapshot.raw.js");

const MASKED_VALUE = "••••••••";

/**
 * A `data:` URL carries its content, which can be a whole file, and URLs and diagnostics
 * reach tool results and provider logs. Keeps only the media type: the payload can hold any
 * character and parameters are page-chosen too.
 */
export const withoutDataPayload = (url: string) => {
  // Read the scheme as a browser would: it ignores leading controls and spaces, and tabs and
  // newlines anywhere. A snapshot's YAML value may be quoted and escaped; an escape that isn't a
  // tab or newline still decodes to something that can't start a scheme.
  const value = url
    .replace(/^["']/, "")
    .replace(/\\(x[\da-f]{2}|u[\da-f]{4}|.)/gi, (_escape, code: string) =>
      code.length > 1
        ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
        : ({ t: "\t", n: "\n", r: "\r", '"': '"', "\\": "\\" }[code] ?? "\u0001"),
    )
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000-\u0020]+/, "");
  const parsed = /^data:([^,;]*)/i.exec(value);
  if (!parsed) return url;
  const type = parsed[1]!.trim();
  const mediaType = /^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type) ? type : "";
  return `data:${mediaType},…`;
};

/**
 * Chromium's own console messages, which carry no arguments, quote `data:` URLs whole, as in a
 * blocked navigation or a CSP violation. Everything after the first one goes, since Chromium
 * accepts any type and a payload can hold any character. What a page logs itself is its own
 * text, like anything else it shows, so it stays.
 */
export const consoleText = (message: ConsoleMessage) =>
  message.args().length > 0
    ? message.text()
    : message.text().replace(/(?<![a-z\d])data:[^,;]*[,;][\s\S]*/i, withoutDataPayload);

// Split on LF alone: a value keeps any U+2028 that a multiline regex would treat as a line end.
const withoutTreeDataPayloads = (tree: string) =>
  tree
    .split("\n")
    .map((line) => {
      const url = /^(\s*- \/url: )(.*)$/s.exec(line);
      return url ? url[1] + withoutDataPayload(url[2]!) : line;
    })
    .join("\n");

// The broker waits 15s for the host; a snapshot, retry included, answers well before.
const SNAPSHOT_TIMEOUT_MS = 10_000;
const FRAME_ANSWER_MS = 1_000;
const CATCH_UP_FRAMES = 30;
const CATCH_UP_LIMIT_MS = 2_000;

// Include password and CSS-masked text in open shadow roots, normalized like accessible text.
const fieldValuesSource = rawAsset("preview/maskedText.raw.js");
const fieldValuesScript = (includeUnmasked: boolean) =>
  `(${fieldValuesSource})(${includeUnmasked})`;
const DOTTED_SCRIPT = fieldValuesScript(false);
const FIELD_VALUES_SCRIPT = fieldValuesScript(true);

const pageChanged = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: "The page changed while capturing its snapshot. Take another snapshot.",
  });

type SnapshotStage = typeof PreviewAutomationSnapshotStage.Type;

/**
 * Running stages are counted, since a retry can overlap the previous attempt's unanswered
 * screenshot. A stage whose own timeout fired has stopped running but is still the cause.
 */
interface SnapshotStages {
  readonly running: Map<SnapshotStage, number>;
  readonly timedOut: Set<SnapshotStage>;
}

const snapshotTimedOut = (stages?: SnapshotStages) =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `Snapshot capture timed out after ${SNAPSHOT_TIMEOUT_MS}ms. Try the snapshot again.`,
    detail: {
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
      pendingStages: stages ? [...new Set([...stages.timedOut, ...stages.running.keys()])] : [],
    },
  });

const frameUnanswered = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `A frame on the page didn't answer within ${FRAME_ANSWER_MS}ms, so its content couldn't be checked for hidden values. Try the snapshot again.`,
    detail: { timeoutMs: FRAME_ANSWER_MS, pendingStages: ["frames"] },
  });

const isTimeout = (cause: unknown) => cause instanceof Error && cause.name === "TimeoutError";

const VALUE_TOO_LONG = "A password field holds a value too long to hide, so no snapshot was taken.";

/** Reuse one CDP session per out-of-process frame across snapshots. */
const frameSessions = new WeakMap<Frame, Promise<CDPSession>>();

/** Returns undefined on failure or frame timeout. */
const answered = <A>(promise: Promise<A>, limitMs = FRAME_ANSWER_MS) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), limitMs);
  });
  return Promise.race([promise.catch(() => undefined), late]).finally(() => clearTimeout(timer));
};

/** Desktop out-of-process frames may use page worlds for snapshots. A caller can require isolated reads. */
const openReaders = async (
  page: Page,
  cdp: CDPSession,
  options?: { script: string; isolatedOnly: boolean },
) => {
  const script = options?.script ?? DOTTED_SCRIPT;
  const frames = page.frames();
  const owners = new Map<Frame, CDPSession | null | undefined>(
    await Promise.all(
      frames.map(async (frame) => {
        if (frame === page.mainFrame()) return [frame, cdp] as const;
        const session = frameSessions.get(frame) ?? page.context().newCDPSession(frame);
        frameSessions.set(frame, session);
        try {
          return [frame, await session] as const;
        } catch (cause) {
          frameSessions.delete(frame);
          // CdpRelay supports only the page; other refusals fall back to the parent session, failing if the frame is absent.
          const desktop = String(cause).includes("Only this preview tab's page can be attached");
          return [frame, desktop ? null : undefined] as const;
        }
      }),
    ),
  );
  const ownerOf = (frame: Frame): CDPSession | null => {
    const owner = owners.get(frame);
    if (owner !== undefined) return owner;
    const parent = frame.parentFrame();
    return parent ? ownerOf(parent) : null;
  };
  const sessionReader = (frame: Frame, session: CDPSession) => {
    const owned = frames.filter((each) => ownerOf(each) === session);
    const open = async () => {
      const { frameTree } = await session.send("Page.getFrameTree");
      const ids = (node: typeof frameTree): Array<string> => [
        node.frame.id,
        ...(node.childFrames ?? []).flatMap(ids),
      ];
      // A frame Playwright knows but this session doesn't would go unread.
      if (ids(frameTree).length !== owned.length) throw pageChanged();
      return Promise.all(
        ids(frameTree).map(async (frameId) => {
          const world = await session.send("Page.createIsolatedWorld", {
            frameId,
            worldName: "t3-preview",
          });
          return world.executionContextId;
        }),
      );
    };
    let contexts: ReturnType<typeof open> | undefined;
    const read = async () => {
      const values = (contexts ??= open()).then((ids) =>
        Promise.all(
          ids.map(async (contextId) => {
            const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
              contextId,
              expression: script,
              returnByValue: true,
            });
            if (exceptionDetails) throw pageChanged();
            return result.value as Array<string>;
          }),
        ),
      );
      try {
        return (await values).flat();
      } catch (cause) {
        // The frame may have moved to another process; the next snapshot opens a new session.
        if (session !== cdp) {
          frameSessions.delete(frame);
          void session.detach().catch(Function.constVoid);
        }
        throw cause;
      }
    };
    return { frames: owned, read };
  };
  const readers = [
    sessionReader(page.mainFrame(), cdp),
    ...frames.flatMap((frame) => {
      const owner = owners.get(frame);
      if (owner) return owner === cdp ? [] : [sessionReader(frame, owner)];
      const own = () =>
        options?.isolatedOnly ? Promise.reject(pageChanged()) : frame.evaluate<string[]>(script);
      return ownerOf(frame) === null ? [{ frames: [frame], read: own }] : [];
    }),
  ];
  return {
    readers,
    read: async (before?: ReadonlyArray<unknown>) => {
      const now = page.frames();
      if (now.length !== frames.length || now.some((frame, i) => frame !== frames[i])) {
        throw pageChanged();
      }
      return Promise.all(
        readers.map((reader, i) => {
          if (i === 0) return reader.read().catch(() => Promise.reject(pageChanged()));
          return before && !before[i] ? undefined : answered(reader.read());
        }),
      );
    },
  };
};

/** Snapshots use word boundaries for short values to avoid masking unrelated text. */
const dottedPattern = (
  values: ReadonlyArray<string>,
  options?: { readonly maskShortSubstrings: boolean },
) => {
  const sources = values
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      // Playwright writes control characters like JSON does, with \xNN for the unnamed ones.
      const quoted = value.replace(/[\\"\p{Cc}]/gu, (char) =>
        '\\"\b\f\n\r\t'.includes(char)
          ? JSON.stringify(char).slice(1, -1)
          : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
      );
      const forms = [value, json, quoted].flatMap((form) => [form, form.replaceAll("'", "''")]);
      return [...new Set(forms)].map((form) => ({
        form,
        word: value.length < 4 && !options?.maskShortSubstrings,
      }));
    })
    // Longest first, so a form inside another never leaves the rest showing.
    .toSorted((a, b) => b.form.length - a.form.length)
    .map(({ form, word }) => {
      const literal = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return word ? `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])` : literal;
    });
  if (sources.length === 0) return undefined;
  const pattern = new RegExp(sources.join("|"), "gu");
  try {
    // Force regex compilation for one-byte and two-byte strings now; size errors name every value.
    pattern.test("");
    pattern.test("\u2022");
  } catch {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: VALUE_TOO_LONG,
    });
  }
  return pattern;
};

// Playwright single-quotes keys containing ': ' and leaves /.../ names unquoted. Recognize only its attributes so name text cannot spoof them.
const TREE_LINE =
  /^(\s*- '?[^\s"':]+)( "(?:[^"\\]|\\.)*"| \/(?:.*?\/)?)?((?: \[(?:active|aria-hidden|checked(?:=mixed)?|disabled|expanded|invalid(?:=grammar|=spelling)?|level=\d+|pressed(?:=mixed)?|selected|ref=(?:f\d+)?e\d+|cursor=pointer|box=-?\d+,-?\d+,\d+,\d+)\])*'?)(:.*)?$/;

/** Preserve roles and attributes so refs work; unquoted /.../ names can make matches cross boundaries. */
const maskTree = (tree: string, dotted: RegExp) =>
  tree
    .split("\n")
    .map((line) => {
      const node = TREE_LINE.exec(line);
      const name = node?.[1]?.length ?? 0;
      const attributes = name + (node?.[2]?.length ?? 0);
      const end = attributes + (node?.[3]?.length ?? 0);
      const kept = (from: number, to: number) => to <= name || (from >= attributes && to <= end);
      return line.replace(dotted, (match: string, offset: number) =>
        kept(offset, offset + match.length) ? match : MASKED_VALUE,
      );
    })
    .join("\n");

type FrameElement = {
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  readonly clientLeft: number;
  readonly clientTop: number;
  getBoundingClientRect(): { readonly width: number; readonly height: number };
};

// Serialized into the page's main world, so it must not reference module scope.
const frameContentOffset = (element: unknown) => {
  const iframe = element as FrameElement;
  const style = (
    globalThis as unknown as {
      getComputedStyle: (element: unknown) => {
        readonly paddingLeft: string;
        readonly paddingTop: string;
      };
    }
  ).getComputedStyle(iframe);
  const rect = iframe.getBoundingClientRect();
  const scaleX = rect.width / iframe.offsetWidth || 1;
  const scaleY = rect.height / iframe.offsetHeight || 1;
  return {
    x: (iframe.clientLeft + Number.parseFloat(style.paddingLeft)) * scaleX,
    y: (iframe.clientTop + Number.parseFloat(style.paddingTop)) * scaleY,
    scaleX,
    scaleY,
  };
};

const TREE_BOX = / \[box=(-?\d+),(-?\d+),(\d+),(\d+)\]/;

/** Playwright measures boxes from their own frame's corner; clicks by coordinates use the page's viewport. */
const withViewportBoxes = async (page: Page, tree: string, read: ReadStage) => {
  if (page.frames().length === 1) return tree;
  const lines = await Promise.all(
    tree.split("\n").map(async (line) => {
      const node = TREE_LINE.exec(line);
      const attributes = node?.[3] ?? "";
      const box = TREE_BOX.exec(attributes)?.slice(1).map(Number);
      if (!node || !box) return { line };
      const ref =
        /^\s*- iframe$/.test(node[1]!) && node[4] === ":" && /\[ref=(\w+)\]/.exec(attributes);
      const content = ref
        ? await read("iframe viewport offset", (timeoutMs) =>
            page.locator(`aria-ref=${ref[1]}`).evaluate(frameContentOffset, undefined, {
              timeout: Math.min(2_000, timeoutMs),
            }),
          )
        : undefined;
      const start = node[1]!.length + (node[2]?.length ?? 0);
      return { line, box, attributes, start, content };
    }),
  );
  const enclosing: Array<{ indent: number; x: number; y: number; scaleX: number; scaleY: number }> =
    [];
  return lines
    .map(({ line, box, attributes, start, content }) => {
      const indent = line.search(/\S/);
      while (enclosing.length > 0 && indent <= enclosing.at(-1)!.indent) enclosing.pop();
      if (!box) return line;
      const frame = enclosing.at(-1) ?? { x: 0, y: 0, scaleX: 1, scaleY: 1 };
      const [left, top, width, height] = box as [number, number, number, number];
      const x = frame.x + left * frame.scaleX;
      const y = frame.y + top * frame.scaleY;
      if (content) {
        enclosing.push({
          indent,
          x: x + content.x * frame.scaleX,
          y: y + content.y * frame.scaleY,
          scaleX: frame.scaleX * content.scaleX,
          scaleY: frame.scaleY * content.scaleY,
        });
      }
      const shifted = [x, y, width * frame.scaleX, height * frame.scaleY].map(Math.round);
      return (
        line.slice(0, start) +
        attributes.replace(TREE_BOX, ` [box=${shifted.join(",")}]`) +
        line.slice(start + attributes.length)
      );
    })
    .join("\n");
};

/** Chromium sizes the capture, so the reported size is read from the PNG header. */
const pngSize = (base64: string) => {
  const header = Buffer.from(base64.slice(0, 32), "base64");
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
};

const jpegSize = (base64: string) => {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8)
    throw new Error("Invalid JPEG screenshot.");
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) throw new Error("Invalid JPEG screenshot.");
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 7) break;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width && height) return { width, height };
      break;
    }
    offset += length;
  }
  throw new Error("Invalid JPEG screenshot.");
};

const scaledSize = (size: { readonly width: number; readonly height: number }, scale: number) =>
  scale < 1
    ? { width: Math.round(size.width * scale), height: Math.round(size.height * scale) }
    : size;

/**
 * A page's display ratio and CSS viewport, read in an isolated world since page script can
 * reassign `devicePixelRatio`, `innerWidth`, and `innerHeight` in its own, and its page zoom.
 */
const readPageMetricsWithinBudget = async (cdp: CDPSession, read: ReadStage) => {
  const { frameTree } = await read("page metrics frame tree", () => cdp.send("Page.getFrameTree"));
  const { executionContextId } = await read("page metrics isolated world", () =>
    cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "t3-preview-metrics",
    }),
  );
  let { cssVisualViewport } = await read("Page.getLayoutMetrics", () =>
    cdp.send("Page.getLayoutMetrics"),
  );
  // Desktop zoom applies asynchronously; bracket the CSS metrics to reject a torn read.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const zoom = cssVisualViewport.zoom ?? 1;
    const { result } = await read("page rendering metrics", () =>
      cdp.send("Runtime.evaluate", {
        expression: "({ ratio: devicePixelRatio, width: innerWidth, height: innerHeight })",
        contextId: executionContextId,
        returnByValue: true,
      }),
    );
    ({ cssVisualViewport } = await read("Page.getLayoutMetrics", () =>
      cdp.send("Page.getLayoutMetrics"),
    ));
    if ((cssVisualViewport.zoom ?? 1) === zoom) {
      const { ratio, width, height } = result.value as {
        readonly ratio: number;
        readonly width: number;
        readonly height: number;
      };
      return { ratio, width, height, zoom };
    }
  }
  throw new Error(
    "The page's zoom kept changing while the snapshot read its size. Try the snapshot again.",
  );
};

/** Runs in the page's own isolated world, as the server has no image library. */
const SHRINK_IMAGE = rawAsset("preview/shrinkImage.raw.js");

const shrinkImage = async (
  cdp: CDPSession,
  encoded: string,
  mimeType: "image/png" | "image/jpeg",
  read: ReadStage,
  width: number,
  height: number,
  quality?: number,
) => {
  const { frameTree } = await read("Page.getFrameTree", () => cdp.send("Page.getFrameTree"));
  const { executionContextId } = await read("Page.createIsolatedWorld", () =>
    cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "t3-preview-screenshot",
    }),
  );
  const { result, exceptionDetails } = await read("Runtime.callFunctionOn", () =>
    cdp.send("Runtime.callFunctionOn", {
      functionDeclaration: SHRINK_IMAGE,
      executionContextId,
      arguments: [
        { value: encoded },
        { value: mimeType },
        { value: width },
        { value: height },
        ...(quality === undefined ? [] : [{ value: quality }]),
      ],
      awaitPromise: true,
      returnByValue: true,
    }),
  );
  if (exceptionDetails) throw new Error("The snapshot could not shrink its screenshot.");
  return result.value as string;
};

type CaptureOptions = ReadOptions & {
  readonly format: "png" | "jpeg";
  readonly quality?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
};

const viewportSizeWithinBudget = async (page: Page, cdp: CDPSession, read: ReadStage) => {
  const viewport = page.viewportSize();
  if (viewport) return viewport;
  const { cssVisualViewport } = await read("Page.getLayoutMetrics", () =>
    cdp.send("Page.getLayoutMetrics"),
  );
  return {
    width: Math.max(1, Math.round(cssVisualViewport.clientWidth)),
    height: Math.max(1, Math.round(cssVisualViewport.clientHeight)),
  };
};

/** CDP-attached pages keep the native viewport, which Playwright represents as null. */
export const viewportSize = (page: Page, cdp: CDPSession) =>
  withReadBudget({}, (read) => viewportSizeWithinBudget(page, cdp, read));

// Never pass a clip scale: Chromium mirrors the top-left of the page into a `backdrop-filter`
// in any capture it shrinks.
const captureViewportWithinBudget = async (
  cdp: CDPSession,
  options: CaptureOptions,
  read: ReadStage,
) => {
  const { data, deadline } = await read("Page.captureScreenshot", async (timeoutMs) => {
    const deadline = monotonicNow() + timeoutMs;
    const { data } = await cdp.send("Page.captureScreenshot", {
      format: options.format,
      ...(options.quality === undefined ? {} : { quality: options.quality }),
    });
    return { data, deadline };
  });
  if (
    options.format !== "jpeg" ||
    (options.maxWidth === undefined && options.maxHeight === undefined)
  ) {
    return data;
  }
  let size: { readonly width: number; readonly height: number };
  try {
    size = jpegSize(data);
  } catch {
    return data;
  }
  const maxWidth = options.maxWidth ?? size.width;
  const maxHeight = options.maxHeight ?? size.height;
  if (size.width <= maxWidth && size.height <= maxHeight) {
    return data;
  }
  const shrinkBudgetMs = Math.min(SHRINK_STILL_TIMEOUT_MS, deadline - monotonicNow());
  if (shrinkBudgetMs <= 0) {
    return data;
  }
  const scale = Math.min(maxWidth / size.width, maxHeight / size.height);
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));
  try {
    return await withReadBudget(
      { signal: options.signal, timeoutMs: shrinkBudgetMs },
      (readShrink) =>
        shrinkImage(
          cdp,
          data,
          "image/jpeg",
          readShrink,
          width,
          height,
          options.quality === undefined
            ? undefined
            : Math.min(1, Math.max(0.01, options.quality / 100)),
        ),
      SHRINK_STILL_TIMEOUT_MS,
      monotonicNow,
    );
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    return data;
  }
};

/**
 * Resolves once the page has drawn `frames` frames and every finite animation has ended. One that
 * the page pauses never ends, so the script stops waiting for it.
 */
const settle = (cdp: CDPSession, frames = 2, timeout?: number) =>
  cdp.send("Runtime.evaluate", {
    expression: `(async () => {
      const paint = async (frames) => {
        while (frames-- > 0) await new Promise(requestAnimationFrame);
      };
      await paint(${frames});
      const ended = Promise.allSettled(document.getAnimations()
        .filter(animation => animation.playState === "running" && animation.effect?.getComputedTiming().iterations !== Infinity)
        .map(animation => animation.finished));
      await Promise.race([ended, new Promise(resolve => setTimeout(resolve, ${CATCH_UP_LIMIT_MS}))]);
      await paint(2);
    })()`,
    awaitPromise: true,
    ...(timeout === undefined ? {} : { timeout }),
  });

/**
 * Gives a page that paints again half a second for what it put off: animations, observers, frame
 * callbacks, and what many pages fetch once they are visible. An agent then sees what a page that
 * never stopped shows.
 */
export const catchUp = (page: Page, cdp: CDPSession) =>
  answered(
    settle(cdp, CATCH_UP_FRAMES).catch(async () => {
      // The page reloaded, as Vite's do after a server restart. Playwright hears of that after `cdp`.
      await settle(cdp);
      await page.waitForLoadState();
      await settle(cdp);
    }),
    CATCH_UP_LIMIT_MS,
  );

// Shows the destination of finite transitions, not their initially transparent frame.
export const captureFinalRecordingFrame = (
  cdp: CDPSession,
  quality: number,
  options: ReadOptions = {},
) =>
  withReadBudget(
    { ...options, timeoutMs: options.timeoutMs ?? FRAME_ANSWER_MS },
    async (read) => {
      await read("recording final paint", (timeoutMs) => settle(cdp, 2, timeoutMs));
      return captureViewportWithinBudget(cdp, { format: "jpeg", quality }, read);
    },
    FRAME_ANSWER_MS,
  ).catch(() => undefined);

const shrinkPng = (cdp: CDPSession, png: string, scale: number, read: ReadStage) => {
  const size = pngSize(png);
  return shrinkImage(
    cdp,
    png,
    "image/png",
    read,
    Math.round(size.width * scale),
    Math.round(size.height * scale),
  );
};

export const captureViewport = (cdp: CDPSession, options: CaptureOptions) =>
  withReadBudget(
    { ...options, timeoutMs: options.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS },
    (read) => captureViewportWithinBudget(cdp, options, read),
    DEFAULT_READ_TIMEOUT_MS,
    monotonicNow,
  ).catch((cause: unknown) => {
    if (
      options.timeoutMs === undefined &&
      isServerBrowserOperationError(cause) &&
      cause.tag === "PreviewAutomationTimeoutError"
    ) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message:
          "The browser is not producing screenshot frames. For a desktop tab, show or restore the T3 Code window and try again.",
      });
    }
    throw cause;
  });

type SnapshotInput = ReadOptions & {
  readonly page: Page;
  readonly cdp: CDPSession;
  /** Headless pages render at the scale the server set; a desktop page at its display's. */
  readonly renderScale: number | "display";
  readonly fullScreenshot?: boolean | undefined;
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: PreviewAutomationSnapshot["actionTimeline"];
  readonly includeImage?: boolean | undefined;
};

/** The scale a page renders at and its viewport in device-independent pixels. */
const renderingOf = async (input: SnapshotInput, read: ReadStage) => {
  if (input.renderScale !== "display") {
    const viewport = input.page.viewportSize();
    if (viewport) return { renderScale: input.renderScale, viewport };
    const { cssVisualViewport } = await read("Page.getLayoutMetrics", () =>
      input.cdp.send("Page.getLayoutMetrics"),
    );
    const zoom = cssVisualViewport.zoom ?? 1;
    return {
      renderScale: input.renderScale / zoom,
      viewport: {
        width: Math.max(1, Math.round(cssVisualViewport.clientWidth * zoom)),
        height: Math.max(1, Math.round(cssVisualViewport.clientHeight * zoom)),
      },
    };
  }
  // The display ratio a desktop page reports includes its page zoom, and its sizes are CSS pixels.
  const page = await readPageMetricsWithinBudget(input.cdp, read);
  return {
    renderScale: page.ratio / page.zoom,
    viewport: {
      width: Math.round(page.width * page.zoom),
      height: Math.round(page.height * page.zoom),
    },
  };
};

const capture = async (
  input: SnapshotInput,
  deadline: number,
  read: ReadStage,
  stages: SnapshotStages,
  metadataOnly: boolean,
) => {
  const { running } = stages;
  const track = async <A>(stage: SnapshotStage, operation: () => Promise<A>) => {
    running.set(stage, (running.get(stage) ?? 0) + 1);
    try {
      const result = await operation();
      stages.timedOut.delete(stage);
      return result;
    } catch (cause) {
      if (isTimeout(cause)) stages.timedOut.add(stage);
      throw cause;
    } finally {
      const count = (running.get(stage) ?? 1) - 1;
      if (count === 0) running.delete(stage);
      else running.set(stage, count);
    }
  };
  const rendering =
    input.includeImage === false
      ? undefined
      : await track("metrics", () => renderingOf(input, read));
  // A late metrics reply must not begin a capture after viewers have resumed.
  if (Date.now() >= deadline) throw snapshotTimedOut(stages);
  const scale = rendering
    ? Math.min(1, MAX_SCREENSHOT_WIDTH / (rendering.viewport.width * rendering.renderScale))
    : 1;
  const state = refsFor(input.page);
  const {
    readers,
    read: readDotted,
    generation,
  } = await track("frames", () =>
    read("snapshot readers", async () => {
      invalidateRefs(input.page);
      const generation = state.generation;
      return { ...(await openReaders(input.page, input.cdp)), generation };
    }),
  );
  const before = await track("frames", () =>
    read("dotted values before snapshot", () => readDotted()),
  );
  // Taken between the reads, so a value that changes during either fails the comparison.
  const pageAndScreenshot = Promise.all([
    track("page state", () =>
      read(
        "snapshot metadata",
        () =>
          input.page.evaluate(SNAPSHOT_SCRIPT) as Promise<
            Pick<PreviewAutomationSnapshot, "url" | "title" | "loading" | "visibleText">
          >,
      ),
    ),
    input.includeImage === false
      ? undefined
      : track("screenshot", () =>
          metadataOnly
            ? captureViewportWithinBudget(input.cdp, { format: "jpeg", quality: 10 }, read).then(
                (data) => ({ data, full: undefined }),
              )
            : captureViewportWithinBudget(input.cdp, { format: "png" }, read).then(async (full) =>
                scale < 1
                  ? {
                      data: await shrinkPng(input.cdp, full, scale, read),
                      full: input.fullScreenshot ? full : undefined,
                    }
                  : { data: full, full: undefined },
              ),
        ),
  ]);
  const maskedTree = async () => {
    // Leaves time for the second read; a frame that never loads holds the tree until then.
    const tree = await track("accessibility tree", () =>
      read("accessibility tree", (timeoutMs) =>
        input.page.ariaSnapshot({
          mode: "ai",
          boxes: true,
          timeout: Math.max(1, timeoutMs - Math.min(2_000, timeoutMs / 5)),
        }),
      ),
    );
    const after = await track("frames", () =>
      read("dotted values after snapshot", () => readDotted(before)),
    );
    // A value that changed meanwhile may be in the tree under neither reading.
    if (after.some((values, i) => values && JSON.stringify(values) !== JSON.stringify(before[i])))
      throw pageChanged();
    const dotted = dottedPattern(after.flatMap((values) => values ?? []));
    // Unread frames can expose values only if their content appears in the tree.
    const unread = readers.flatMap((reader, i) => (after[i] ? [] : reader.frames));
    const filled = /^\s*- iframe (?:\[active\] )?\[ref=(\S+?)\].*:$/gm;
    for (const [, ref] of unread.length ? tree.matchAll(filled) : []) {
      const iframe = await track("frames", () =>
        read("unread frame element", (timeoutMs) =>
          input.page
            .locator(`aria-ref=${ref}`)
            .elementHandle({ timeout: Math.min(2_000, timeoutMs) }),
        ),
      );
      if (!iframe) throw pageChanged();
      const frame = await track("frames", () =>
        read("unread frame content", () => iframe.contentFrame()),
      );
      void iframe.dispose().catch(Function.constVoid);
      if (frame && unread.includes(frame)) throw frameUnanswered();
    }
    const viewportTree = await track("frames", () => withViewportBoxes(input.page, tree, read));
    return { viewportTree, dotted };
  };
  // A metadata or capture failure also releases a stalled tree's budget immediately.
  const [[page, screenshot], { viewportTree, dotted }] = await Promise.all([
    pageAndScreenshot,
    maskedTree(),
  ]);
  const { data, full } = screenshot ?? {};
  if (Date.now() >= deadline) throw snapshotTimedOut(stages);
  if (state.generation !== generation) throw pageChanged();
  const mask = (text: string) => (dotted ? text.replace(dotted, MASKED_VALUE) : text);
  // Redacted before the cut, so a payload crossing it can't leave its start showing, and before
  // masking, which could hide the `data:` scheme behind a password value's dots.
  const redacted = withoutTreeDataPayloads(viewportTree);
  const accessibilityTree = (dotted ? maskTree(redacted, dotted) : redacted)
    .slice(0, MAX_VISIBLE_TEXT_LENGTH)
    .replace(/\[ref=((?:f\d+)?e\d+)\]/g, (_match, nativeRef: string) => {
      const ref = `t3-${generation}-${nativeRef}`;
      state.refs.set(ref, nativeRef);
      return `[ref=${ref}]`;
    });
  return {
    ...page,
    url: withoutDataPayload(page.url),
    // Mask text before truncating so a value crossing the cut cannot leak its prefix.
    visibleText: mask(page.visibleText).slice(0, MAX_VISIBLE_TEXT_LENGTH),
    accessibilityTree,
    consoleEntries: [...input.consoleEntries],
    networkEntries: [...input.networkEntries],
    actionTimeline: [...input.actionTimeline],
    ...(data === undefined
      ? {}
      : {
          // Reports the size the PNG path would have shrunk to.
          screenshot: metadataOnly
            ? scaledSize(jpegSize(data), scale)
            : { mimeType: "image/png" as const, data, ...pngSize(data) },
        }),
    ...(full !== undefined ? { fullScreenshot: { data: full, ...pngSize(full) } } : {}),
  };
};

/** Snapshots begun per page; observers' snapshots aren't queued, so two can overlap. */
const snapshotTurns = new WeakMap<Page, number>();

const runSnapshot = async (input: SnapshotInput, metadataOnly: boolean) => {
  const timeoutMs =
    input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs)
      ? Math.max(1, Math.min(input.timeoutMs, SNAPSHOT_TIMEOUT_MS))
      : SNAPSHOT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const stages: SnapshotStages = { running: new Map(), timedOut: new Set() };
  try {
    return await withReadBudget({ ...input, timeoutMs }, async (read) => {
      const turn = (snapshotTurns.get(input.page) ?? 0) + 1;
      snapshotTurns.set(input.page, turn);
      try {
        return await capture(input, deadline, read, stages, metadataOnly);
      } catch (cause) {
        // Retry a changing page only while this read still owns its refs and budget.
        // Disconnections and interruptions must immediately release parallel stages.
        if (
          !input.signal?.aborted &&
          Date.now() < deadline &&
          snapshotTurns.get(input.page) === turn &&
          !(cause instanceof Error && cause.message === VALUE_TOO_LONG) &&
          isServerBrowserOperationError(cause) &&
          (cause.message === pageChanged().message || cause.tag === "PreviewAutomationTimeoutError")
        ) {
          return capture(input, deadline, read, stages, metadataOnly);
        }
        throw cause;
      }
    });
  } catch (cause) {
    if (isTimeout(cause) && isServerBrowserOperationError(cause)) {
      throw new ServerBrowserOperationError({
        tag: cause.tag,
        message: cause.message,
        detail: {
          ...(typeof cause.detail === "object" && cause.detail !== null ? cause.detail : {}),
          pendingStages: [...new Set([...stages.timedOut, ...stages.running.keys()])],
        },
        cause,
      });
    }
    throw cause;
  }
};

export const snapshot = (input: SnapshotInput) =>
  runSnapshot(input, false) as Promise<PreviewAutomationSnapshot>;

export const snapshotMetadata = (input: SnapshotInput) =>
  runSnapshot({ ...input, includeImage: true }, true) as Promise<PreviewAutomationSnapshotMetadata>;

/** Ends the wait when a dialog opens; `work` itself stays blocked until the dialog is answered. */
export const orDialog = async <A, B>(
  page: Page,
  work: Promise<A>,
  onDialog: () => B,
): Promise<A | B> => {
  const { promise: opened, resolve } = Promise.withResolvers<void>();
  const listener = () => resolve();
  page.once("dialog", listener);
  try {
    return await Promise.race([work, opened.then(onDialog)]);
  } finally {
    page.off("dialog", listener);
  }
};

export type ClickTimeoutDiagnostic = () => Promise<ServerBrowserOperationError>;

const clickAmbiguity = async (
  page: Page,
  cdp: CDPSession | undefined,
  locator: Locator,
  count: number,
  signal: AbortSignal | undefined,
  timeoutMs: number,
) => {
  const fallback = describeClickAmbiguity(count, [], (name) => name);
  const message =
    cdp === undefined || timeoutMs <= 0
      ? fallback
      : await withReadBudget(
          { timeoutMs, signal },
          async (read) => {
            const fields = await read("candidate readers", () =>
              openReaders(page, cdp, { script: FIELD_VALUES_SCRIPT, isolatedOnly: true }),
            );
            const before = await read("field values before candidate read", () => fields.read());
            if (before.some((values) => values === undefined)) return fallback;
            const controls = await read("matching controls", () =>
              readMatchingControls(locator, count),
            );
            const after = await read("field values after candidate read", () =>
              fields.read(before),
            );
            // Accessible names can include a field's value. Only use the names if every
            // frame answered consistently on both sides of the read.
            if (JSON.stringify(after) !== JSON.stringify(before)) return fallback;
            const pattern = dottedPattern(
              after.flatMap((values) => values ?? []),
              { maskShortSubstrings: true },
            );
            return describeClickAmbiguity(count, controls, (name) =>
              pattern ? name.replace(pattern, MASKED_VALUE) : name,
            );
          },
          500,
        ).catch((cause) => {
          if (signal?.aborted) throw cause;
          return fallback;
        });
  return new ServerBrowserOperationError({ tag: "PreviewAutomationExecutionError", message });
};

/** Return when a dialog opens; waiting for the action to finish would block until dialog resolution. */
export const click = async (
  page: Page,
  input: PreviewAutomationClickInput,
  pointer: PointerReporter = noPointer,
  signal?: AbortSignal,
  onTimeout?: (diagnose: ClickTimeoutDiagnostic) => void,
  cdp?: CDPSession,
): Promise<{ readonly x: number; readonly y: number }> => {
  signal?.throwIfAborted();
  // One deadline across steps keeps the reply inside the broker's grace; Playwright reads 0 as none.
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = targetLocator(page, input);
  let stage: "target layout" | "pointer reporting" | "click" = "target layout";
  const layoutTimeoutMs = Math.min(remaining(), DEFAULT_READ_TIMEOUT_MS);
  if (locator !== null) {
    // The host may cancel at the shared deadline before this promise can report its failure.
    // It can still describe the reached stage, without extending the action or retrying it.
    onTimeout?.(async () => {
      const cause = new ServerBrowserOperationError({
        tag: "PreviewAutomationTimeoutError",
        message: "The browser operation exceeded its execution deadline.",
        detail: {
          stage,
          timeoutMs:
            stage === "target layout" ? layoutTimeoutMs : (input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        },
      });
      cause.name = "TimeoutError";
      return toOperationError(await namedTargetTimeout(locator, cause, { input, stage }));
    });
  }
  try {
    const point = await withReadBudget({ timeoutMs: layoutTimeoutMs, signal }, (read) =>
      read("target layout", () => targetPoint(page, locator, input, remaining, signal)),
    );
    stage = "pointer reporting";
    await pointer(point, "click");
    signal?.throwIfAborted();
    const options = { button: input.button ?? "left", clickCount: input.clickCount ?? 1 } as const;
    // API entry is an attempt, not proof that a DOM click was dispatched.
    stage = "click";
    const clicked =
      locator === null
        ? page.mouse.click(point.x, point.y, options)
        : locator.click({ ...options, timeout: remaining() });
    await orDialog(page, clicked, Function.constVoid);
    return point;
  } catch (cause) {
    if (locator === null) throw cause;
    const count = strictClickMatchCount(cause);
    // Leave enough of the action budget to return the refusal even if the optional read stalls.
    if (count !== undefined)
      throw await clickAmbiguity(page, cdp, locator, count, signal, deadline - Date.now() - 25);
    throw await namedTargetTimeout(locator, cause, { input, stage });
  }
};

/**
 * Playwright's timeout names neither the target nor why it waited. Counting only after the
 * wait failed keeps auto-wait intact, but the count describes the page after the timeout, not
 * what the click did: Playwright can dispatch the click and then time out waiting for the
 * navigation it started.
 */
const namedTargetTimeout = async (
  locator: Locator,
  cause: unknown,
  clickContext?: {
    readonly input: Pick<PreviewAutomationClickInput, "locator" | "selector">;
    readonly stage: "target layout" | "pointer reporting" | "click";
  },
) => {
  if (!(cause instanceof Error && cause.name === "TimeoutError")) return cause;
  // The host's reply must still beat the broker's short grace after the operation timeout.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const matches = await Promise.race([
    locator.count().catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), TARGET_COUNT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const detail =
    isServerBrowserOperationError(cause) &&
    typeof cause.detail === "object" &&
    cause.detail !== null
      ? cause.detail
      : {};
  const selector = clickContext?.input.locator ?? clickContext?.input.selector;
  const quotedTarget = JSON.stringify(selector ?? "");
  const targetLimit = clickContext?.stage === "click" ? 200 : 100;
  const target =
    quotedTarget.length > targetLimit
      ? `${quotedTarget.slice(0, targetLimit).replace(/[\uD800-\uDBFF]$/, "")}...`
      : quotedTarget;
  if (clickContext && clickContext.stage !== "click") {
    const { stage } = clickContext;
    const timeoutMs = "timeoutMs" in detail ? detail.timeoutMs : undefined;
    const layout = stage === "target layout" && typeof timeoutMs === "number";
    const lead = layout
      ? `Click not attempted: target layout did not finish within its ${timeoutMs}ms budget.`
      : "Click not attempted: timed out during pointer reporting.";
    const budget = layout
      ? timeoutMs === DEFAULT_READ_TIMEOUT_MS
        ? ` Target layout is capped at ${DEFAULT_READ_TIMEOUT_MS}ms; a longer action timeout will not extend it.`
        : ` The action timeout set this budget; a longer one allows target layout up to ${DEFAULT_READ_TIMEOUT_MS}ms.`
      : "";
    const scroll = layout
      ? "The page may have scrolled, and may still scroll as layout settles."
      : "The page may have scrolled.";
    const match =
      matches === undefined
        ? `Could not check whether ${target} matches an element; take a fresh snapshot before retrying.`
        : matches === 0
          ? `${target} matches no element now; take a fresh snapshot and use a locator from it.`
          : `${target} matches an element now; take a fresh snapshot before retrying.`;
    const message = `${lead}${budget} ${scroll} ${match}`;
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message,
      detail: { ...detail, stage, reason: message },
      cause,
    });
  }
  const reason =
    matches === undefined
      ? "The number of matches after the timeout is unknown."
      : matches === 0
        ? "No elements matched after the timeout. Take a fresh snapshot and use its locator."
        : `After the timeout, ${matches} element${matches === 1 ? "" : "s"} matched.`;
  const clickReason =
    matches === undefined
      ? `The click may have happened; check the page before retrying. Whether ${target} still matches an element is unknown.`
      : matches === 0
        ? `The click may have happened and removed its target or navigated; check the page before retrying. No element matches ${target} after the timeout; take a fresh snapshot and use its locator.`
        : `The click may have happened; check the page before retrying. ${target} still matches an element after the timeout.`;
  const message = withActionabilityReason(clickContext ? clickReason : reason, cause);
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message,
    detail: { ...detail, reason: message },
    cause,
  });
};

type FocusCandidate = EventTarget & {
  readonly tagName: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly isContentEditable?: boolean;
  readonly parentElement?: FocusCandidate | null;
  readonly shadowRoot?: { readonly activeElement: FocusCandidate | null } | null;
  readonly focus?: () => void;
  readonly ownerDocument?: {
    readonly defaultView?: {
      getSelection?: () => {
        readonly rangeCount: number;
        readonly anchorNode: unknown;
        removeAllRanges: () => void;
        addRange: (range: unknown) => void;
      } | null;
    } | null;
    createRange?: () => {
      selectNodeContents: (node: unknown) => void;
      collapse: (toStart: boolean) => void;
    };
  } | null;
  closest(selector: string): { readonly control?: FocusCandidate | null } | null;
  getRootNode(): { readonly activeElement?: FocusCandidate | null };
  contains(other: FocusCandidate): boolean;
};

// Serialized into the page's main world, so it must not reference module scope.
const textTarget = (target: FocusCandidate | null, fill = false) => {
  const editingHost = (node: FocusCandidate): FocusCandidate => {
    let host = node;
    while (host.parentElement?.isContentEditable) host = host.parentElement;
    return host;
  };
  // Resolve labels before fill, whose input event can move focus to another field.
  if (target && fill) {
    if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      return target;
    return target.closest("label")?.control ?? target;
  }
  let element =
    target ??
    (globalThis as unknown as { document: { activeElement: FocusCandidate | null } }).document
      .activeElement;
  if (target === null) {
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    // focusedTextTarget looks inside frames; an editable frame would pass as contentEditable here.
    if (element && ["IFRAME", "FRAME", "FENCEDFRAME", "OBJECT", "EMBED"].includes(element.tagName))
      return null;
  }
  if (element == null) return null;
  // Require an enabled, focused text target to avoid losing input or sending it to the previous field.
  const nonText = [
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
  ];
  const textControl =
    element.tagName === "TEXTAREA" ||
    (element.tagName === "INPUT" && !nonText.includes(element.type ?? "text"));
  if (!(textControl || element.isContentEditable)) return null;
  const host = textControl ? element : editingHost(element);
  if (host.disabled || host.readOnly) return null;
  host.focus?.();
  const active = host.getRootNode().activeElement;
  if (active == null || !(active === host || host.contains(active))) return null;
  if (textControl) return active;
  const caretScope = target ?? host;
  const doc = host.ownerDocument;
  const selection = doc?.defaultView?.getSelection?.();
  if (
    selection &&
    doc?.createRange &&
    (selection.rangeCount === 0 ||
      !(selection.anchorNode && caretScope.contains(selection.anchorNode as FocusCandidate)))
  ) {
    const range = doc.createRange();
    range.selectNodeContents(caretScope);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return active;
};

type FrameFocus = { activeElement: { focus?: () => void } | null };
type FrameSelection = {
  readonly rangeCount: number;
  getRangeAt: (index: number) => { cloneRange: () => unknown };
  removeAllRanges: () => void;
  addRange: (range: unknown) => void;
} | null;

// Focusing an element inside a cross-origin OOPIF in a hidden desktop tab does not always move
// the parent document's activeElement onto the <iframe>; focusing the frame chain top-down keeps
// main-frame focus aligned so CDP key routing reaches the child frame. Focusing an <iframe> resets
// the element focused inside it, so a frame already focused is left alone and the rest restored.
const focusFrameChain = async (page: Page, frame: Frame, remaining: () => number) => {
  const chain: Array<Frame> = [];
  for (let current: Frame | null = frame; current && current !== page.mainFrame();) {
    chain.push(current);
    current = current.parentFrame();
  }
  chain.reverse();
  await using saved = await pageAnswer(
    frame.evaluateHandle(() => {
      const scope = globalThis as unknown as {
        document: FrameFocus;
        getSelection: () => FrameSelection;
      };
      const selection = scope.getSelection();
      return {
        element: scope.document.activeElement,
        range: selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null,
      };
    }),
    remaining(),
  );
  let moved = false;
  for (const child of chain) {
    await using frameElement = await pageAnswer(child.frameElement(), remaining());
    const focused = await pageAnswer(
      frameElement.evaluate((element) => {
        const target = element as unknown as {
          focus?: () => void;
          ownerDocument: FrameFocus;
        };
        if (target.ownerDocument.activeElement === target) return false;
        target.focus?.();
        return true;
      }),
      remaining(),
    );
    moved ||= focused;
  }
  if (!moved) return;
  await pageAnswer(
    saved.evaluate(({ element, range }) => {
      element?.focus?.();
      const selection = (
        globalThis as unknown as { getSelection: () => FrameSelection }
      ).getSelection();
      if (range === null || selection === null) return;
      selection.removeAllRanges();
      selection.addRange(range);
    }),
    remaining(),
  );
};

// A frame still loading has no context to answer from, and one that does not answer at once is
// not where the agent is typing; it must not hold the key back for the whole deadline.
const FRAME_FOCUS_PROBE_MS = 500;

const activeTagName = (frame: Frame, remaining: () => number) =>
  pageAnswer(
    frame.evaluate(
      () =>
        (
          globalThis as unknown as {
            document: { activeElement: { readonly tagName: string } | null };
          }
        ).document.activeElement?.tagName ?? null,
    ),
    Math.min(remaining(), FRAME_FOCUS_PROBE_MS),
  ).catch(() => null);

const holdsFocus = (tagName: string | null) =>
  tagName !== null && tagName !== "BODY" && tagName !== "HTML";

// In a hidden desktop tab, a routed click into a cross-origin OOPIF can focus its editor without
// moving the parent's activeElement onto the <iframe>, so ask the frames. Chromium resets a frame's
// activeElement to <body> when the frame loses focus.
const focusedChildFrame = async (page: Page, remaining: () => number) => {
  const children = page
    .frames()
    .filter((frame) => frame !== page.mainFrame() && !frame.isDetached());
  const tags = await Promise.all(children.map((frame) => activeTagName(frame, remaining)));
  const focused = children.filter((_, index) => holdsFocus(tags[index] ?? null));
  // The focused frame's ancestors report its <iframe> as their activeElement.
  return focused.find((frame) => !focused.some((other) => other.parentFrame() === frame)) ?? null;
};

const focusedTextTarget = async (page: Page, remaining: () => number) => {
  const main = await pageAnswer(page.evaluateHandle(textTarget, null), remaining());
  if (main.asElement() || page.frames().length === 1) return main;
  await main.dispose().catch(Function.constVoid);
  const frame = await focusedChildFrame(page, remaining);
  if (frame === null) return null;
  await focusFrameChain(page, frame, remaining);
  return await pageAnswer(frame.evaluateHandle(textTarget, null), remaining());
};

// Playwright's own timeout covers finding the element, not a page that stops answering the evaluation.
const pageAnswer = async <A>(answer: Promise<A>, timeout: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `The page did not answer within ${timeout}ms. Check the field before retrying.`,
            detail: { timeoutMs: timeout },
          }),
        ),
      timeout,
    );
  });
  return await Promise.race([answer, expired]).finally(() => clearTimeout(timer));
};

// Chromium can redirect a key between keydown and beforeinput. On blur, block
// that edit in the page and notify the sender without polling across processes.
const guardTyping = (target: FocusCandidate | null, timeout: number) => {
  // fill selects the requested subtree, but the editing host receives focus.
  let field = target;
  if (field?.isContentEditable && field.tagName !== "INPUT" && field.tagName !== "TEXTAREA") {
    while (field.parentElement?.isContentEditable) field = field.parentElement;
  }
  const events = new AbortController();
  const signal = AbortSignal.any([events.signal, AbortSignal.timeout(timeout)]);
  const lost = Promise.withResolvers<void>();
  const view = globalThis as unknown as EventTarget;
  let blocked = false;
  let blurred = false;
  const editable = () => !blurred && field != null && !field.disabled && !field.readOnly;
  const preventRedirect = (event: Event) => {
    if (!event.isTrusted || editable()) return;
    blocked = true;
    event.preventDefault();
    event.stopImmediatePropagation();
    lost.resolve();
  };
  const options = { capture: true, signal };
  // Only watch for edits once fill has focused the target. Other inputs may
  // still be in use while Playwright waits for the field to become actionable.
  const arm = () => {
    view.addEventListener("keydown", preventRedirect, options);
    // A keydown that removes the field drops its character without a beforeinput.
    view.addEventListener("keypress", preventRedirect, options);
    view.addEventListener("beforeinput", preventRedirect, options);
    field?.addEventListener(
      "blur",
      () => {
        blurred = true;
        lost.resolve();
      },
      { ...options, once: true },
    );
  };
  const focused = () => field != null && field.getRootNode().activeElement === field;
  if (focused()) arm();
  else field?.addEventListener("focus", arm, { ...options, once: true });
  signal.addEventListener("abort", () => lost.resolve(), { once: true });
  return {
    lost: lost.promise,
    ready: () => !blocked && !signal.aborted && editable() && focused(),
    stop: () => {
      events.abort();
      return blocked;
    },
  };
};

export const type = async (page: Page, input: PreviewAutomationTypeInput, signal?: AbortSignal) => {
  signal?.throwIfAborted();
  // One deadline across steps keeps the reply inside the broker's grace; Playwright reads 0 as none.
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = targetLocator(page, input);
  const timeout = remaining();
  await using field =
    locator === null
      ? // A `*:focus` locator needs Playwright's utility world, which some desktop tabs never get.
        await focusedTextTarget(page, remaining)
      : await pageAnswer(locator.evaluateHandle(textTarget, input.clear, { timeout }), timeout);
  signal?.throwIfAborted();
  const element = field?.asElement() ?? null;
  if (!field || !element) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: "The target is not an enabled text field, so no text was typed.",
    });
  }
  if (locator !== null) {
    const ownerFrame = await pageAnswer(element.ownerFrame(), remaining());
    signal?.throwIfAborted();
    if (ownerFrame && ownerFrame !== page.mainFrame()) {
      await focusFrameChain(page, ownerFrame, remaining);
      signal?.throwIfAborted();
      if (!input.clear) {
        await pageAnswer(element.focus(), remaining());
      }
    }
  }

  if (input.clear && locator !== null) {
    // Pickers and sliders take a value such as 2026-01-31 only from fill, and some reject an empty one.
    const valueOnly = await pageAnswer(
      field.evaluate(
        (el) =>
          el?.tagName === "INPUT" &&
          ["color", "date", "datetime-local", "month", "range", "time", "week"].includes(
            el.type ?? "",
          ),
      ),
      remaining(),
    );
    signal?.throwIfAborted();
    if (valueOnly) {
      await element.fill(input.text, { timeout: remaining() });
      signal?.throwIfAborted();
      return;
    }
  }

  const guardTimeout = remaining();
  await using guard = await pageAnswer(
    field.evaluateHandle(guardTyping, guardTimeout),
    guardTimeout,
  );
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
  };
  void guard.evaluate((g) => g.lost).then(interrupt, interrupt);
  let sent = 0;
  const progress = () =>
    `Sent ${sent} of ${input.text.length} UTF-16 code units. Check the field before retrying.`;
  const lostFocus = () =>
    new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: `The target lost focus. ${progress()}`,
    });
  const checkDeadline = () => {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTimeoutError",
        message: progress(),
        detail: { timeoutMs, reason: progress() },
      });
    }
  };
  const requireFocus = async () => {
    checkDeadline();
    const ready = await pageAnswer(
      guard.evaluate((g) => g.ready()),
      remaining(),
    );
    signal?.throwIfAborted();
    if (!ready) throw lostFocus();
  };

  const stop = () => guard.evaluate((g) => g.stop());
  try {
    if (input.clear && locator !== null) {
      checkDeadline();
      await element.fill("", { timeout: remaining() });
    } else if (input.clear) {
      await requireFocus();
      await page.keyboard.press("ControlOrMeta+A");
      await requireFocus();
      await page.keyboard.press("Delete");
    }

    // A single keyboard.type call cannot be cancelled when focus leaves the frame.
    for (const [key] of input.text.matchAll(/[\r\n]+|./gsu)) {
      // A document cannot intercept events routed to a different frame.
      if (sent === 0 || page.frames().length > 1) await requireFocus();
      else checkDeadline();
      if (interrupted) throw lostFocus();
      if (key[0] === "\r" || key[0] === "\n") await page.keyboard.insertText(key);
      else await page.keyboard.type(key);
      sent += key.length;
    }
    signal?.throwIfAborted();
  } catch (cause) {
    // Preserve the original error even if the deadline passed or the page navigated.
    await pageAnswer(stop(), 100).catch(() => undefined);
    throw cause;
  }
  const blocked = await pageAnswer(stop(), remaining());
  signal?.throwIfAborted();
  if (blocked) throw lostFocus();
};

export const hover = async (
  page: Page,
  input: PreviewAutomationHoverInput,
  pointer: PointerReporter = noPointer,
  signal?: AbortSignal,
) => {
  signal?.throwIfAborted();
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = targetLocator(page, input);
  try {
    await pointer(await targetPoint(page, locator, input, remaining, signal), "move");
    signal?.throwIfAborted();
    if (locator === null) {
      await page.mouse.move(input.x ?? 0, input.y ?? 0);
      return;
    }
    await locator.hover({ timeout: remaining() });
  } catch (cause) {
    throw locator === null ? cause : await namedTargetTimeout(locator, cause);
  }
};

export const select = async (
  page: Page,
  input: PreviewAutomationSelectInput,
  signal?: AbortSignal,
): Promise<PreviewAutomationSelectResult> => {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = targetLocator(page, input)!;
  const options = await locator.evaluate(
    (element) =>
      element.tagName === "SELECT"
        ? Array.from(
            (element as unknown as { options: ArrayLike<{ value: string; label: string }> })
              .options,
            ({ value, label }) => ({ value, label }),
          )
        : null,
    undefined,
    { timeout: remaining() },
  );
  signal?.throwIfAborted();
  if (options === null)
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: "This element is not a <select>. Click a custom dropdown, then click its option.",
    });
  // A label match passes value and label: options can share a value, and Playwright matches labels
  // whitespace-normalized, so either alone can pick an earlier option.
  const choices = input.values.map((entry) => {
    if (options.some((option) => option.value === entry)) return { value: entry };
    const option =
      options.find((option) => option.label === entry) ??
      options.find((option) => option.label.trim() === entry.trim());
    return option && { value: option.value, label: option.label };
  });
  const resolved = choices.filter((choice) => choice !== undefined);
  // Playwright takes all strings or all objects, so an option not loaded yet sends resolved ones as values.
  return {
    selected: await locator.selectOption(
      resolved.length === choices.length
        ? resolved
        : choices.map((choice, index) => choice?.value ?? input.values[index]!),
      { timeout: remaining() },
    ),
  };
};

export const drag = async (
  page: Page,
  input: PreviewAutomationDragInput,
  pointer: PointerReporter = noPointer,
  signal?: AbortSignal,
) => {
  signal?.throwIfAborted();
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const source = targetLocator(page, { locator: input.source })!;
  const target = targetLocator(page, { locator: input.target })!;
  await pointer(await targetPoint(page, source, {}, remaining, signal), "move");
  signal?.throwIfAborted();
  // Observe drag rejection immediately; an unhandled rejection during cursor movement exits the server.
  // Chromium delivers a single move before dragstart; steps give the page mousemoves during the drag.
  const dragFailure = source.dragTo(target, { timeout: remaining(), steps: 5 }).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  const end = await target.boundingBox({ timeout: remaining() }).catch(() => null);
  if (end) await pointer({ x: end.x + end.width / 2, y: end.y + end.height / 2 }, "move");
  const failure = await dragFailure;
  if (failure) throw failure.error;
};

export const setInputFiles = async (
  page: Page,
  input: PreviewAutomationUploadInput,
  files: Parameters<Locator["setInputFiles"]>[0] = [...input.paths],
  signal?: AbortSignal,
) => {
  signal?.throwIfAborted();
  const locator = targetLocator(page, input);
  if (locator === null) return false;
  await locator.setInputFiles(files, { timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  return true;
};

export const press = async (
  page: Page,
  input: PreviewAutomationPressInput,
  { signal, timeoutMs = DEFAULT_TIMEOUT_MS }: ReadOptions = {},
) => {
  signal?.throwIfAborted();
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  if (page.frames().length > 1 && !holdsFocus(await activeTagName(page.mainFrame(), remaining))) {
    const frame = await focusedChildFrame(page, remaining);
    if (frame !== null) await focusFrameChain(page, frame, remaining);
  }
  signal?.throwIfAborted();
  if (Date.now() >= deadline) {
    const reason = "The page did not say in time where the focus is, so the key was not pressed.";
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: reason,
      detail: { reason },
    });
  }
  await page.keyboard.press([...(input.modifiers ?? []), input.key].join("+"));
};

export const scroll = async (
  page: Page,
  input: PreviewAutomationScrollInput,
  { signal, timeoutMs = DEFAULT_TIMEOUT_MS }: ReadOptions = {},
) => {
  signal?.throwIfAborted();
  const delta = [input.deltaX ?? 0, input.deltaY ?? 0] as const;
  const locator = targetLocator(page, input);
  if (locator === null) {
    // Page-side code is passed as source: the server compiles without DOM types.
    await page.evaluate(`scrollBy(${delta[0]}, ${delta[1]})`);
    return;
  }
  await locator.evaluate((element, [x, y]) => element.scrollBy(x, y), delta, {
    timeout: timeoutMs,
  });
};

const UNRESPONSIVE_SCRIPT_PROBE_MS = 1_000;

/**
 * A same-site navigation reuses the renderer, so it never commits while a page script holds it.
 * Call before starting the navigation: Chrome does not deliver a terminate once one is pending.
 */
export const stopUnresponsiveScript = async (cdp: CDPSession, budgetMs = Infinity) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answered = cdp.send("Runtime.evaluate", { expression: "0" }).then(
    () => true,
    () => true,
  );
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(budgetMs, UNRESPONSIVE_SCRIPT_PROBE_MS));
  });
  const responsive = await Promise.race([answered, expired]).finally(() => clearTimeout(timer));
  // Not awaited: a renderer blocked on something other than script may never acknowledge it.
  if (!responsive) void cdp.send("Runtime.terminateExecution").catch(Function.constVoid);
};

/** Terminate expired page scripts so a hung expression cannot block the tab's control queue. */
export const evaluate = async (
  cdp: CDPSession,
  input: PreviewAutomationEvaluateInput,
  { page, signal, ...options }: ReadOptions & { readonly page?: Page } = {},
) => {
  const dialog = page === undefined ? undefined : new AbortController();
  const readSignal =
    dialog && signal ? AbortSignal.any([signal, dialog.signal]) : (dialog?.signal ?? signal);
  const evaluateWithBudget = () =>
    withReadBudget(
      { ...options, signal: readSignal },
      async (read) => {
        const params = {
          expression: input.expression,
          awaitPromise: input.awaitPromise ?? true,
          returnByValue: true,
        };
        const runEvaluation = async (
          options: typeof params & { timeout: number; replMode?: true },
        ) => {
          const response = await cdp.send("Runtime.evaluate", options);
          // Chromium can return handles for thrown objects even with returnByValue.
          // Release them on arrival, including replies that arrive after the deadline.
          const handles = new Set([
            response.result.objectId,
            response.exceptionDetails?.exception?.objectId,
          ]);
          for (const objectId of handles) {
            if (objectId !== undefined)
              void cdp.send("Runtime.releaseObject", { objectId }).catch(Function.constVoid);
          }
          return response;
        };
        const classic = await read("Runtime.evaluate", (timeoutMs) =>
          runEvaluation({ ...params, timeout: timeoutMs }),
        );
        // replMode supports top-level await but leaves a trailing promise unawaited.
        // Retry only a parser rejection, which ran nothing; runtime failures must not rerun work.
        const failure = classic.exceptionDetails;
        const unparsed =
          failure?.exception?.className === "SyntaxError" &&
          failure.scriptId !== undefined &&
          failure.stackTrace === undefined;
        return unparsed && input.expression.includes("await")
          ? read("Runtime.evaluate", (timeoutMs) =>
              runEvaluation({ ...params, timeout: timeoutMs, replMode: true }),
            )
          : classic;
      },
      // awaitPromise is deliberate user work; honor the broker's explicit remaining budget.
      Number.POSITIVE_INFINITY,
    ).catch((cause: unknown) => {
      if (isServerBrowserOperationError(cause) && cause.tag === "PreviewAutomationTimeoutError")
        void cdp.send("Runtime.terminateExecution").catch(Function.constVoid);
      throw cause;
    });
  const result =
    page && dialog
      ? await orDialog(page, Promise.resolve().then(evaluateWithBudget), () => {
          // The script may resume when the dialog is answered. Cancel only its deadline.
          const interrupted = new BrowserControlInterrupted({
            message:
              "A browser dialog is pending. Read preview_status and use preview_dialog first.",
            reason: "dialogPending",
          });
          dialog.abort(interrupted);
          throw interrupted;
        })
      : await evaluateWithBudget();
  if (result.exceptionDetails) {
    const { exception, text } = result.exceptionDetails;
    // A thrown string, boolean or null has a value but no description.
    const thrown = exception && "value" in exception ? `${text} ${exception.value}` : text;
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: exception?.description ?? thrown,
    });
  }
  const value =
    "value" in result.result ? result.result.value : (result.result.description ?? null);
  const actualBytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
  if (actualBytes > MAX_EVALUATION_BYTES) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationResultTooLargeError",
      message: `Evaluation result is ${actualBytes} bytes; the limit is ${MAX_EVALUATION_BYTES}.`,
      detail: { maximumBytes: MAX_EVALUATION_BYTES },
    });
  }
  return value;
};

const frameHasText = (frame: Frame, text: string) =>
  frame
    .evaluate(`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`)
    .then((found) => found === true);

// A document can't tell that the <iframe> around it is hidden, and innerText then still returns its text.
const isFrameVisible = async (page: Page, frame: Frame) => {
  for (let current: Frame | null = frame; current && current !== page.mainFrame();) {
    await using element = await current.frameElement();
    if (!(await element.isVisible())) return false;
    current = current.parentFrame();
  }
  return true;
};

// A navigation can destroy a context mid-check; that counts as not yet.
const showsText = async (page: Page, text: string) => {
  const mainFrame = page.mainFrame();
  // Page.evaluate uses the main frame; keep the single-frame fast path.
  if (
    await page
      .evaluate(`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`)
      .then((found) => found === true)
      .catch(() => false)
  )
    return true;
  const found = await Promise.all(
    page
      .frames()
      .filter((frame) => frame !== mainFrame)
      .map((frame) =>
        // A frame that never answers must not keep the other conditions from being checked again.
        answered(
          frameHasText(frame, text).then((has) => has && isFrameVisible(page, frame)),
          FRAME_TEXT_PROBE_MS,
        ),
      ),
  );
  return found.includes(true);
};

export const waitFor = async (
  page: Page,
  input: PreviewAutomationWaitForInput,
  options: ReadOptions = {},
) =>
  withReadBudget(
    { ...options, timeoutMs: input.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
    async (read) => {
      const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const deadline = Date.now() + timeoutMs;
      const locator = targetLocator(page, input);
      const { text, urlIncludes } = input;
      const checks: Array<() => Promise<boolean>> = [];
      if (locator !== null) checks.push(async () => (await locator.count()) > 0);
      if (text !== undefined) checks.push(() => showsText(page, text));
      if (urlIncludes !== undefined) checks.push(async () => page.url().includes(urlIncludes));
      for (;;) {
        const results = await Promise.all(checks.map((check) => read("wait condition", check)));
        if (results.every(Boolean)) return;
        if (Date.now() >= deadline) {
          throw new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `Waited ${timeoutMs}ms without every condition holding.`,
          });
        }
        await read(
          "wait interval",
          () => new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS)),
        );
      }
    },
    Number.POSITIVE_INFINITY,
  );

const NET_ERROR_CODES: Readonly<Record<string, number>> = {
  ERR_FAILED: -2,
  ERR_TIMED_OUT: -7,
  ERR_CONNECTION_CLOSED: -100,
  ERR_CONNECTION_RESET: -101,
  ERR_CONNECTION_REFUSED: -102,
  ERR_NAME_NOT_RESOLVED: -105,
  ERR_INTERNET_DISCONNECTED: -106,
  ERR_ADDRESS_UNREACHABLE: -109,
  ERR_CERT_AUTHORITY_INVALID: -202,
  ERR_EMPTY_RESPONSE: -324,
};

export const parseNetError = (errorText: string) => {
  // Names can hold digits, as in ERR_HTTP2_PROTOCOL_ERROR.
  const description = /ERR_[A-Z\d_]+/.exec(errorText)?.[0] ?? errorText;
  return { description, code: NET_ERROR_CODES[description] ?? -2 };
};

/** How long a recorded agent cursor eases toward its target; actions wait for it before dispatching. */
export const RECORDING_CURSOR_GLIDE_MS = 300;

const recordingTemplate = rawAsset("preview/recordingEncoder.raw.js");

export const recordingEncoderScript = (frameRate: BrowserRecordingFrameRate) =>
  recordingTemplate.replace("__options__", () =>
    JSON.stringify({
      frameRate,
      glideMs: RECORDING_CURSOR_GLIDE_MS,
      maxBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    }),
  );
