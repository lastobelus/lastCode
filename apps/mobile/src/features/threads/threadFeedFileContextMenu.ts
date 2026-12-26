import type { M } from "gt-react-native";
import { mediaLibraryKind } from "../../lib/saveToMediaLibrary";
import {
  enrichedSkillInstructionsPath,
  enrichedSkillReference,
} from "../../lib/enrichedLinkPresentation";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import { notifyClipboardWriteStart } from "../../lib/clipboardWriteObserver";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";
import { fileChipMenu, resolveFileChipTarget, type FileChipTarget } from "./fileChipMenu";
import type { useFileChipShare } from "./useFileChipShare";
import { type ThreadFeedProps } from "./threadFeedProps";
import { resolvedFileChipClipboardPath } from "./threadFeedFileLinkResolution";
import { type MarkdownLinkReply, type MarkdownLinkHandlers } from "./threadFeedMarkdownTypes";

type LinkThread = Pick<ThreadFeedProps, "workspaceRoot" | "skills">;
type ContextActions = {
  readonly readHomeDirectory: () => string | undefined;
  readonly resolveLinkedThread: (href: string) => ScopedThreadRef | null;
  readonly deviceLoopbackUrl: (href: string) => string | null;
  readonly abortRequest: () => void;
  readonly startRequest: () => AbortSignal;
  readonly openOnDevice: (url: string) => void;
  readonly openSkillInstructions: (path: string) => void;
  readonly onMarkdownLinkPress: (
    href: string,
    imageEmbed?: boolean,
    reply?: MarkdownLinkReply,
  ) => void;
  readonly shareFileChip: ReturnType<typeof useFileChipShare>;
  readonly openFileDiff?: (target: FileChipTarget, reply: MarkdownLinkReply | undefined) => void;
  readonly findFileLinkTarget: (
    linkPath: string,
    path: string,
    signal: AbortSignal,
    reply: MarkdownLinkReply | undefined,
  ) => Promise<string>;
};

function resolveMenuTarget(
  thread: LinkThread,
  actions: Pick<ContextActions, "resolveLinkedThread" | "deviceLoopbackUrl" | "readHomeDirectory">,
  href: string,
) {
  const skill = enrichedSkillReference(href, thread.skills);
  if (skill) return { kind: "skill", skill } as const;
  const targetThread = actions.resolveLinkedThread(href);
  if (targetThread) return { kind: "thread", thread: targetThread } as const;
  const deviceUrl = actions.deviceLoopbackUrl(href);
  if (deviceUrl) return { kind: "device", url: deviceUrl } as const;
  const file = resolveFileChipTarget(href, thread.workspaceRoot, actions.readHomeDirectory());
  return file ? { kind: "file" as const, file } : null;
}

type MenuLabels = {
  readonly viewInstructions: () => string;
  readonly copySkill: () => string;
  readonly thread: () => string;
  readonly openThread: () => string;
  readonly copyLink: () => string;
  readonly openOnDevice: () => string;
};

export function threadFeedMenuForLink(
  thread: LinkThread,
  actions: Pick<
    ContextActions,
    "resolveLinkedThread" | "deviceLoopbackUrl" | "readHomeDirectory"
  > & {
    readonly labels: MenuLabels;
    readonly m: M;
    readonly canOpenFileDiff?: (target: FileChipTarget) => boolean;
  },
  href: string,
): ReturnType<MarkdownLinkHandlers["fileContextMenu"]> {
  const { labels } = actions;
  const target = resolveMenuTarget(thread, actions, href);
  switch (target?.kind) {
    case "skill":
      return {
        title: formatProviderSkillDisplayName(target.skill),
        actions: [
          {
            id: "open-skill",
            title: labels.viewInstructions(),
            disabled: !enrichedSkillInstructionsPath(target.skill),
          },
          { id: "copy-skill", title: labels.copySkill() },
        ],
      };
    case "thread":
      return {
        title:
          appAtomRegistry.get(environmentThreadShells.threadShellAtom(target.thread))?.title ??
          labels.thread(),
        actions: [
          { id: "open-thread", title: labels.openThread() },
          { id: "copy-thread-link", title: labels.copyLink() },
        ],
      };
    case "device":
      return {
        title: href,
        actions: [
          { id: "open-on-device", title: labels.openOnDevice() },
          { id: "copy-link", title: labels.copyLink() },
        ],
      };
    case "file":
      return fileChipMenu(
        target.file,
        actions.m,
        mediaLibraryKind,
        actions.canOpenFileDiff?.(target.file) ?? false,
      );
  }
}

type MenuInput = { href: string; action: string; reply: MarkdownLinkReply | undefined };

export function runThreadFeedMenuAction(
  thread: LinkThread,
  actions: ContextActions,
  input: MenuInput,
) {
  const { href, action, reply } = input;
  const target = resolveMenuTarget(thread, actions, href);
  switch (target?.kind) {
    case "skill":
      runSkillAction(actions, target.skill, action);
      break;
    case "thread":
      if (action === "open-thread") actions.onMarkdownLinkPress(href);
      else if (action === "copy-thread-link") copyTextWithHaptic(hostedThreadLink(target.thread));
      break;
    case "device":
      if (action === "open-on-device") {
        actions.abortRequest();
        actions.openOnDevice(target.url);
      } else if (action === "copy-link") copyTextWithHaptic(href);
      break;
    case "file":
      runFileAction(thread, actions, target.file, { href, action, reply });
      break;
  }
}

function runSkillAction(
  actions: ContextActions,
  skill: NonNullable<ReturnType<typeof enrichedSkillReference>>,
  action: string,
) {
  const instructionsPath = enrichedSkillInstructionsPath(skill);
  if (action === "open-skill" && instructionsPath) actions.openSkillInstructions(instructionsPath);
  else if (action === "copy-skill") copyTextWithHaptic(`$${skill.name}`);
}

function runFileAction(
  thread: LinkThread,
  actions: ContextActions,
  target: FileChipTarget,
  input: MenuInput,
) {
  const { href, action, reply } = input;
  switch (action) {
    case "copy-full-path":
    case "copy-relative-path": {
      const presentation = resolveMarkdownLinkPresentation(href);
      if (presentation.kind !== "file") return;
      const path = target.fullPath ?? target.relativePath;
      if (path === undefined) return;
      notifyClipboardWriteStart();
      const signal = actions.startRequest();
      void actions.findFileLinkTarget(presentation.path, path, signal, reply).then((found) => {
        if (signal.aborted) return;
        const clipboardPath = resolvedFileChipClipboardPath(
          target,
          thread.workspaceRoot,
          found,
          action,
        );
        if (clipboardPath !== undefined) copyTextWithHaptic(clipboardPath);
      });
      return;
    }
    case "open-in-diff":
      actions.openFileDiff?.(target, reply);
      return;
    case "open-file":
      actions.onMarkdownLinkPress(href, false, reply);
      return;
    case "save-to-library":
      actions.shareFileChip(target, "save-to-library");
      return;
    case "save":
      actions.shareFileChip(target);
      return;
  }
}
