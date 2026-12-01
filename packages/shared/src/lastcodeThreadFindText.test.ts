import { searchableMessageSegments, searchablePlanSegments } from "@t3tools/shared/threadFindText";
import { expect, it } from "vite-plus/test";

const assistantSegments = (text: string, cwd?: string) =>
  searchableMessageSegments({ role: "assistant", text, streaming: false }, cwd);

it("indexes descriptive labels with the file chip in parentheses", () => {
  expect(
    assistantSegments("[important description](/tmp/actual.ts). `/tmp/inline-example.ts:42`"),
  ).toEqual(["important description (actual.ts). inline-example.ts · L42"]);
  expect(assistantSegments("[label](src/main.ts#L3C2)", "/workspace/repo")).toEqual([
    "label (main.ts · L3:C2)",
  ]);
  expect(assistantSegments("[actual.ts](/tmp/actual.ts)")).toEqual(["actual.ts"]);
});

it("keeps disambiguating folders and line ranges inside the parentheses", () => {
  expect(
    assistantSegments(
      "[Read notes](src/notes.ts:42-64) and `test/notes.ts:42-64`",
      "/workspace/repo",
    ),
  ).toEqual(["Read notes (notes.ts · repo/src · L42–64) and notes.ts · repo/test · L42–64"]);
  expect(assistantSegments("[first](</tmp/one/a.ts >) and [second](</tmp/two/a.ts >)")).toEqual([
    "first (a.ts  · tmp/one) and second (a.ts  · tmp/two)",
  ]);
});

it("indexes file-label punctuation and visible prose without image alt text", () => {
  expect(assistantSegments("[![diagram](https://example.com/a.png)](/tmp/file.ts)")).toEqual([
    " (file.ts)",
  ]);
  expect(
    assistantSegments("[See ![hidden alt](https://example.com/a.png) now](/tmp/file.ts)"),
  ).toEqual(["See  now (file.ts)"]);
  expect(assistantSegments("[first\nsecond](/tmp/file.ts)")).toEqual(["first second (file.ts)"]);
  expect(assistantSegments("[first<br>second](/tmp/file.ts)")).toEqual(["first\nsecond (file.ts)"]);
});

it("indexes descriptive labels in plans using the displayed punctuation", () => {
  expect(searchablePlanSegments("[Read the notes](src/notes.ts)", "/workspace/repo")).toEqual([
    "Proposed plan",
    "Read the notes (notes.ts)",
  ]);
});
