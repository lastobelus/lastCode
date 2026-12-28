import { getSchemaByResolvedExtensions, resolveExtensions } from "@tiptap/core";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import { buildDocJson } from "./lastcodeComposerSourceDoc";
import { composerSourceTextDirections } from "./lastcodeComposerSourceTextDirection";

const schema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      code: false,
    }),
  ]),
);

function directions(value: string) {
  const doc = ProseMirrorNode.fromJSON(
    schema,
    buildDocJson(value, (name) => ({ label: name, description: null })),
  );
  return composerSourceTextDirections(doc).blocks;
}

describe("composerSourceTextDirections", () => {
  it("gives a quote one direction without counting inline code", () => {
    expect(directions("> `React`\n> اختبر الدالة\n> وأضف تعليق")).toEqual(["rtl", "rtl", "rtl"]);
  });

  it("continues the line above until a line has letters", () => {
    expect(directions("اكتب الدالة\n\n42\nfix it")).toEqual(["rtl", "rtl", "rtl", "ltr"]);
  });

  it("keeps a code block left to right inside Arabic text", () => {
    expect(directions("اكتب الدالة\n```\n// احسب مجموع القيم هنا\n```\nثم اختبرها")).toEqual([
      "rtl",
      "ltr",
      "ltr",
      "ltr",
      "rtl",
    ]);
  });
});
