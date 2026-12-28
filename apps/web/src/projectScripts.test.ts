import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import { describe, expect, it } from "vite-plus/test";

import { shortcutLabelForCommand } from "./keybindings";
import {
  decodeProjectScriptKeybindingRule,
  keybindingValueForCommand,
} from "./lib/projectScriptKeybindings";

import {
  buildProjectScript,
  commandForProjectScript,
  nextProjectScriptId,
  projectScriptIdFromCommand,
  releaseClaimedRoles,
} from "./projectScripts";

describe("projectScripts helpers", () => {
  it.each([false, true])("records agent resume only when enabled: %s", (allowAgentResume) => {
    const script = buildProjectScript("check", {
      name: "Check project",
      command: "pnpm test",
      icon: "test",
      runOnWorktreeCreate: false,
      waitForSetup: false,
      runOnSettle: false,
      previewUrl: null,
      autoOpenPreview: false,
      allowAgentResume,
    });
    if (allowAgentResume) expect(script.allowAgentResume).toBe(true);
    else expect(script).not.toHaveProperty("allowAgentResume");
  });

  it("builds and parses script run commands", () => {
    const command = commandForProjectScript("lint");
    expect(command).toBe("script.lint.run");
    expect(projectScriptIdFromCommand(command ?? "")).toBe("lint");

    expect(projectScriptIdFromCommand("script. lint .run")).toBeNull();
    expect(projectScriptIdFromCommand("terminal.toggle")).toBeNull();
  });

  it.each([
    "install-javascript-dependencies",
    "123e4567-e89b-42d3-a456-426614174000",
    "A",
    "a.b",
    "a b",
    "-a",
    "a".repeat(25),
  ])("round-trips supported external script ID %j", (id) => {
    const command = commandForProjectScript(id);
    expect(command).toBe(`script.${id}.run`);
    expect(projectScriptIdFromCommand(command ?? "")).toBe(id);
  });

  it.each(["", " ", " lint", "lint "])(
    "omits the shortcut for legacy script ID %j without crashing script menus",
    (id) => {
      const commands = ["lint", id, "test"].map(commandForProjectScript);
      expect(commands).toEqual(["script.lint.run", null, "script.test.run"]);
      expect(commands.map((command) => shortcutLabelForCommand([], command))).toEqual([
        null,
        null,
        null,
      ]);
    },
  );

  it("slugifies and dedupes project script ids", () => {
    expect(nextProjectScriptId("Run Tests", [])).toBe("run-tests");
    expect(nextProjectScriptId("Run Tests", ["run-tests"])).toBe("run-tests-2");
    expect(nextProjectScriptId("!!!", [])).toBe("script");
  });

  it("moves the setup and settle roles to the script that claims them", () => {
    const input = {
      name: "Next",
      command: "true",
      icon: "play",
      waitForSetup: false,
      previewUrl: null,
      autoOpenPreview: false,
    } as const;
    const holder = {
      id: "holder",
      name: "Holder",
      command: "true",
      icon: "play" as const,
      runOnWorktreeCreate: true,
      runOnSettle: true,
    };

    expect(
      releaseClaimedRoles(holder, { ...input, runOnWorktreeCreate: false, runOnSettle: true }),
    ).toMatchObject({ runOnWorktreeCreate: true, runOnSettle: false });
    expect(
      releaseClaimedRoles(holder, { ...input, runOnWorktreeCreate: true, runOnSettle: false }),
    ).toMatchObject({ runOnWorktreeCreate: false, runOnSettle: true });
    expect(
      releaseClaimedRoles(holder, { ...input, runOnWorktreeCreate: false, runOnSettle: false }),
    ).toBe(holder);
  });
});

describe("projectScriptKeybindings", () => {
  it("rejects invalid commands", () => {
    expect(() =>
      decodeProjectScriptKeybindingRule({
        keybinding: "mod+k",
        command: "script..run" as KeybindingCommand,
      }),
    ).toThrow(Error);
  });

  it("supports adding a shortcut to an externally supplied script ID", () => {
    const command = commandForProjectScript("install-javascript-dependencies");
    expect(keybindingValueForCommand([], command)).toBeNull();
    expect(decodeProjectScriptKeybindingRule({ keybinding: null, command })).toBeNull();
    expect(decodeProjectScriptKeybindingRule({ keybinding: "mod+k", command })).toEqual({
      key: "mod+k",
      command: "script.install-javascript-dependencies.run",
    });
  });

  it("can edit or delete an invalid script without assigning a shortcut", () => {
    const command = commandForProjectScript("");
    expect(command).toBeNull();
    expect(keybindingValueForCommand([], command)).toBeNull();
    expect(decodeProjectScriptKeybindingRule({ keybinding: null, command })).toBeNull();
    expect(() => decodeProjectScriptKeybindingRule({ keybinding: "mod+k", command })).toThrow(
      Error,
    );
  });
});
