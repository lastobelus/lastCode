import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { mSource, type M } from "gt-i18n";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  browserThreadLinkTarget,
  formatThreadLink,
  guessThreadLinkRef,
  hostedThreadLink,
  parseThreadLinkHref,
  parseThreadLinkReference,
  replaceThreadLinks,
  resolveThreadLinkRef,
  resolveThreadLinkReference,
  threadLinkCandidates,
  threadLinkLabelText,
  threadLinkRefs,
} from "./threadLinks.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import { relabelThreadLinks } from "./threadLinksCopy.ts";

const ref = (environmentId: string, threadId = "chat-1") => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});

const v1 = (threadId: string) => ({ environmentId: null, threadId: ThreadId.make(threadId) });
const local = EnvironmentId.make("local");
const titlesIn =
  (titles: Record<string, Record<string, string>>) =>
  ({ environmentId, threadId }: ScopedThreadRef) =>
    titles[environmentId]?.[threadId];
const japanese: M = (encodedMsg, options) => {
  const english = mSource(encodedMsg, options);
  return (
    english === "Thread no longer available" ? "スレッドは利用できなくなりました" : english
  ) as typeof english;
};

describe("legacy thread link destinations", () => {
  it("prefers the local literal id, then the local decoded id, over remote matches", () => {
    const source = ref("local", "provider%3A1");
    const decoded = ref("local", "provider:1");
    const remote = ref("remote", "provider%3A1");
    expect(resolveThreadLinkRef(source, [remote, decoded, source])).toEqual(source);
    expect(resolveThreadLinkRef(source, [remote, decoded])).toEqual(decoded);
  });

  it("opens the unique matching chat in another environment", () => {
    const destination = ref("remote");
    expect(resolveThreadLinkRef(ref("local"), [ref("local", "other-chat"), destination])).toEqual(
      destination,
    );
  });

  it("leaves ambiguous or missing destinations unresolved", () => {
    const source = ref("local", "provider%3A1");
    const literal = ref("remote", "provider%3A1");
    const decoded = ref("remote", "provider:1");
    expect(
      resolveThreadLinkRef(source, [literal, ref("other-remote", literal.threadId), decoded]),
    ).toBeNull();
    expect(
      resolveThreadLinkRef(source, [decoded, ref("other-remote", decoded.threadId)]),
    ).toBeNull();
    expect(resolveThreadLinkRef(source, [ref("remote", "other-chat")])).toBeNull();
  });
});

describe("legacy and scoped thread links", () => {
  it("round trips scoped IDs containing slashes, spaces, parentheses, and literal percent escapes", () => {
    const link = formatThreadLink(ref("team/west office", "team/thread%2F(one)"), "Title");
    expect(link).toBe("[Title](t3-thread://v2/team%2Fwest%20office/team%2Fthread%252F%28one%29)");
    const href = link.slice(link.indexOf("](") + 2, -1);
    const reference = parseThreadLinkReference(href);
    expect(reference).toEqual({
      environmentId: "team/west office",
      threadId: "team/thread%2F(one)",
      version: 2,
    });
    expect(relabelThreadLinks(link, local, () => "Renamed")).toBe(link.replace("Title", "Renamed"));
  });

  it("relabels legacy angle-bracket V2 destinations with a canonically encoded ID", () => {
    const thread = ref("there", "mcp:launch:qa)");
    const legacy = "[Original](<t3-thread://v2/there/mcp:launch:qa)>)";
    expect(threadLinkRefs(legacy, local)).toEqual([thread]);
    expect(relabelThreadLinks(legacy, local, () => "Renamed")).toBe(
      "[Renamed](t3-thread://v2/there/mcp%3Alaunch%3Aqa%29)",
    );
  });

  it("rejects invalid scoped V2 paths and percent escapes", () => {
    for (const href of [
      "t3-thread://v2/env/thread/extra",
      "t3-thread://v2/env",
      "t3-thread://v2//thread",
      "t3-thread://v2/env/",
      "t3-thread://v2/%ZZ/thread",
      "t3-thread://v2/env/%",
      "t3-thread://v2/env/%20",
    ]) {
      expect(parseThreadLinkReference(href)).toBeNull();
    }
  });

  it("does not apply legacy percent-decoding fallback to V2 IDs", () => {
    const reference = parseThreadLinkReference("t3-thread://v2/remote/literal%252Fid")!;
    const lookup = (id: string) => (id === "literal/id" ? "Different thread" : undefined);
    expect(resolveThreadLinkReference(reference, lookup)).toMatchObject({
      threadId: "literal%2Fid",
      environmentId: "remote",
      value: undefined,
    });
    expect(
      relabelThreadLinks("[Kept](t3-thread://v2/remote/literal%252Fid)", local, ({ threadId }) =>
        lookup(threadId),
      ),
    ).toBe("Kept");
    const link = parseThreadLinkHref("t3-thread://v2/remote/literal%252Fid")!;
    expect(threadLinkCandidates(link, local)).toEqual([ref("remote", "literal%2Fid")]);
    expect(guessThreadLinkRef(link, [ref("elsewhere", "literal%2Fid")])).toBeNull();
  });

  it("resolves legacy local slash paths, preferring an existing scoped V1 destination", () => {
    const reference = parseThreadLinkReference("t3-thread://v1/team/thread")!;
    const local = (id: string, env?: string) =>
      env === undefined && id === "team/thread" ? "Local" : undefined;
    expect(resolveThreadLinkReference(reference, local)).toMatchObject({
      threadId: "team/thread",
      environmentId: undefined,
      value: "Local",
    });
    const both = (id: string, env?: string) =>
      env === "team" && id === "thread" ? "" : local(id, env);
    expect(resolveThreadLinkReference(reference, both)).toMatchObject({
      threadId: "thread",
      environmentId: "team",
      value: "",
    });
    expect(
      relabelThreadLinks(
        "[Old](t3-thread://v1/team/thread)",
        EnvironmentId.make("local"),
        ({ threadId, environmentId }) =>
          local(threadId, environmentId === "local" ? undefined : environmentId),
      ),
    ).toBe("[Local](t3-thread://v1/team/thread)");
    const encodedLegacy = parseThreadLinkReference("t3-thread://v1/team/thread%3Aone")!;
    expect(
      resolveThreadLinkReference(encodedLegacy, (id, env) =>
        env === undefined && id === "team/thread:one" ? "Decoded local" : undefined,
      ),
    ).toMatchObject({
      threadId: "team/thread:one",
      environmentId: undefined,
      value: "Decoded local",
    });
  });

  it("keeps an uncached archived legacy slash ID local without changing its label", () => {
    const markdown = "[Archived task](t3-thread://v1/team/thread%3Aone)";
    const reference = parseThreadLinkReference("t3-thread://v1/team/thread%3Aone")!;
    expect(resolveThreadLinkReference(reference, () => undefined)).toEqual({
      threadId: "team/thread%3Aone",
      environmentId: undefined,
      value: undefined,
    });
    expect(relabelThreadLinks(markdown, local, () => undefined)).toBe(markdown);
    expect(relabelThreadLinks("<t3-thread://v1/team/thread%3Aone>", local, () => undefined)).toBe(
      "Thread no longer available",
    );
    const link = parseThreadLinkHref("t3-thread://v1/team/thread%3Aone")!;
    expect(threadLinkCandidates(link, local)).toEqual([
      ref("team", "thread%3Aone"),
      ref("team", "thread:one"),
      ref("local", "team/thread%3Aone"),
      ref("local", "team/thread:one"),
    ]);
  });

  it("keeps an uncached V2 archived thread in its explicit remote environment", () => {
    const markdown = "[Archived remote](t3-thread://v2/team%2Fwest/thread%2Ftask)";
    const reference = parseThreadLinkReference("t3-thread://v2/team%2Fwest/thread%2Ftask")!;
    expect(resolveThreadLinkReference(reference, () => undefined)).toEqual({
      threadId: "thread/task",
      environmentId: "team/west",
      value: undefined,
    });
    expect(relabelThreadLinks(markdown, local, () => undefined)).toBe("Archived remote");
  });

  it("leaves scoped V2 links in code spans and fences untouched", () => {
    const markdown =
      "[Old](t3-thread://v2/env/id) `[Old](t3-thread://v2/env/id)`\n```md\n[Old](t3-thread://v2/env/id)\n```";
    expect(relabelThreadLinks(markdown, local, () => "New")).toBe(
      markdown.replace("[Old]", "[New]"),
    );
  });
  it("takes the thread id verbatim, percent escapes included", () => {
    expect(parseThreadLinkHref("t3-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    expect(parseThreadLinkHref("t3-thread://v1/thread:delegated-task:mcp%3A1")).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://t3.codes")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/ ")).toBeNull();
  });

  it("round trips an environment-scoped reference without decoding its thread id", () => {
    const href = "t3-thread://v1/remote/thread:delegated:mcp%3A1";
    expect(parseThreadLinkReference(href)).toEqual({
      environmentId: "remote",
      threadId: "thread:delegated:mcp%3A1",
      version: 1,
      legacyThreadId: "remote/thread:delegated:mcp%3A1",
    });
    expect(parseThreadLinkHref(href)).toEqual({
      ...ref("remote", "thread:delegated:mcp%3A1"),
      version: 1,
      legacyThreadId: "remote/thread:delegated:mcp%3A1",
    });
    expect(formatThreadLink(ref("remote", "thread:delegated:mcp%3A1"), "Task")).toBe(
      "[Task](t3-thread://v2/remote/thread%3Adelegated%3Amcp%253A1)",
    );
    expect(parseThreadLinkReference("t3-thread://v1/local-thread")).toEqual({
      threadId: "local-thread",
      version: 1,
    });
    expect(parseThreadLinkReference("t3-thread://v1//thread")).toEqual({
      threadId: "/thread",
      version: 1,
    });
    expect(parseThreadLinkReference("t3-thread://v1/remote/")).toEqual({
      threadId: "remote/",
      version: 1,
    });
  });

  it("resolves titles and percent-decoded fallback only in the link's owning environment", () => {
    const titles = new Map([
      ["local:shared", "Local title"],
      ["remote:shared", "Remote title"],
      ["remote:thread:1", "Decoded remote"],
      ["remote:literal%3A1", "Literal remote"],
      ["local:missing", "Unrelated local thread"],
    ]);
    expect(
      relabelThreadLinks(
        [
          "[old](t3-thread://v1/shared)",
          "[old](t3-thread://v1/remote/shared)",
          "[old](t3-thread://v1/remote/thread%3A1)",
          "[old](t3-thread://v1/remote/literal%3A1)",
          "[Kept](t3-thread://v1/remote/missing)",
        ].join(" "),
        local,
        ({ threadId, environmentId }) => titles.get(`${environmentId}:${threadId}`),
      ),
    ).toBe(
      [
        "[Local title](t3-thread://v1/shared)",
        "[Remote title](t3-thread://v2/remote/shared)",
        "[Decoded remote](t3-thread://v2/remote/thread%3A1)",
        "[Literal remote](t3-thread://v2/remote/literal%253A1)",
        "[Kept](t3-thread://v1/remote/missing)",
      ].join(" "),
    );
  });

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
      "```md",
      "[old](t3-thread://v1/t1)",
      "```",
      "After [old](t3-thread://v1/t1)",
    ].join("\n");
    expect(relabelThreadLinks(markdown, local, () => "New")).toBe(
      [
        "Live [New](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
        "```md",
        "[old](t3-thread://v1/t1)",
        "```",
        "After [New](t3-thread://v1/t1)",
      ].join("\n"),
    );
  });

  it("writes the thread id verbatim so the link opens that exact thread", () => {
    const link = formatThreadLink(v1("thread:delegated-task:mcp%3A1"), "Fix");
    expect(link).toBe("[Fix](t3-thread://v1/thread:delegated-task:mcp%3A1)");
    expect(parseThreadLinkHref(link.slice(link.indexOf("](") + 2, -1))).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
  });

  it("formats a label that would otherwise break the Markdown link", () => {
    expect(formatThreadLink(v1("t1"), "Fix [ci] \\ build")).toBe(
      String.raw`[Fix \[ci\] \\ build](t3-thread://v1/t1)`,
    );
    expect(formatThreadLink(v1("t1"), " ] ")).toBe(String.raw`[\]](t3-thread://v1/t1)`);
    expect(formatThreadLink(v1("t1"), "   ")).toBe("<t3-thread://v1/t1>");
  });
});

describe("thread link destinations", () => {
  it("names a v1 link's thread in the message's environment, as written and then decoded", () => {
    expect(threadLinkCandidates(v1("provider%3A1"), local)).toEqual([
      ref("local", "provider%3A1"),
      ref("local", "provider:1"),
    ]);
  });

  it("opens a v2 link only in its own environment", () => {
    const there = ref("there", "a%3A1");
    expect(threadLinkCandidates(there, local)).toEqual([there]);
    expect(guessThreadLinkRef(there, [ref("elsewhere", "a%3A1"), ref("elsewhere", "a:1")])).toBe(
      null,
    );
  });
});

describe("thread links", () => {
  it("keeps V1 ids verbatim and decodes V2 segments once", () => {
    expect(parseThreadLinkHref("t3-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    expect(parseThreadLinkHref("t3-thread://v1/thread:delegated-task:mcp%3A1")).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
    expect(parseThreadLinkHref("t3-thread://v2/env-1/thread%3Aa%2Fb%253A1")).toEqual(
      ref("env-1", "thread:a/b%3A1"),
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://t3.codes")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/ ")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v2/env-1")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v2/env-1/")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v2//chat-1")).toBeNull();
  });

  it("titles a v2 link from its own environment and writes it with that title", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "<t3-thread://v2/there/t1> and [old](t3-thread://v2/local/t1)",
        local,
        title,
      ),
    ).toBe("[There](t3-thread://v2/there/t1) and [Here](t3-thread://v2/local/t1)");
  });

  it("reads an angle-bracketed destination as the labeled link, not an autolink", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "[old](<t3-thread://v2/there/t1>) and [older](<t3-thread://v2/local/t1>)",
        local,
        title,
      ),
    ).toBe("[There](t3-thread://v2/there/t1) and [Here](t3-thread://v2/local/t1)");
    expect(
      relabelThreadLinks("[Kept label](<t3-thread://v2/local/t1>)", local, () => undefined),
    ).toBe("Kept label");
    expect(threadLinkRefs("[a](<t3-thread://v2/there/t2>)", local)).toEqual([ref("there", "t2")]);
    for (const [threadId, destination] of [
      ["mcp:launch:qa(1)", "t3-thread://v2/there/mcp%3Alaunch%3Aqa%281%29"],
      ["mcp:launch:qa)", "t3-thread://v2/there/mcp%3Alaunch%3Aqa%29"],
    ]) {
      const thread = ref("there", threadId);
      const formatted = formatThreadLink(thread, "Original");
      expect(formatted).toBe(`[Original](${destination})`);
      for (const link of [formatted, `[Original](<t3-thread://v2/there/${threadId}>)`]) {
        expect(threadLinkRefs(link, local)).toEqual([thread]);
        expect(relabelThreadLinks(link, local, () => "Renamed")).toBe(`[Renamed](${destination})`);
        expect(relabelThreadLinks(link, local, () => undefined)).toBe("Original");
      }
    }
    for (const [threadId, encodedId] of [
      ["mcp:launch:qa(1)", "mcp%3Alaunch%3Aqa%281%29"],
      ["feature(a(b))", "feature%28a%28b%29%29"],
    ]) {
      const thread = ref("there", threadId);
      const unbracketed = `[Original](t3-thread://v2/there/${threadId})`;
      expect(threadLinkRefs(unbracketed, local)).toEqual([thread]);
      expect(relabelThreadLinks(unbracketed, local, () => "Renamed")).toBe(
        `[Renamed](t3-thread://v2/there/${encodedId})`,
      );
      expect(relabelThreadLinks(unbracketed, local, () => undefined)).toBe("Original");
    }
    expect(threadLinkRefs("[Original](t3-thread://v2/there/feature\\(test\\))", local)).toEqual([
      ref("there", "feature(test)"),
    ]);
    expect(
      relabelThreadLinks(
        "[Original](t3-thread://v2/there/feature\\(test\\))",
        local,
        () => undefined,
      ),
    ).toBe("Original");
    const unbalanced = "[Original](t3-thread://v2/there/feature(test)";
    expect(threadLinkRefs(unbalanced, local)).toEqual([]);
    expect(relabelThreadLinks(unbalanced, local, () => "Renamed")).toBe(unbalanced);
  });
  it("turns a v2 link it cannot resolve into plain text, never the raw link", () => {
    expect(
      relabelThreadLinks(
        "<t3-thread://v2/there/t1>, <t3-thread://v2/local/t1>, [Old title](t3-thread://v2/there/t1)",
        local,
        () => undefined,
      ),
    ).toBe("Thread on another machine, Thread no longer available, Old title");
    expect(relabelThreadLinks("[Old](t3-thread://v1/t1)", local, () => undefined)).toBe(
      "[Old](t3-thread://v1/t1)",
    );
    expect(relabelThreadLinks("See <t3-thread://v1/gone>", local, () => undefined, japanese)).toBe(
      "See スレッドは利用できなくなりました",
    );
  });

  it("shows a title with square brackets as written", () => {
    const relabeled = relabelThreadLinks(
      "See <t3-thread://v2/local/t1>",
      local,
      () => "[Project] Set up API key",
    );
    const text = (node: Nodes): string =>
      "value" in node ? node.value : "children" in node ? node.children.map(text).join("") : "";
    const links: string[] = [];
    const visit = (node: Nodes) => {
      if (node.type === "link") links.push(text(node));
      else if ("children" in node) node.children.forEach(visit);
    };
    visit(unified().use(remarkParse).parse(relabeled));
    expect(links).toEqual(["[Project] Set up API key"]);
  });

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
      "```md",
      "<t3-thread://v2/local/t1>",
      "```",
      "After <t3-thread://v2/local/t1>",
    ].join("\n");
    expect(relabelThreadLinks(markdown, local, () => "New")).toBe(
      [
        "Live [New](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
        "```md",
        "<t3-thread://v2/local/t1>",
        "```",
        "After [New](t3-thread://v2/local/t1)",
      ].join("\n"),
    );
    const nested = [
      "> > ```md",
      ">> <t3-thread://v2/local/t1>",
      ">>```",
      "> > <t3-thread://v2/local/t1>",
    ];
    expect(relabelThreadLinks(nested.join("\n"), local, () => "New")).toBe(
      [...nested.slice(0, 3), "> > [New](t3-thread://v2/local/t1)"].join("\n"),
    );
    const deepNested = "> > > > > ```\n> > > > > <t3-thread://v2/local/t1> ```";
    expect(relabelThreadLinks(deepNested, local, () => "New")).toBe(deepNested);
    const labels: Array<string | undefined> = [];
    const separated = "[Label\u2028> > example](t3-thread://v1/t1)";
    expect(replaceThreadLinks(separated, (_link, label) => void labels.push(label))).toBe(
      separated,
    );
    expect(labels).toEqual(["Label\u2028> > example"]);
    for (const escaped of ["\\``<t3-thread://v2/env-1/t1>`", "\\```<t3-thread://v2/env-1/t1>``"]) {
      expect(threadLinkRefs(escaped, local)).toEqual([]);
    }
    const indented = "    <t3-thread://v2/local/demo>\n\nSee <t3-thread://v2/local/prose>";
    expect(threadLinkRefs(indented, local)).toEqual([ref("local", "prose")]);
    expect(relabelThreadLinks(indented, local, () => "New")).toBe(
      "    <t3-thread://v2/local/demo>\n\nSee [New](t3-thread://v2/local/prose)",
    );
    expect(relabelThreadLinks("\t<t3-thread://v2/local/demo>", local, () => "New")).toBe(
      "\t<t3-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks(">     <t3-thread://v2/local/demo>", local, () => "New")).toBe(
      ">     <t3-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks("Intro\n    <t3-thread://v2/local/prose>", local, () => "New")).toBe(
      "Intro\n    [New](t3-thread://v2/local/prose)",
    );
    for (const eol of ["\n", "\r\n", "\r"]) {
      const unclosed = `Open \`tick${eol}${eol}See <t3-thread://v2/local/t1> \``;
      expect(threadLinkRefs(unclosed, local)).toEqual([ref("local", "t1")]);
      const closed = `Open \`tick${eol}See <t3-thread://v2/local/t1> \``;
      expect(threadLinkRefs(closed, local)).toEqual([]);
    }
    // Code spans and autolinks bind tighter than link brackets.
    for (const literal of [
      "See [label `](t3-thread://v2/local/t1)`",
      "[see <https://example.com/a](t3-thread://v2/local/t1)>",
    ]) {
      expect(relabelThreadLinks(literal, local, () => "New")).toBe(literal);
    }
    expect(
      relabelThreadLinks(
        "Note [x `a](b)` see <t3-thread://v2/local/t1> in `src/app.ts`",
        local,
        () => "New",
      ),
    ).toBe("Note [x `a](b)` see [New](t3-thread://v2/local/t1) in `src/app.ts`");
  });

  it("reads fences next to lists as Markdown does", () => {
    const link = (id: string) => `<t3-thread://v2/local/${id}>`;
    const refs = (lines: string[]) =>
      threadLinkRefs(lines.join("\n"), local).map(({ threadId }) => threadId);
    expect(refs(["- See " + link("item"), "```", link("code"), "```", link("after")])).toEqual([
      "item",
      "after",
    ]);
    // A list item's own fence ends with the item, so the next column-one fence opens new code.
    expect(refs(["- ```", "  " + link("code"), link("prose"), "```", link("late")])).toEqual([
      "prose",
    ]);
    // An HTML block runs to the next blank line and takes the first fence marker with it.
    expect(refs(["<div>", "```", "</div>", "", "- " + link("item"), "```", link("code")])).toEqual([
      "item",
    ]);
  });

  it("lists the threads a message's links can name, outside code", () => {
    expect(
      threadLinkRefs(
        "<t3-thread://v2/there/t1> [a](t3-thread://v1/t%3A2) `<t3-thread://v2/code/t3>`",
        local,
      ),
    ).toEqual([ref("there", "t1"), ref("local", "t%3A2"), ref("local", "t:2")]);
  });

  it("lists a message's thread links on runtimes whose matchAll omits named groups, such as Hermes", () => {
    const matchAll = String.prototype.matchAll;
    using _hermes = vi.spyOn(String.prototype, "matchAll").mockImplementation(function (
      this: string,
      regexp: RegExp,
    ) {
      return matchAll.call(this, regexp).map((match) => {
        delete match.groups;
        return match;
      });
    });
    expect(threadLinkRefs("<t3-thread://v2/local/t1> [a](t3-thread://v2/there/t2)", local)).toEqual(
      [ref("local", "t1"), ref("there", "t2")],
    );
  });

  it("keeps a title's backslashes and markup characters as written", () => {
    const title = String.raw`C:\*draft [x] snake\_case *em* C:\draft*notes*&copy;[x]`;
    const link = String.raw`[C:&#92;&#42;draft \[x\] snake\\\_case \*em\* C:&#92;draft&#42;notes&#42;&#38;copy;&#91;x&#93;](t3-thread://v2/there/t1)`;
    expect(formatThreadLink(ref("there", "t1"), title)).toBe(link);
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
    expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
    expect(relabelThreadLinks("<t3-thread://v2/there/t1>", local, () => title)).toBe(link);
    expect(relabelThreadLinks(link, local, () => title)).toBe(link);
  });

  it("keeps a title's pipes and dollar signs literal in a table cell with math on", () => {
    const title = "Audit | Fix $x + 1$ bug";
    const link = formatThreadLink(ref("there", "t1"), title);
    const table = parseMarkdownWithMath(`| Thread | Status |\n| --- | --- |\n| ${link} | done |`);
    expect(table.children[0]).toMatchObject({
      type: "table",
      children: [
        {},
        {
          children: [
            { children: [{ type: "link", children: [{ type: "text", value: title }] }] },
            { children: [{ type: "text", value: "done" }] },
          ],
        },
      ],
    });
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
  });

  it("keeps a link whose title ends a drive path with a backslash", () => {
    for (const title of ["C:\\draft\\", "C:\\", "C:\\*draft\\"]) {
      const link = relabelThreadLinks("<t3-thread://v2/there/t1>", local, () => title);
      expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
      expect(threadLinkLabelText(link.slice(1, link.lastIndexOf("](")))).toBe(title);
    }
  });

  it("escapes a written label once when it stands in for the title", () => {
    const written = String.raw`[\*draft\* \[Data\] back\\slash](t3-thread://v2/there/t1)`;
    expect(relabelThreadLinks(written, local, (_ref, label) => label)).toBe(written);
    expect(relabelThreadLinks(written, local, () => "")).toBe(written);
  });

  it("reads a written label as the text it shows when it stands in for the title", () => {
    const title = (_ref: ScopedThreadRef, label: string | undefined) => label;
    expect(
      relabelThreadLinks("[R&amp;D *notes* `v2`](t3-thread://v2/there/t1)", local, title),
    ).toBe("[R\\&D notes v2](t3-thread://v2/there/t1)");
    expect(relabelThreadLinks("[# Plan](t3-thread://v2/there/t1)", local, title)).toBe(
      "[# Plan](t3-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[first\\\nsecond](t3-thread://v2/there/t1)", local, title)).toBe(
      "[first second](t3-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[![Logo](logo.png)](t3-thread://v2/there/t1)", local, title)).toBe(
      "[Logo](t3-thread://v2/there/t1)",
    );
  });

  it("writes a titleless autolink that opens that exact thread", () => {
    const link = formatThreadLink(ref("env-1", "thread:delegated-task:mcp%3A1"));
    expect(link).toBe("<t3-thread://v2/env-1/thread%3Adelegated-task%3Amcp%253A1>");
    expect(parseThreadLinkHref(link.slice(1, -1))).toEqual(
      ref("env-1", "thread:delegated-task:mcp%3A1"),
    );
  });
});

describe("hosted thread links", () => {
  it("reads either thread route on an app origin, and nothing else there", () => {
    const origins = ["https://t3.example.com:8443"];
    const thread = { environmentId: "env-1", threadId: "thread-1", hosted: true };
    for (const path of ["/threads/env-1/thread-1", "/env-1/thread-1"]) {
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}`, origins)).toEqual(thread);
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}`)).toBeNull();
      expect(parseThreadLinkHref(`https://t3.example.com:9443${path}`, origins)).toBeNull();
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}?x=1`, origins)).toBeNull();
    }
    for (const path of ["/api/environment", "/settings/about", "/draft/draft-1", "/a/b/c"]) {
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}`, origins)).toBeNull();
    }
  });

  it("escapes every id character a sentence or path could claim, and reads it back", () => {
    const thread = ref("env.1", "thread:delegated/mcp%3A1.");
    const link = hostedThreadLink(thread);
    expect(link).toBe("https://app.t3.codes/threads/env%2E1/thread%3Adelegated%2Fmcp%253A1%2E");
    expect(parseThreadLinkHref(link)).toEqual({ ...thread, hosted: true });
    expect(hostedThreadLink(thread, "https://preview.t3.codes/")).toMatch(
      /^https:\/\/preview\.t3\.codes\/threads\//,
    );

    const literal = ref("local", "task%3A1");
    const literalUrl = hostedThreadLink(literal);
    expect(literalUrl).toBe("https://app.t3.codes/threads/local/task%253A1");
    expect(threadLinkCandidates(parseThreadLinkHref(literalUrl)!, local)).toEqual([literal]);
    expect(threadLinkRefs(literalUrl, local)).toEqual([literal]);
    expect(relabelThreadLinks(literalUrl, local, titlesIn({ local: { "task:1": "Other" } }))).toBe(
      "Thread no longer available",
    );
    expect(
      relabelThreadLinks(
        literalUrl,
        local,
        titlesIn({ local: { "task%3A1": "Literal", "task:1": "Other" } }),
      ),
    ).toBe("[Literal](t3-thread://v2/local/task%253A1)");
  });

  it("reads only a bare thread path on the hosted app", () => {
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1/thread-1")).toEqual({
      ...ref("env-1", "thread-1"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env.1/task.foo")).toEqual({
      ...ref("env.1", "task.foo"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.t3.codes/threads/local/task.")).toBeNull();
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1/thread-1?prompt=go")).toBeNull();
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1/thread-1/extra")).toBeNull();
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1")).toBeNull();
    expect(parseThreadLinkHref("https://app.t3.codes/env-1/thread-1")).toBeNull();
    expect(parseThreadLinkHref("https://evil.test/threads/env-1/thread-1")).toBeNull();
  });

  it("titles hosted links in every Markdown form and writes them as v2 links", () => {
    const title = titlesIn({ there: { t1: "There" }, local: { "task.foo": "Dotted" } });
    expect(
      relabelThreadLinks(
        [
          "See https://app.t3.codes/threads/there/t1.",
          "See https://app.t3.codes/threads/local/task.foo.",
          "Did you check https://app.t3.codes/threads/there/t1?",
          "(https://app.t3.codes/threads/there/t1?)",
          "https://app.t3.codes/threads/there/t1?.x",
          "[old](https://app.t3.codes/threads/there/t1)",
          "<https://app.t3.codes/threads/there/t1>",
          "`https://app.t3.codes/threads/there/t1`",
          "https://app.t3.codes/threads/there/t1?prompt=go",
          "https://app.t3.codes/threads/local/task.foo?prompt=go",
          "https://app.t3.codes/threads/local/task.foo/extra",
          "https://app.t3.codes/threads/local/mcp:launch:1234",
          "https://app.t3.codes/threads/there/t1+extra https://app.t3.codes/threads/there/t1&a=1",
          "https://app.t3.codes/threads/there/t1;v=2 https://app.t3.codes/threads/there/t1!v2",
          "[https://app.t3.codes/threads/there/t1] https://app.t3.codes/threads/there/t1。",
          'https://app.t3.codes/threads/there/t1&amp; https://app.t3.codes/threads/there/t1<a title="https://app.t3.codes/threads/there/t1">x</a>',
          "“https://app.t3.codes/threads/there/t1” https://app.t3.codes/threads/there/t1’s https://app.t3.codes/threads/there/t1… https://app.t3.codes/threads/there/t1🎉",
        ].join("\n"),
        local,
        title,
      ),
    ).toBe(
      [
        "See [There](t3-thread://v2/there/t1).",
        "See [Dotted](t3-thread://v2/local/task.foo).",
        "Did you check [There](t3-thread://v2/there/t1)?",
        "([There](t3-thread://v2/there/t1)?)",
        "https://app.t3.codes/threads/there/t1?.x",
        "[There](t3-thread://v2/there/t1)",
        "[There](t3-thread://v2/there/t1)",
        "`https://app.t3.codes/threads/there/t1`",
        "https://app.t3.codes/threads/there/t1?prompt=go",
        "https://app.t3.codes/threads/local/task.foo?prompt=go",
        "https://app.t3.codes/threads/local/task.foo/extra",
        "https://app.t3.codes/threads/local/mcp:launch:1234",
        "https://app.t3.codes/threads/there/t1+extra https://app.t3.codes/threads/there/t1&a=1",
        "https://app.t3.codes/threads/there/t1;v=2 https://app.t3.codes/threads/there/t1!v2",
        "[[There](t3-thread://v2/there/t1)] [There](t3-thread://v2/there/t1)。",
        '[There](t3-thread://v2/there/t1)&amp; [There](t3-thread://v2/there/t1)<a title="https://app.t3.codes/threads/there/t1">x</a>',
        "“[There](t3-thread://v2/there/t1)” [There](t3-thread://v2/there/t1)’s [There](t3-thread://v2/there/t1)… [There](t3-thread://v2/there/t1)🎉",
      ].join("\n"),
    );
    expect(
      relabelThreadLinks("https://app.t3.codes/threads/there/t1", local, () => undefined),
    ).toBe("Thread on another machine");
    expect(threadLinkRefs("Open https://app.t3.codes/threads/there/t%3A1", local)).toEqual([
      ref("there", "t:1"),
    ]);
    expect(threadLinkRefs("https://app.t3.codes/threads/local/task.foo", local)).toEqual([
      ref("local", "task.foo"),
    ]);
    expect(threadLinkRefs("|a|\n|-|\n|https://app.t3.codes/threads/local/t1|", local)).toEqual([
      ref("local", "t1"),
    ]);
    expect(threadLinkRefs("https://app.t3.codes/threads/local/task.foo?prompt=go", local)).toEqual(
      [],
    );
  });

  it("keeps relabeled links navigable when the thread id contains a space", () => {
    const linkUrl = (markdown: string) => {
      const paragraph = unified().use(remarkParse).parse(markdown).children[0];
      const node = paragraph?.type === "paragraph" ? paragraph.children[0] : undefined;
      return node?.type === "link" ? node.url : undefined;
    };
    const thread = ref("local", "work item");
    const titles = titlesIn({ local: { "work item": "Review", "work%20item": "Encoded" } });

    const relabeled = relabelThreadLinks(hostedThreadLink(thread), local, titles);
    expect(linkUrl(relabeled)).toBe("t3-thread://v2/local/work%20item");
    expect(parseThreadLinkHref(linkUrl(relabeled) ?? "")).toEqual(thread);
    expect(threadLinkRefs(relabeled, local)).toEqual([thread]);

    const v1Relabeled = relabelThreadLinks("[old](t3-thread://v1/work%20item)", local, titles);
    expect(linkUrl(v1Relabeled)).toBe("t3-thread://v1/work%20item");
    expect(formatThreadLink(v1("work item"))).toBe("<t3-thread://v1/work%20item>");
  });
});

describe("Browser link destinations", () => {
  it("keeps missing explicit targets and reuses legacy resolution", () => {
    const environmentId = EnvironmentId.make("source");
    const target = {
      environmentId: EnvironmentId.make("linked"),
      threadId: ThreadId.make("mcp:thread"),
    };
    expect(
      browserThreadLinkTarget("t3-thread://v2/linked/unknown", environmentId, [target]),
    ).toEqual({ environmentId: "linked", threadId: "unknown" });
    expect(browserThreadLinkTarget("t3-thread://v1/mcp:thread", environmentId, [target])).toEqual(
      target,
    );
    expect(browserThreadLinkTarget("t3-thread://v1/unknown", environmentId, [target])).toEqual({
      environmentId,
      threadId: "unknown",
    });
    expect(browserThreadLinkTarget("https://app.t3.codes/settings", environmentId, [])).toBeNull();
    expect(browserThreadLinkTarget("t3-thread://v2/linked/%ZZ", environmentId, [])).toBeNull();
  });
});
