---
area: seeing-the-work
title: Seeing what agents build
tier: prefer-ours
paths:
  - apps/server/src/preview/
  - apps/server/src/mcp/toolkits/preview/
  - apps/desktop/src/preview/
  - apps/web/src/browser/
  - apps/web/src/components/preview/
  - apps/web/src/components/files/WorkspaceBrowserPreview.tsx
  - apps/web/src/components/files/FilePreviewPanel.tsx
  - apps/web/src/components/files/BrowserDocumentFrame.tsx
  - apps/server/src/device/
  - apps/server/src/mcp/toolkits/device/
  - apps/web/src/components/device/
---

# Seeing what agents build

## Purpose

An agent can check its own work in a real browser or simulator without taking over the user's screen, and leave a prepared preview the user can open whenever they come back. The user can point at what they see and send it back to the agent.

## Intents

### Background browser for agent QA

- An agent can choose where its browser runs, the environment or a connected desktop, and the tool reports the host and profile it actually got.
- An agent can open a page in front of the user as the user's own tab, while the agent's own QA stays in a separate background tab.
- Everything else about agent browsing follows upstream: background tabs, reusing or opening a tab, when an agent may act on a tab a person is driving, clicks, typing, frames, recordings, and the reasons a click or a tab fails. Our code adds the two behaviours above through fork-owned modules, rather than replacing upstream's.

### Preview hosting and handoff links

- A preview an agent hands off stays usable until the user stops it, or archives or deletes the thread. Idle processes sleep and restart when the link or Browser panel is opened; sleeping is not expiry.
- Previews and documents an agent publishes are hosted by the environment that owns the thread, so the link works from any client, including remote and shared HTTPS access.
- The user can see which processes a thread is keeping alive and stop them.
- A broken preview asks the owning thread to recover it, from whichever client the user is on.
- Links to other threads opened from a preview go to that thread.

### Workspace file previews

- An open HTML preview keeps its scroll position and form input through agent edits and access renewal. Reload preview shows the latest version, even after a long reading session. A PDF preview reloads when the file changes or the user reloads it. Renewing access for the same PDF revision leaves the document open, and the in-app viewer restores the page, scroll position and zoom when it loads a new revision.
- If a lost connection interrupts authorization for an HTML preview, the preview retries when the environment reconnects. Reconnecting on its own leaves an already open HTML document in place.

### Browser profiles, import and annotations

- Named profiles keep their sign-ins across environments connected to the same desktop; Default and Incognito stay separate per environment.
- The user can select elements, mark regions or draw on a page, including inside same-origin frames, and send that with a screenshot to the conversation.

### Simulator and emulator devices

- Agents use simulators and emulators only where upstream's agent device access setting allows it, for that project. When access is turned off, running agents lose it on their next device request, and the credentials they were given stop working.
- A device an agent started is powered off when its thread settles, archives or is deleted, after a period without device commands, or when the server stops. Devices the user started, and devices another thread still holds, stay on.
- Everything else about devices follows upstream: hosts, discovery, booting, which thread holds a device and when an idle thread's claim is released. Our code adds the two behaviours above to upstream's, through fork-owned modules, rather than replacing upstream's.
