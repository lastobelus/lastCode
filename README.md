# LastCode

LastCode is a fork of [T3 Code](https://github.com/pingdotgg/t3code). It is public because its source is open, but in practice it is private: one maintainer builds it for their own daily use. It has no releases, no binaries, no support and no roadmap. Its issues and pull requests are the maintainer's own work tracking, and it doesn't solicit outside contributions. You are welcome to read it, borrow from it or fork it. Expect to own whatever you take.

LastCode is unofficial and is not affiliated with or endorsed by T3 Tools, Inc. Thank you to T3 Code's creators and maintainers for building it in the open and making this fork possible.

## What LastCode adds

LastCode is built for one person overseeing many agents at once: agents that launch, brief and wait on other agents, across several projects and machines. T3 Code provides the orchestration primitives and [linked environments](./docs/user/remote-access.md#link-another-environment); LastCode adds the ownership, attribution and oversight that make that workable day to day.

- **Orchestration across projects and machines.** A thread an agent launches belongs to the thread that launched it, even when it runs in another project or on a linked machine. It appears under its owner, or in a collapsed group named after its owner in another project, and can be [promoted or returned](./docs/user/thread-sidebar.md#ownership-of-agent-created-threads) later. A message one agent sends another arrives as an attributed agent card that links to the sender thread and shows its status, not as a message from you; agents can do this from their shell too, with [thread tools](./docs/user/codex-thread-tools.md). Thread reads route to whichever machine owns the thread, and delegated work can get its own worktree on a linked machine.
- **A sidebar for oversight.** The optional [LastCode sidebar](./docs/user/thread-sidebar.md#choose-the-lastcode-sidebar) shows each project as a tree of thread families, so an orchestrator's children sit under it with a family status and child count. Configurable status icons, a compact scale and per-machine environment icons make dozens of running threads scannable. [Annotations](./docs/user/thread-sidebar.md#thread-annotations-in-lastcode) keep a thread's current purpose visible and can hide it until a pull request merges, another thread is archived, a new build is installed or a set time arrives. [Family archive](./docs/user/thread-sidebar.md#archive-and-restore-a-thread-family) closes or restores a whole family, including work on linked machines, after listing anything still running or unread, and can ask the responsible agent whether stuck work is finished. The upstream inbox sidebar stays the default.
- **Open asks (OpenDocket).** An agent that needs a decision or an action from you records it once as an [open ask](./docs/user/open-asks.md). The thread's open asks stay above the composer, so they don't have to be repeated in every report. See [OpenDocket](#opendocket).
- **Live dashboards (companion project).** Coordinating agents publish progress pages and keep them current by posting data, using [Dopamine](https://github.com/lastobelus/dopamine). LastCode adds a Dashboards button that opens a project's dashboard hub in the side panel and reuses its tab. Dopamine is a separate project with its own setup.
- **Workspace and storage.** Inactive worktrees can be suspended, which saves their local work and puts the checkout away without archiving the conversation, then restored later. Scheduled [storage cleanup](./docs/user/project-settings.md#storage-cleanup) reclaims dependencies and build output that can be reinstalled. An [environment pause](./docs/user/thread-sidebar.md#pause-before-going-offline) asks every active thread to stop before you take a machine offline and resumes them afterwards.
- **Agent-served previews.** Pages and dev servers an agent starts for review get [managed hosting](./docs/lastcode/preview-handoffs.md) that outlives the agent's turn and cleans up after itself.
- **Side-by-side install.** LastCode installs as its own app with separate state, so it runs next to T3 Code. A one-time [settings import](./docs/lastcode/settings-import.md) copies what you choose from T3 Code. [Local nightly updates](./docs/lastcode/local-nightly-updates.md) follow T3 Code's nightly releases and build LastCode revisions on your machine.

### OpenDocket

A thread that coordinates other agents usually reports each time one of them finishes or sends it a message. The few things it needs from you tend to be repeated at the end of every report, and finding where one came from means scrolling back. This matters even more when other threads are messaging the one you are working in. LastCode collapses each incoming agent message to one agent-summarized line, but the thread's responses to those messages can still put pages of chat between one of your messages and the next.

OpenDocket, labelled **Open asks** in the app, gives each thread a list of what it needs from you. [Get started with open asks](./docs/user/open-asks.md#get-started) covers setup and basic use.

- **Recording.** The agent opens an ask with a tool, marks it ready or waiting on something, and updates or closes it as things change. It is given its current list and told to leave unchanged asks out of its reports. If it repeats a request without recording it, LastCode can draft the ask for it to keep, rewrite or drop.
- **Answering.** Opening an ask above the composer shows the exchange it came from, and your next message goes to the agent as a reply to that ask. **Yes** and **No** send just that word and leave your draft alone.

It is meant to be used with other parts of LastCode and T3 Code:

- **Agents running other agents.** When one thread is waiting on an approval in another, such as a thread it launched, its ask can link to that approval, even on a linked machine. If your connection can answer it, you approve or decline from the ask without switching threads.
- **The LastCode sidebar.** Each thread shows how many asks are ready for you, a filter shows only those threads, and a thread's hover card lists its asks and lets you answer many of them there, or open a particular ask in the thread.
- **Side chats.** Start a message with `/btw` or `/side` to ask about an open ask in a [side chat](./docs/user/thread-sidebar.md#side-chats). The ask stays open for your answer.
- **Dashboards.** A dashboard suits progress you want to follow and has to be set up. Open asks cover decisions and are there in every thread.
- **A reporting rule.** OpenDocket is tuned to work with guidance in your `AGENTS.md` that has every report end with a short labelled list of what the agent needs from you. LastCode only looks for repeated requests in that list. The guide has [example guidance](./docs/user/open-asks.md#add-a-reporting-rule) to copy.

OpenDocket depends on the agent recording its asks. In small tests, the larger models used for coordinating threads usually did this, and the cheapest models at low effort did not open one before their first report. The mobile clients in this repository show asks but can't answer them.

## Before you use it

- **It is built for one person's setup.** Features appear, change and disappear as the maintainer's needs change, without notice or migration guides. Nothing is promised to stay.
- **Desktop builds are macOS only, for Apple Silicon and Intel.** The documented setup builds on Apple Silicon. [Intel builds](./docs/lastcode/release.md#intel-dmg-build-publication) are made on GitHub-hosted runners, only for versions that already passed full CI on Apple Silicon. The server also runs on Linux; Windows is unsupported.
- **Mobile is untested.** The maintainer doesn't currently use the mobile apps and doesn't know whether, or how badly, LastCode has broken them. LastCode changes the server, the shared client code and the mobile app itself, and beyond automated tests, nobody checks that a phone still works against a LastCode server. There are no LastCode mobile builds: the App Store and Google Play apps are T3 Code's, and they don't show LastCode-only features.
- **Setup takes over a fork.** Installation builds from source and installs a background service that rebases LastCode onto each T3 Code nightly and pushes tags and branches to your `origin`. That is a working fork you maintain, not a download.
- **It tracks T3 Code nightly, a day or more behind.** LastCode follows T3 Code's nightly builds, not its stable releases, so it carries upstream changes that haven't reached a release yet. Each nightly is rebased in automatically, but a rebase that conflicts stalls until someone repairs it, so LastCode can trail the latest nightly by a day or more.
- **It carries more risk.** Agents get more reach than they do in T3 Code: they can launch, message and archive other threads, suspend worktrees, clean up storage and wake on events. This adds security-sensitive surface and more ways for an agent to delete or mangle data on your machine, and it has not been exhaustively reviewed for either. For the smaller upstream surface and its supported release path, use [T3 Code](https://github.com/pingdotgg/t3code).
- **It is large.** As of November 2026 LastCode adds roughly 165,000 lines of non-test code and 270,000 lines of tests and fixtures on top of T3 Code. A sizeable share of that is tooling whose only job is keeping the fork current. Little of it is headed upstream: T3 Code accepts small, focused fixes, and most of this work is larger features.

## Install LastCode alongside T3 Code

LastCode is currently a personal source-build workflow for Apple Silicon macOS, not a public binary distribution. It installs as `/Applications/LastCode.app` and keeps its bundle identity, application state (`~/.lastcode`), Electron profile, single-instance lock, and URL schemes separate from T3 Code. Both apps can therefore remain installed and run on the same Mac.

The setup provisions a checkpoint/release coordinator for a writable GitHub
fork, including a dedicated automation worktree and a managed macOS service.
Deployment configuration supplies the service cadence. The coordinator pushes
checkpoint and revision tags, promotes `lastcode/main` when no LastCode pull
request is open, and mirrors upstream `main`, so do not install it against an
`origin` you do not intend to update.

After installing Git, [GitHub CLI](https://cli.github.com/), [mise](https://mise.jdx.dev/), [Vite+](https://viteplus.dev/guide/), and [fzf](https://github.com/junegunn/fzf), fork this repository and run:

```bash
git clone git@github.com:YOUR_GITHUB_USER/LastCode.git ~/projects/lastCode
cd ~/projects/lastCode
git switch lastcode/main
git remote add upstream https://github.com/pingdotgg/t3code.git
mise exec node@26.15.1 -- node scripts/lastcode-setup.mjs \
  --enable-nightly-writes \
  --checkpoint-interval-seconds "$LASTCODE_CHECKPOINT_INTERVAL_SECONDS"
```

Deployment configuration must set `LASTCODE_CHECKPOINT_INTERVAL_SECONDS` to a
positive integer before running the setup command.

When `lastcode-checkpoints --verbose` shows a ready installable, build and install the first app:

```bash
lastcode-build
lastcode-install
```

The full setup guide explains the remote-write boundary, initial ad-hoc-signed build, settings import, runtime isolation, updater opt-in, and uninstall commands: [Set up LastCode alongside T3 Code](./docs/lastcode/setup.md).

## About T3 Code

Everything below is [T3 Code's own README](https://github.com/pingdotgg/t3code#readme), carried over from upstream unchanged and refreshed with each nightly. Its download and install links get you T3 Code, not LastCode.

<p align="center">
  <a href="https://t3.codes">
    <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="T3 Code logo" />
  </a>
</p>

<h1 align="center">T3 Code</h1>

<p align="center">The open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://t3.codes/download"><strong>Download</strong></a> ·
  <a href="https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824">iOS</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.t3tools.t3code">Android</a> ·
  <a href="https://app.t3.codes">Web</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://discord.gg/jn4EGJjrvv">Discord</a>
</p>

<p align="center">
  <a href="https://t3.codes">
    <img src="./.github/readme/hero.webp" width="100%" alt="T3 Code on desktop with a finished Claude thread, next to the phone app asking to approve a command from Codex" />
  </a>
</p>

T3 Code runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, T3 Code can control it.

## Install T3 Code

## What you get

- **Your subscriptions.** T3 Code does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads. There are apps for iOS and Android.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or [T3 Connect](./docs/user/remote-access.md).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here. We measure it, and we treat a dropped frame as a bug.
- **Open.** Source code is MIT licensed. If you don't like something, fork it under your own branding (see [Trademarks and forks](#trademarks-and-forks)).

## Install

### Desktop app

[Download T3 Code](https://t3.codes/download) for macOS, Windows, or Linux. You can also use a package manager:

| Platform       | Command                                                              |
| -------------- | -------------------------------------------------------------------- |
| macOS          | `brew install --cask t3-code`                                        |
| Windows        | `winget install T3Tools.T3Code` or `scoop install extras/t3code`     |
| Arch Linux     | `yay -S t3code-bin`                                                  |
| Nix            | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code`         |
| Debian, Ubuntu | `.deb` from [Releases](https://github.com/pingdotgg/t3code/releases) |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

### Command line

This installs the `t3` command. Run `t3` to start the server and open the web app.

```bash
curl -fsSL https://t3.codes/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://t3.codes/install.ps1 | iex
```

To try it once without an install, run `npx t3@latest`.

### Phone

Get the app from the [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code). Then follow [remote access](./docs/user/remote-access.md) to connect it to your computer.

### Sign in to an agent

T3 Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent. [Install T3 Code](./docs/user/install.md) covers nightly builds, AppImage, WSL, and NixOS.

## "Wait, what are you selling me?"

Nothing. We built T3 Code because we wanted the best possible development experience with agents. We were inspired by existing solutions like the Codex desktop app, Conductor, Claude Desktop and Cursor Glass, but none met our bar.

We wanted something performant, remote-ready, and truly open. If we ever go the wrong direction, we want you to have everything you need to fork the source code and build the tool that you want, under your own name and branding.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/pingdotgg/t3code/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.
- Get help in [Discord](https://discord.gg/jn4EGJjrvv).

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
