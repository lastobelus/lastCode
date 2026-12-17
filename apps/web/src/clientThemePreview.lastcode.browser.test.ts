import { expect, it } from "vite-plus/test";

import { createThemeCssOverlay, openThemeCssPreview } from "./themeCss";

it("creates a sanitized preview sheet usable by a separate thread document", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  using _frame = { [Symbol.dispose]: () => frame.remove() };
  const child = frame.contentDocument!;
  const view = child.defaultView!;
  const base = new view.CSSStyleSheet();
  base.replaceSync("body { color: rgb(1, 2, 3) }");
  child.adoptedStyleSheets = [base];

  const overlay = createThemeCssOverlay(
    "body { color: rgb(5, 6, 7); background-image: url(https://example.com/preview.png) }",
    child,
  );
  child.adoptedStyleSheets = [base, overlay];
  const style = view.getComputedStyle(child.body);
  expect(style.color).toBe("rgb(5, 6, 7)");
  expect(style.backgroundImage).toBe("none");

  child.adoptedStyleSheets = [base];
  expect(style.color).toBe("rgb(1, 2, 3)");
});

it("shares one preview between parent and side chat without changing a separate window", () => {
  const sharedFrame = document.createElement("iframe");
  const separateFrame = document.createElement("iframe");
  document.body.append(sharedFrame, separateFrame);
  using _frames = {
    [Symbol.dispose]: () => {
      sharedFrame.remove();
      separateFrame.remove();
    },
  };
  const shared = sharedFrame.contentDocument!;
  const separate = separateFrame.contentDocument!;
  const parent = openThemeCssPreview(shared);
  const side = openThemeCssPreview(shared);
  const other = openThemeCssPreview(separate);
  const orange = "body { outline: 4px solid orange }";
  const lime = "body { outline: 5px solid lime }";

  other.set(lime);
  parent.set(orange);
  expect(side.isActive()).toBe(true);
  expect(shared.defaultView!.getComputedStyle(shared.body).outlineWidth).toBe("4px");
  side.set(null);
  expect(parent.isActive()).toBe(false);
  expect(shared.defaultView!.getComputedStyle(shared.body).outlineStyle).toBe("none");
  expect(other.isActive()).toBe(true);
  expect(separate.defaultView!.getComputedStyle(separate.body).outlineWidth).toBe("5px");

  parent.set(orange);
  side.set(lime);
  expect(shared.adoptedStyleSheets).toHaveLength(1);
  parent.dispose();
  expect(shared.defaultView!.getComputedStyle(shared.body).outlineWidth).toBe("5px");
  side.dispose();
  expect(shared.adoptedStyleSheets).toHaveLength(0);
  expect(other.isActive()).toBe(true);
});
