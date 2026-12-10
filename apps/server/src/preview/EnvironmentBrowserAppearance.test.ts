import { expect, it, vi } from "vite-plus/test";

import { createEnvironmentBrowserAppearance } from "./EnvironmentBrowserAppearance.ts";

it("follows the controlling viewer, defers to a forced setting, and keeps the scheme across reattach", async () => {
  const emulateMedia = vi.fn(async () => {});
  const applyAppearance = createEnvironmentBrowserAppearance({ emulateMedia });
  const first = { id: "first", appearance: { scheme: "dark", order: 0 } } as const;
  const second = { id: "second", appearance: { scheme: "light", order: 1 } } as const;

  await applyAppearance("system", [], null);
  expect(emulateMedia).not.toHaveBeenCalled();
  await applyAppearance("system", [second], null);
  await applyAppearance("system", [second, first], null);
  await applyAppearance("system", [first, second], second.id);
  await applyAppearance("dark", [first, second], second.id);
  await applyAppearance("dark", [first, second], first.id);
  await applyAppearance("dark", [first, second], second.id);
  await applyAppearance("system", [first, second], second.id);
  await applyAppearance("system", [], null);
  await applyAppearance("system", [first], first.id);

  expect(emulateMedia.mock.calls).toEqual(
    ["light", "dark", "light", "dark", "light", "dark"].map((colorScheme) => [{ colorScheme }]),
  );
});
