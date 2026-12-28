import { msg, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import {
  enrichedSkillInstructionsPath,
  enrichedSkillReference,
} from "../../lib/enrichedLinkPresentation";
import * as Haptics from "expo-haptics";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { isPdfFile } from "../../lib/filePreview";
import { type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { parseWorkflowRunHref } from "@t3tools/shared/workflowRunLinks";
import { resolveMarkdownMediaPreview, retargetMarkdownMediaPreview } from "../../lib/markdownMedia";
import { type MediaVideoPreviewSource } from "../../lib/videoPreviewSource";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { useOpenManagedBrowserPreview } from "../browser/useOpenManagedBrowserPreview";
import { readEnvironmentScope } from "../../state/session";
import { projectEnvironment } from "../../state/projects";
import {
  openThreadFeedMarkdownUrl,
  preparedThreadFeedMediaActionsSource,
} from "../../lib/prepareThreadFeedPreview";
import { appAtomRegistry } from "../../state/atom-registry";
import { isAbsolutePath, resolveWorkspaceFilePath } from "../files/filePath";
import { resolveFileChipTarget } from "./fileChipMenu";
import { useOpenThreadLink } from "./useOpenThreadLink";
import { type ThreadFeedProps } from "./threadFeedProps";
import { type MarkdownLinkReply } from "./threadFeedMarkdownTypes";
import { useThreadFeedPreviewPreparation } from "./useThreadFeedPreviewPreparation";

type LinkActions = {
  readonly startRequest: () => AbortSignal;
  readonly readHomeDirectory: () => string | undefined;
  readonly deviceLoopbackUrl: (href: string) => string | null;
  readonly isThreadLink: (href: string) => boolean;
  readonly resolveLinkedThread: (href: string) => ScopedThreadRef | null;
  readonly openWorkflowRun: (run: NonNullable<ReturnType<typeof parseWorkflowRunHref>>) => void;
  readonly openThreadLink: ReturnType<typeof useOpenThreadLink>;
  readonly openOnDevice: (href: string) => void;
  readonly openSkillInstructions: (path: string) => void;
  readonly findFileLinkTarget: (
    linkPath: string,
    path: string,
    signal: AbortSignal,
    reply: MarkdownLinkReply | undefined,
  ) => Promise<string>;
  readonly previewPreparationInput: ReturnType<
    typeof useThreadFeedPreviewPreparation
  >["previewPreparationInput"];
  readonly openManagedBrowser: ReturnType<typeof useOpenManagedBrowserPreview>;
  readonly openPullRequest: ReturnType<typeof useOpenPullRequest>;
  readonly navigateFile: (path: string, line?: number) => void;
  readonly openPreview: (
    media: { file: FilePreviewSource } | { video: VideoPreviewSource },
  ) => void;
  readonly m: ReturnType<typeof useMessages>;
};

type LinkThread = Pick<ThreadFeedProps, "environmentId" | "threadId" | "workspaceRoot" | "skills">;
type MarkdownMedia = NonNullable<ReturnType<typeof resolveMarkdownMediaPreview>>;
type FileLink = Extract<ReturnType<typeof resolveMarkdownLinkPresentation>, { kind: "file" }>;

type LinkPress = {
  readonly href: string;
  readonly imageEmbed: boolean;
  readonly reply: MarkdownLinkReply | undefined;
  readonly withGallery: ((source: FilePreviewSource) => FilePreviewSource) | undefined;
};

export function openThreadFeedMarkdownLink(
  thread: LinkThread,
  actions: LinkActions,
  input: LinkPress,
) {
  const { href, imageEmbed, reply, withGallery } = input;
  const signal = actions.startRequest();
  const skill = enrichedSkillReference(href, thread.skills);
  if (skill) {
    const path = enrichedSkillInstructionsPath(skill);
    if (path) actions.openSkillInstructions(path);
    return;
  }
  if (actions.isThreadLink(href)) {
    const target = actions.resolveLinkedThread(href);
    if (target) actions.openThreadLink(target);
    return;
  }
  const workflowRun = parseWorkflowRunHref(href);
  if (workflowRun) return actions.openWorkflowRun(workflowRun);

  // Safari would open the phone's own localhost, so these open on the device by default.
  const deviceUrl = actions.deviceLoopbackUrl(href);
  if (deviceUrl) return actions.openOnDevice(deviceUrl);

  const presentation = resolveMarkdownLinkPresentation(href);
  const fileTarget =
    presentation.kind === "file"
      ? resolveFileChipTarget(href, thread.workspaceRoot, actions.readHomeDirectory())
      : null;
  const homePath =
    presentation.kind === "file" &&
    presentation.line === undefined &&
    /^~(?:[\\/]|$)/.test(presentation.path)
      ? fileTarget?.fullPath
      : undefined;
  const media = resolveMarkdownMediaPreview(
    homePath ? encodeURI(homePath).replaceAll("#", "%23") : href,
    {
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      workspaceRoot: thread.workspaceRoot,
      imageEmbed,
    },
  );
  if (media && media.kind !== "file") {
    void Haptics.selectionAsync();
    openMediaLink(thread, actions, media, signal, presentation, reply, withGallery);
    return;
  }
  if (presentation.kind === "file") {
    openFileLink(actions, { presentation, path: fileTarget?.fullPath, reply, signal });
  } else if (presentation.href) {
    openUrlLink(actions, presentation.href, signal);
  }
}

function openFileLink(
  actions: LinkActions,
  input: {
    readonly presentation: FileLink;
    readonly path: string | undefined;
    readonly reply: MarkdownLinkReply | undefined;
    readonly signal: AbortSignal;
  },
) {
  const { presentation, path, signal, reply } = input;
  const { m } = actions;
  if (path === undefined) {
    Dialog.alert(
      m(msg("File unavailable")),
      /^~(?:[\\/]|$)/.test(presentation.path)
        ? m(msg("The host home directory is unknown. Ask for an absolute file link."))
        : m(msg("The workspace is unavailable, so this relative file link cannot be resolved.")),
    );
    return;
  }
  void actions.findFileLinkTarget(presentation.path, path, signal, reply).then((found) => {
    if (signal.aborted) return;
    void Haptics.selectionAsync();
    actions.navigateFile(projectPanelPath(found), presentation.line);
  });
}

function openUrlLink(actions: LinkActions, href: string, signal: AbortSignal) {
  const { previewPreparationInput, openManagedBrowser } = actions;
  const onFailure = () => reportPreviewFailure(actions, signal);
  if (/^https?:\/\//i.test(href) && isPdfFile({ name: href })) {
    void openThreadFeedMarkdownUrl(previewPreparationInput(href, "resource"), href, (url) => {
      if (signal.aborted) return;
      actions.openPreview({ file: { kind: "pdf", uri: url, name: "Document.pdf", webLink: true } });
    }).catch(onFailure);
    return;
  }
  void openThreadFeedMarkdownUrl(
    previewPreparationInput(href),
    href,
    async (url) => {
      if (!signal.aborted) await actions.openPullRequest(url);
    },
    openManagedBrowser && ((url) => openManagedBrowser(url, signal)),
  ).catch(onFailure);
}

function reportPreviewFailure({ m }: LinkActions, signal: AbortSignal) {
  if (signal.aborted) return;
  Dialog.alert(
    m(msg("Preview unavailable")),
    m(msg("The preview could not be restored. Tap the link to retry.")),
  );
}

function openMediaLink(
  thread: LinkThread,
  actions: LinkActions,
  media: MarkdownMedia,
  signal: AbortSignal,
  presentation: ReturnType<typeof resolveMarkdownLinkPresentation>,
  reply: MarkdownLinkReply | undefined,
  withGallery?: (source: FilePreviewSource) => FilePreviewSource,
) {
  const openMedia = (preview = media) => {
    if (signal.aborted) return;
    if (preview.kind === "video") {
      openPreparedMedia(actions, preview.source, signal, (video) => actions.openPreview({ video }));
    } else {
      openPreparedMedia(actions, preview.source, signal, (file) =>
        actions.openPreview({ file: withGallery ? withGallery(file) : file }),
      );
    }
  };
  const resource = "resource" in media.source ? media.source.resource : null;
  const path = resource && "path" in resource ? resource.path : null;
  if (
    typeof path !== "string" ||
    !readEnvironmentScope(thread.environmentId, AuthFilesystemReadScope)
  ) {
    openMedia();
    return;
  }
  void executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.fileMetadata({ environmentId: thread.environmentId, input: { path } }),
    { signal, reportFailure: false, reportDefect: false },
  )
    .then(async (result) => {
      if (signal.aborted) return;
      if (result._tag === "Success" && result.value?.kind === "directory") {
        actions.navigateFile(path);
        return;
      }
      if (result._tag === "Success" && result.value === null && presentation.kind === "file") {
        const target = await actions.findFileLinkTarget(presentation.path, path, signal, reply);
        const fullPath =
          thread.workspaceRoot && !isAbsolutePath(target)
            ? resolveWorkspaceFilePath(thread.workspaceRoot, target)
            : target;
        if (fullPath !== path) {
          openMedia(retargetMarkdownMediaPreview(media, fullPath, thread.workspaceRoot));
          return;
        }
      }
      openMedia();
    })
    .catch(() => openMedia());
}

function openPreparedMedia<T extends FilePreviewSource | MediaVideoPreviewSource>(
  actions: LinkActions,
  source: T,
  signal: AbortSignal,
  open: (source: T) => void,
) {
  const uri = "uri" in source ? source.uri : null;
  if (uri === null || !/^https?:\/\//i.test(uri)) {
    if (!signal.aborted) open(source);
    return;
  }
  void openThreadFeedMarkdownUrl(actions.previewPreparationInput(uri, "resource"), uri, (url) => {
    if (signal.aborted) return;
    open({
      ...source,
      uri: url,
      actionsSource: preparedThreadFeedMediaActionsSource(source.actionsSource, url),
    });
  }).catch(() => reportPreviewFailure(actions, signal));
}
