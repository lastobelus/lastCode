import { expect, it } from "vite-plus/test";

import { createThemeCssOverlay } from "./themeCss";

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
