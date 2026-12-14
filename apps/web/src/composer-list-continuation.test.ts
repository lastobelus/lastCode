import { describe, expect, it } from "vite-plus/test";

import {
  listContinuationForEnter,
  listIndentForTab,
  listOutdentForTab,
  nextOrderedMarkerText,
} from "./composer-list-continuation";

function applyEdit(value: string, edit: { start: number; end: number; replacement: string }) {
  return value.slice(0, edit.start) + edit.replacement + value.slice(edit.end);
}

describe("composer list continuation", () => {
  it("continues bullets and keeps indentation", () => {
    expect(applyEdit("- foo", listContinuationForEnter("- foo", 5)!)).toBe("- foo\n- ");
    expect(applyEdit("  * foo", listContinuationForEnter("  * foo", 7)!)).toBe("  * foo\n  * ");
  });

  it("continues tasks unchecked", () => {
    expect(applyEdit("- [x] done", listContinuationForEnter("- [x] done", 10)!)).toBe(
      "- [x] done\n- [ ] ",
    );
  });

  it("splits mid-line items", () => {
    expect(applyEdit("1. foobar", listContinuationForEnter("1. foobar", 5)!)).toBe(
      "1. fo\n2. obar",
    );
  });

  it("does not treat a ten-digit number as a list marker", () => {
    expect(listContinuationForEnter("1234567890. foo", 15)).toBeNull();
  });

  it("exits the list on an empty item", () => {
    expect(applyEdit("1. foo\n2. ", listContinuationForEnter("1. foo\n2. ", 10)!)).toBe("1. foo\n");
    expect(applyEdit("- ", listContinuationForEnter("- ", 2)!)).toBe("");
    expect(applyEdit("1)\t", listContinuationForEnter("1)\t", 3)!)).toBe("");
    expect(applyEdit("- [ ] ", listContinuationForEnter("- [ ] ", 6)!)).toBe("");
    expect(applyEdit("* [ ] ", listContinuationForEnter("* [ ] ", 6)!)).toBe("");
    expect(applyEdit("1. [x] a\n2. [ ] ", listContinuationForEnter("1. [x] a\n2. [ ] ", 16)!)).toBe(
      "1. [x] a\n",
    );
  });

  it("lifts an empty nested item one level per press before leaving the list", () => {
    let value = "1. parent\n   1. child\n      1. ";
    for (const expected of [
      "1. parent\n   1. child\n   2. ",
      "1. parent\n   1. child\n2. ",
      "1. parent\n   1. child\n",
    ]) {
      value = applyEdit(value, listContinuationForEnter(value, value.length)!);
      expect(value).toBe(expected);
    }
  });
});

describe("composer list indentation", () => {
  // regression: #17124 Tab must nest a numbered item at its parent's content column
  it.each([
    ["1. parent\n2. child", "1. parent\n   1. child"],
    ["10. parent\n11. child", "10. parent\n    1. child"],
  ])("nests %j as a first child and keeps the caret on its text", (value, expected) => {
    const cursor = value.lastIndexOf("child") + 2;
    const edit = listIndentForTab(value, cursor, cursor)!;
    expect(applyEdit(value, edit)).toBe(expected);
    expect(edit.cursorAfter).toBe(expected.lastIndexOf("child") + 2);
  });

  it.each(["- parent\n- child", "1. parent\n2. child"])(
    "undoes Tab on %j with Shift+Tab and keeps the caret on its text",
    (value) => {
      const cursor = value.lastIndexOf("child") + 2;
      const nest = listIndentForTab(value, cursor, cursor)!;
      const nested = applyEdit(value, nest);
      const edit = listOutdentForTab(nested, nest.cursorAfter, nest.cursorAfter)!;
      expect(applyEdit(nested, edit)).toBe(value);
      expect(edit.cursorAfter).toBe(cursor);
    },
  );
});

describe("composer quote continuation", () => {
  it.each(["> ", ">", ">> ", "> > ", "  >  >\t ", ">\t"])(
    "continues the exact quote prefix %j",
    (prefix) => {
      const value = `${prefix}quoted text`;
      const edit = listContinuationForEnter(value, value.length);
      expect(edit).toEqual({
        start: value.length,
        end: value.length,
        replacement: `\n${prefix}`,
        cursorAfter: value.length + 1 + prefix.length,
      });
      expect(applyEdit(value, edit!)).toBe(`${value}\n${prefix}`);
    },
  );

  it("splits a quote in the middle without rewriting either side", () => {
    const value = "before\n  >  > quoted text\nafter";
    const cursor = value.indexOf("text");
    const edit = listContinuationForEnter(value, cursor);
    expect(applyEdit(value, edit!)).toBe("before\n  >  > quoted \n  >  > text\nafter");
  });

  it.each([">", "> ", ">   ", ">> ", "  > >\t "])(
    "exits every quote level on an empty %j line",
    (prefix) => {
      const value = `before\n${prefix}\nafter`;
      const cursor = value.indexOf("\nafter");
      const edit = listContinuationForEnter(value, cursor);
      expect(edit).toEqual({ start: 7, end: cursor, replacement: "", cursorAfter: 7 });
      expect(applyEdit(value, edit!)).toBe("before\n\nafter");
      expect(applyEdit(prefix, listContinuationForEnter(prefix, prefix.length)!)).toBe("");
    },
  );

  it("does not remove or split a quote prefix before the caret reaches its end", () => {
    const value = "  > >  text";
    for (const cursor of [0, 1, 2, 3, 4, 5, 6]) {
      expect(listContinuationForEnter(value, cursor)).toBeNull();
    }
    expect(listContinuationForEnter(value, 7)?.replacement).toBe("\n  > >  ");
    expect(listContinuationForEnter(">  ", 1)).toBeNull();
  });

  it("does not infer quotes from escaped, inline, or code-indented markers", () => {
    for (const value of ["\\> literal", "words > literal", "    > code", "\t> code"]) {
      expect(listContinuationForEnter(value, value.length)).toBeNull();
    }
  });

  it("refuses to split an inline chip inside a quote", () => {
    const value = "> > @README.md go";
    expect(listContinuationForEnter(value, value.indexOf("README") + 2)).toBeNull();
    const skill = "> 𑿝review go";
    expect(listContinuationForEnter(skill, skill.indexOf(" go") - 1)).toBeNull();
  });

  it.each([
    ["> - item", "> - item\n> - "],
    ["> > + item", "> > + item\n> > + "],
    ["  >  * item", "  >  * item\n  >  * "],
    ["> 09) item", "> 09) item\n> 10) "],
    ["> > 001. item", "> > 001. item\n> > 002. "],
    [">  - [X] done", ">  - [X] done\n>  - [ ] "],
  ])("continues the nested list in %j", (value, expected) => {
    const edit = listContinuationForEnter(value, value.length);
    expect(applyEdit(value, edit!)).toBe(expected);
  });

  it.each([
    ["> - ", "> "],
    ["> *", "> "],
    ["> 2. ", "> "],
    ["> - [x] ", "> "],
    ["> > + ", "> > "],
    ["  >  - [ ]\t", "  >  "],
  ])("exits an empty quoted list %j while keeping its quote", (value, expected) => {
    const edit = listContinuationForEnter(value, value.length);
    expect(applyEdit(value, edit!)).toBe(expected);
    expect(applyEdit(expected, listContinuationForEnter(expected, expected.length)!)).toBe("");
  });

  it("does not split a quoted list before the caret reaches the marker end", () => {
    const value = "> > - [ ] item";
    for (let cursor = 0; cursor < 10; cursor++) {
      expect(listContinuationForEnter(value, cursor)).toBeNull();
    }
    expect(listContinuationForEnter(value, 10)?.replacement).toBe("\n> > - [ ] ");
  });

  it("splits a quoted list in the middle without rewriting the remaining text", () => {
    const value = "before\n> 3) first second\nafter";
    const cursor = value.indexOf("second");
    const edit = listContinuationForEnter(value, cursor);
    expect(applyEdit(value, edit!)).toBe("before\n> 3) first \n> 4) second\nafter");
  });

  it("keeps Tab handling restricted to list items", () => {
    const value = "> quoted";
    expect(listIndentForTab(value, value.length, value.length)).toBeNull();
  });
});

describe("nextOrderedMarkerText", () => {
  it.each([
    ["1.", "2."],
    ["1)", "2)"],
  ])("counts %s up to %s", (marker, expected) => {
    expect(nextOrderedMarkerText(marker)).toBe(expected);
  });
});

describe("composer list renumbering", () => {
  // regression: #14332 continuing a numbered list must renumber following items only up to the list boundary
  it.each([
    ["a blank line", ""],
    ["a different delimiter", "1) other list"],
  ])("stops renumbering at %s", (_label, boundary) => {
    const value = `1. a\n2. b\n${boundary}\n3. untouched`;
    const edit = listContinuationForEnter(value, value.indexOf("\n"))!;
    expect(applyEdit(value, edit)).toBe(`1. a\n2. \n3. b\n${boundary}\n3. untouched`);
  });

  it("renumbers quoted siblings and stops when the quote ends", () => {
    const value = "> 1. first\n> 2. second\n> 03. third\noutside\n> 4. untouched";
    const edit = listContinuationForEnter(value, value.indexOf("\n"))!;
    expect(applyEdit(value, edit)).toBe(
      "> 1. first\n> 2. \n> 3. second\n> 04. third\noutside\n> 4. untouched",
    );
    expect(edit.cursorAfter).toBe("> 1. first\n> 2. ".length);
  });

  it("preserves multiline chip contents while renumbering surrounding items", () => {
    const value = '1. a\n2. @"file\n2. name" \n3. b';
    const edit = listContinuationForEnter(value, value.indexOf("\n"))!;
    expect(applyEdit(value, edit)).toBe('1. a\n2. \n3. @"file\n2. name" \n4. b');
  });
});
