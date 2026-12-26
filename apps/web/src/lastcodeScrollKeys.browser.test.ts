// Each case is one row of the behaviour table in docs/lastcode/keyboard-scrolling.md.
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { attachTimelineViewport } from "./components/chat/timelineViewport";
import * as settings from "./hooks/useSettings";
import { startLastCodeScrollKeys } from "./lastcodeScrollKeys";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { registerCommands } from "./shortcuts/dispatcher";
import { primaryServerKeybindingsAtom } from "./state/server";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type * as Atom from "effect/reactivity/Atom";

vi.mock(import("./state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make([]) };
});

const FIXTURE = `
<div style="position: fixed; inset: 0; width: 400px; height: 400px; font: 16px/20px sans-serif">
  <section data-workspace-area="sidebar" tabindex="-1" style="position: absolute; left: 0; top: 0; width: 120px; height: 300px">
    <div data-slot="sidebar-inner" style="position: relative; height: 100%">
      <input data-testid="sidebar-search" style="height: 20px; width: 100px" />
      <div data-slot="scroll-area-viewport" data-testid="sidebar" style="height: 280px; overflow-y: auto">
        <div data-sidebar="content" style="height: 2000px">
          <button data-testid="sidebar-row">Thread</button>
          <div style="height: 180px"></div>
          <div data-testid="sidebar-inner-list" style="height: 60px; overflow-y: auto"><div style="height: 120px"></div></div>
        </div>
      </div>
      <button data-sidebar="rail" data-testid="rail" style="position: absolute; right: -4px; top: 0; width: 8px; height: 100%"></button>
    </div>
  </section>
  <div style="position: absolute; left: 130px; top: 0; width: 150px; height: 300px">
    <section data-workspace-area="conversation" data-testid="conversation-area" tabindex="-1" style="height: 300px">
      <div data-testid="timeline" data-workspace-focus-default tabindex="-1" style="height: 300px; overflow-y: auto">
        <div class="chat-markdown" style="height: 3000px; line-height: 20px">
          <div data-testid="landed-message" data-message-role="user" tabindex="-1">User message</div>
        </div>
      </div>
    </section>
    <div data-workspace-area="composer" data-chat-composer-overlay="true" style="position: absolute; left: 0; right: 0; bottom: 0; height: 60px">
      <div contenteditable="true" role="textbox" data-testid="composer" style="height: 40px">Draft</div>
    </div>
  </div>
  <div data-slot="popover-popup" data-open style="position: absolute; left: 290px; top: 0; width: 100px; height: 100px">
    <div data-testid="card" style="height: 100px; overflow-y: auto"><div style="height: 500px"></div></div>
  </div>
  <section data-workspace-area="settings" data-testid="settings-area" tabindex="-1" style="position: absolute; left: 290px; top: 110px; width: 100px; height: 80px">
    <div data-testid="settings" style="height: 80px; overflow-y: auto"><div style="height: 400px"></div></div>
  </section>
  <section data-workspace-area="terminal" data-testid="terminal-area" tabindex="-1" style="position: absolute; left: 290px; top: 200px; width: 100px; height: 90px">
    <div data-terminal-owner="drawer" style="height: 90px; overflow-y: auto">
      <textarea data-testid="terminal" style="height: 20px"></textarea><div style="height: 400px"></div>
    </div>
  </section>
  <div data-slot="menu-popup" data-open role="menu" style="position: absolute; left: 0; top: 310px; width: 120px; height: 40px">
    <button role="menuitem" data-testid="menu-item">Item</button>
  </div>
  <div role="dialog" aria-modal="true" style="position: absolute; left: 130px; top: 310px; width: 260px; height: 80px">
    <nav data-workspace-area="settings-nav" style="position: absolute; left: 0; width: 100px; height: 80px">
      <input data-testid="dialog-search" style="width: 90px" />
    </nav>
    <section data-workspace-area="settings" style="position: absolute; left: 110px; width: 150px; height: 80px">
      <div data-testid="dialog-content" style="height: 80px; overflow-y: auto"><div style="height: 400px"></div></div>
    </section>
  </div>
</div>`;

function setup() {
  const stack = new DisposableStack();
  const root = document.createElement("div");
  root.innerHTML = FIXTURE;
  document.body.append(root);
  stack.defer(() => root.remove());
  stack.defer(startLastCodeScrollKeys(document));
  const get = (testId: string) => root.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
  const pointAt = (element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    element.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerType: "mouse",
        clientX: box.left + Math.min(box.width / 2, 20),
        clientY: box.top + Math.min(box.height / 2, 40),
      }),
    );
  };
  const press = (key: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      composed: true,
      ...options,
    });
    let target: Element = document.activeElement ?? document.body;
    while (target.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
    target.dispatchEvent(event);
    return event;
  };
  return { get, pointAt, press, stack, [Symbol.dispose]: () => stack.dispose() };
}

describe("LastCode scroll keys", () => {
  it("scroll the pane under the pointer whatever has focus", () => {
    using dom = setup();
    const sidebar = dom.get("sidebar");
    const timeline = dom.get("timeline");
    for (const focus of [timeline, dom.get("sidebar-row"), document.body]) {
      sidebar.scrollTop = 0;
      if (focus === document.body) (document.activeElement as HTMLElement | null)?.blur();
      else focus.focus();
      dom.pointAt(sidebar);
      expect(dom.press("ArrowDown").defaultPrevented).toBe(true);
      expect(sidebar.scrollTop).toBe(40);
      expect(dom.press("PageDown").defaultPrevented).toBe(true);
      expect(sidebar.scrollTop).toBe(40 + 280 * 0.9);
      dom.press("ArrowUp");
      expect(sidebar.scrollTop).toBe(280 * 0.9);
      expect(timeline.scrollTop).toBe(0);
      expect(document.activeElement).toBe(focus);
    }
    sidebar.scrollTop = 0;
    dom.pointAt(dom.get("rail"));
    dom.press("ArrowDown");
    expect(sidebar.scrollTop).toBe(40);
    // Chrome beside the list, such as the sidebar's search header, scrolls the pane's list.
    dom.pointAt(dom.get("sidebar-search"));
    dom.press("ArrowDown");
    expect(sidebar.scrollTop).toBe(80);
  });

  it("let the composer keep its keys over its own conversation, and give them up over other panes", () => {
    using dom = setup();
    const sidebar = dom.get("sidebar");
    const timeline = dom.get("timeline");
    const card = dom.get("card");
    const composer = dom.get("composer");
    const editorKeydown = vi.fn();
    composer.addEventListener("keydown", editorKeydown);
    composer.focus();
    dom.pointAt(timeline);
    // The editor receives the keydown at the target, where it handles page handoff.
    const arrow = dom.press("ArrowUp");
    const page = dom.press("PageUp");
    expect(arrow.defaultPrevented).toBe(false);
    expect(page.defaultPrevented).toBe(false);
    expect(editorKeydown.mock.calls.map(([event]) => event)).toEqual([arrow, page]);
    expect(timeline.scrollTop).toBe(0);
    dom.pointAt(sidebar);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(true);
    expect(dom.press("PageDown").defaultPrevented).toBe(true);
    expect(editorKeydown).toHaveBeenCalledTimes(2);
    expect(sidebar.scrollTop).toBe(40 + 280 * 0.9);
    dom.pointAt(card);
    dom.press("ArrowDown");
    expect(card.scrollTop).toBe(40);
    // Focus inside the card with the pointer over nothing scrollable: the browser scrolls the card.
    card.tabIndex = -1;
    card.focus();
    dom.pointAt(dom.get("composer"));
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    dom.get("sidebar-search").focus();
    dom.pointAt(sidebar);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    // An editor inside a shadow root keeps its keys over its own pane.
    const settingsNode = dom.get("settings");
    const host = document.createElement("div");
    settingsNode.prepend(host);
    const shadowEditor = document.createElement("div");
    shadowEditor.contentEditable = "true";
    shadowEditor.textContent = "source";
    host.attachShadow({ mode: "open" }).append(shadowEditor);
    shadowEditor.focus();
    dom.pointAt(settingsNode);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    expect(settingsNode.scrollTop).toBe(0);
    // Areas inside one dialog are separate panes.
    const dialogContent = dom.get("dialog-content");
    dom.get("dialog-search").focus();
    dom.pointAt(dialogContent);
    expect(dom.press("PageDown").defaultPrevented).toBe(true);
    expect(dialogContent.scrollTop).toBe(80 * 0.9);
  });

  it("park the pointer for arrow keys after any other key until the mouse moves", () => {
    using dom = setup();
    const sidebar = dom.get("sidebar");
    dom.get("composer").focus();
    dom.pointAt(sidebar);
    dom.press("a");
    dom.press("Shift");
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    expect(sidebar.scrollTop).toBe(0);
    expect(dom.press("PageDown").defaultPrevented).toBe(true);
    expect(sidebar.scrollTop).toBe(280 * 0.9);
    dom.pointAt(sidebar);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(true);
    expect(sidebar.scrollTop).toBe(280 * 0.9 + 40);
  });

  it("leave keys to suggestion lists, the terminal, open menus, shortcuts and modified presses", () => {
    using dom = setup();
    const sidebar = dom.get("sidebar");
    const composer = dom.get("composer");
    composer.setAttribute("aria-activedescendant", "suggestion-1");
    composer.focus();
    dom.pointAt(sidebar);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    composer.removeAttribute("aria-activedescendant");
    dom.get("terminal").focus();
    dom.pointAt(sidebar);
    expect(dom.press("ArrowUp").defaultPrevented).toBe(false);
    dom.get("timeline").focus();
    dom.pointAt(dom.get("terminal"));
    expect(dom.press("PageDown").defaultPrevented).toBe(false);
    dom.get("menu-item").focus();
    dom.pointAt(sidebar);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    const recorder = document.createElement("input");
    recorder.dataset.keybindingCapture = "";
    dom.get("settings-area").append(recorder);
    recorder.focus();
    dom.pointAt(sidebar);
    expect(dom.press("PageDown").defaultPrevented).toBe(false);
    dom.get("timeline").focus();
    dom.pointAt(sidebar);
    for (const options of [
      { altKey: true },
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { isComposing: true },
      { keyCode: 229 },
    ]) {
      dom.pointAt(sidebar);
      expect(dom.press("ArrowDown", options).defaultPrevented).toBe(false);
    }
    expect(sidebar.scrollTop).toBe(0);
    const command = vi.fn();
    dom.stack.defer(
      registerCommands(
        { "chat.new": command },
        {
          keybindings: () => [
            {
              command: "chat.new",
              shortcut: {
                key: "pagedown",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: false,
              },
            },
          ],
        },
      ),
    );
    dom.pointAt(sidebar);
    dom.press("PageDown");
    expect(command).toHaveBeenCalledOnce();
    expect(sidebar.scrollTop).toBe(0);
    // Bindings whose handlers listen outside the dispatcher (thread navigation) also win.
    // The mock above makes the keybindings atom writable.
    const keybindings = primaryServerKeybindingsAtom as Atom.Writable<ResolvedKeybindingsConfig>;
    appAtomRegistry.set(
      keybindings,
      compileResolvedKeybindingsConfig([{ key: "arrowdown", command: "thread.next" }]),
    );
    dom.stack.defer(() => appAtomRegistry.set(keybindings, []));
    dom.pointAt(sidebar);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    expect(sidebar.scrollTop).toBe(0);
  });

  it("stop at the end of the pane under the pointer instead of moving another pane", () => {
    using dom = setup();
    const sidebar = dom.get("sidebar");
    const inner = dom.get("sidebar-inner-list");
    const card = dom.get("card");
    dom.get("timeline").focus();
    inner.scrollTop = inner.scrollHeight;
    dom.pointAt(inner);
    dom.press("ArrowDown");
    expect(sidebar.scrollTop).toBe(40);
    sidebar.scrollTop = sidebar.scrollHeight;
    dom.pointAt(sidebar);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(true);
    // With nothing left to scroll, a focused row in that pane keeps its own arrow navigation.
    dom.get("sidebar-row").focus({ preventScroll: true });
    dom.pointAt(sidebar);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    dom.get("timeline").focus();
    // A scroller that contains its overscroll stops the key, like the wheel.
    sidebar.scrollTop = 0;
    inner.style.overscrollBehaviorY = "contain";
    dom.pointAt(inner);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(true);
    expect(sidebar.scrollTop).toBe(0);
    card.scrollTop = card.scrollHeight;
    dom.pointAt(card);
    expect(dom.press("PageDown").defaultPrevented).toBe(true);
    // A pane whose content fits still stops the key, from its header too.
    const sidebarContent = sidebar.firstElementChild as HTMLElement;
    sidebarContent.style.height = "100px";
    (inner.firstElementChild as HTMLElement).style.height = "40px";
    dom.pointAt(dom.get("sidebar-search"));
    expect(dom.press("ArrowDown").defaultPrevented).toBe(true);
    sidebarContent.style.height = "2000px";
    (card.firstElementChild as HTMLElement).style.height = "50px";
    dom.pointAt(card);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(true);
    expect(dom.get("timeline").scrollTop).toBe(0);
  });

  it("releases timeline follow and pages the conversation above the composer", async () => {
    using dom = setup();
    const timelineNode = dom.get("timeline");
    const timeline = attachTimelineViewport(timelineNode);
    dom.stack.defer(() => timeline.dispose());
    const navigations: unknown[] = [];
    timeline.subscribe((navigation) => navigations.push(navigation));
    const visible = 300 - 60;
    dom.get("sidebar-row").focus();
    dom.pointAt(timelineNode);
    dom.press("ArrowDown");
    expect(timelineNode.scrollTop).toBe(40);
    dom.press("PageDown");
    expect(timelineNode.scrollTop).toBe(40 + visible - 20);
    expect(navigations).toEqual([
      { source: "key", key: "ArrowDown", direction: "down" },
      { source: "key", key: "PageDown", direction: "down" },
    ]);
    const previousSettings = settings.getClientSettings();
    dom.stack.defer(() => settings.__setClientSettingsForTests(previousSettings));
    settings.__setClientSettingsForTests({ ...previousSettings, pageScrollOverlapEnabled: false });
    dom.press("PageUp");
    expect(timelineNode.scrollTop).toBe(40 - 20);
    // With focus on the timeline the browser scrolls arrows itself; only paging is replaced.
    timelineNode.focus();
    dom.pointAt(timelineNode);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    expect(dom.press("PageDown").defaultPrevented).toBe(true);
    expect(timelineNode.scrollTop).toBe(20 + visible);
    const beforeArrowUp = timelineNode.scrollTop;
    await userEvent.keyboard("{ArrowUp}");
    await vi.waitFor(() => expect(timelineNode.scrollTop).toBeLessThan(beforeArrowUp));
  });

  it("scroll a focused workspace region's content when no pointer is known", () => {
    using dom = setup();
    const settingsNode = dom.get("settings");
    const timelineNode = dom.get("timeline");
    const timeline = attachTimelineViewport(timelineNode);
    dom.stack.defer(() => timeline.dispose());
    window.dispatchEvent(new Event("blur"));
    dom.get("settings-area").focus();
    expect(dom.press("PageDown").defaultPrevented).toBe(true);
    expect(settingsNode.scrollTop).toBe(80 * 0.9);
    dom.press("ArrowDown");
    expect(settingsNode.scrollTop).toBe(80 * 0.9 + 40);
    dom.get("conversation-area").focus();
    dom.press("PageDown");
    expect(timelineNode.scrollTop).toBe(300 - 60 - 20);
    timelineNode.focus();
    expect(dom.press("PageDown").defaultPrevented).toBe(true);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    dom.get("sidebar-row").focus();
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
    dom.get("terminal-area").focus();
    expect(dom.press("PageDown").defaultPrevented).toBe(false);
    // A touch tap forgets the mouse position.
    dom.get("sidebar-row").focus();
    dom.pointAt(dom.get("sidebar"));
    document.body.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }),
    );
    expect(dom.press("PageDown").defaultPrevented).toBe(false);
  });

  it("pages the conversation by its visible height after a keyboard jump to a user message", () => {
    using dom = setup();
    const node = dom.get("timeline");
    const timeline = attachTimelineViewport(node);
    dom.stack.defer(() => timeline.dispose());
    const message = dom.get("landed-message");
    message.focus();
    expect(dom.press("PageDown").defaultPrevented).toBe(true);
    expect(node.scrollTop).toBe(300 - 60 - 20);
    expect(document.activeElement).toBe(message);
    expect(dom.press("ArrowDown").defaultPrevented).toBe(false);
  });
});
