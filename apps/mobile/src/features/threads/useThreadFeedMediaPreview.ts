import { useGT, useMessages } from "gt-react-native";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownImageSource } from "../../native/useMarkdownImageSource";
import { enrichedThreadLinkCustomization } from "../../native/useEnrichedLinkVariants";
import * as Haptics from "expo-haptics";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useId } from "react";
import { type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { type MarkdownImageSourceResolver } from "../../native/SelectableMarkdownText";
import { type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { markdownFileEmbedLabel } from "../../lib/markdownMedia";
import { resolveThreadLink, useEnvironmentPreviewTunnelOff } from "../../state/entities";
import { appAtomRegistry } from "../../state/atom-registry";
import { fileRoutePathSegments } from "../files/filePath";
import { useFileChipShare } from "./useFileChipShare";
import { useOpenThreadLink } from "./useOpenThreadLink";
import { loopbackUrlForDevice } from "../browser/browserTabs";
import { useOpenLocalPreview } from "../browser/useOpenLocalPreview";
import { type ThreadFeedProps } from "./threadFeedProps";
import { runThreadFeedMenuAction, threadFeedMenuForLink } from "./threadFeedFileContextMenu";
import { findThreadFeedFileLink } from "./threadFeedFileLinkQuery";
import { openThreadFeedMarkdownLink } from "./threadFeedMarkdownLinkPress";
import { type MarkdownLinkReply, type MarkdownLinkHandlers } from "./threadFeedMarkdownTypes";
import { useThreadFeedPreviewPreparation } from "./useThreadFeedPreviewPreparation";

export function useThreadFeedMediaPreview(props: ThreadFeedProps) {
  const m = useMessages();
  const gt = useGT();
  const openPullRequest = useOpenPullRequest();
  const navigation = useNavigation();
  const openThreadLink = useOpenThreadLink(props.environmentId);
  const openLocalPreview = useOpenLocalPreview();
  const previewTunnelOff = useEnvironmentPreviewTunnelOff(props.environmentId);
  // Without the tunnel, loopback links fall through to the system browser like any other link.
  const deviceLoopbackUrl = (href: string) =>
    previewTunnelOff ? null : loopbackUrlForDevice(href);
  const preparation = useThreadFeedPreviewPreparation(props);
  const {
    environmentUrl,
    hasPreparedConnection,
    knownEnvironmentUrl,
    previewPreparationInput,
    prepareMarkdownMediaUrl,
    openManagedBrowser,
  } = preparation;
  const markdownLinkRequest = useRef<AbortController | null>(null);
  const onInlinePlaybackStart = () => {
    markdownLinkRequest.current?.abort();
  };
  useFocusEffect(useCallback(() => () => markdownLinkRequest.current?.abort(), []));
  // A preview belongs to the thread and presentation it was opened from: a change closes it and
  // aborts a pending lookup.
  const markdownLinkScope = JSON.stringify([
    props.environmentId,
    props.threadId,
    props.contentPresentation.kind,
  ]);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies, t3code/no-unreasoned-state-sync -- A scope change (thread or presentation) aborts the pending link lookup opened from the old scope.
  useLayoutEffect(() => () => markdownLinkRequest.current?.abort(), [markdownLinkScope]);
  const [preview, setPreview] = useState<{
    readonly scope: string;
    readonly file: FilePreviewSource | null;
    readonly video: VideoPreviewSource | null;
  } | null>(null);
  if (preview !== null && preview.scope !== markdownLinkScope) setPreview(null);
  const expandedFile = preview?.scope === markdownLinkScope ? preview.file : null;
  const expandedVideo = preview?.scope === markdownLinkScope ? preview.video : null;
  const openPreview = (
    scope: string,
    media: { file: FilePreviewSource } | { video: VideoPreviewSource },
  ) =>
    setPreview((current) => {
      const live = current?.scope === scope ? current : null;
      return {
        scope,
        file: "file" in media ? media.file : (live?.file ?? null),
        video: "video" in media ? media.video : (live?.video ?? null),
      };
    });
  const closeFilePreview = () =>
    setPreview((current) => (current === null ? null : { ...current, file: null }));
  const closeVideoPreview = () =>
    setPreview((current) => (current === null ? null : { ...current, video: null }));
  const [savedToPhotos, setSavedToPhotos] = useState(false);
  const savedToPhotosTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the temporary save toast timer on unmount
  useEffect(
    () => () => {
      if (savedToPhotosTimerRef.current !== null) clearTimeout(savedToPhotosTimerRef.current);
    },
    [],
  );
  const showSavedToPhotos = () => {
    if (savedToPhotosTimerRef.current !== null) clearTimeout(savedToPhotosTimerRef.current);
    setSavedToPhotos(true);
    savedToPhotosTimerRef.current = setTimeout(() => {
      savedToPhotosTimerRef.current = null;
      setSavedToPhotos(false);
    }, 2_000);
  };
  const fileShareSourceIdentifier = useId();
  const shareFileChip = useFileChipShare(
    props.environmentId,
    props.threadId,
    fileShareSourceIdentifier,
    showSavedToPhotos,
  );
  const navigateFile = (path: string, line?: number) =>
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(path),
      ...(line ? { line: String(line) } : {}),
    });
  const openSkillInstructions = (path: string) => {
    void Haptics.selectionAsync();
    navigateFile(path);
  };
  // The message's server serves T3 Code at its prepared and configured origins.
  const threadLinkOrigins = [
    ...(hasPreparedConnection ? [environmentUrl] : []),
    ...(knownEnvironmentUrl !== null ? [knownEnvironmentUrl] : []),
  ];
  const parseMessageThreadLink = (href: string) => parseThreadLinkHref(href, threadLinkOrigins);
  const resolveLinkedThread = (href: string) => {
    const link = parseMessageThreadLink(href);
    if (!link) return null;
    const resolved = resolveThreadLink(
      (atom) => appAtomRegistry.get(atom),
      link,
      props.environmentId,
    );
    if (resolved !== null || link.environmentId !== null) return resolved;
    // A v1 link names no environment, so it falls back to this message's.
    return scopeThreadRef(props.environmentId, link.threadId);
  };
  const findFileLinkTarget = (
    linkPath: string,
    path: string,
    signal: AbortSignal,
    reply: MarkdownLinkReply | undefined,
  ) => findThreadFeedFileLink(props, linkPath, path, signal, reply);
  const abortRequest = () => markdownLinkRequest.current?.abort();
  const startRequest = () => {
    abortRequest();
    const request = new AbortController();
    markdownLinkRequest.current = request;
    return request.signal;
  };
  const openOnDevice = (url: string) =>
    openLocalPreview(
      { environmentId: String(props.environmentId), threadId: String(props.threadId) },
      url,
    );
  const onMarkdownLinkPress = (
    href: string,
    imageEmbed = false,
    reply?: MarkdownLinkReply,
    withGallery?: (source: FilePreviewSource) => FilePreviewSource,
  ) =>
    openThreadFeedMarkdownLink(
      props,
      {
        startRequest,
        deviceLoopbackUrl,
        isThreadLink: (href) => parseMessageThreadLink(href) !== null,
        resolveLinkedThread,
        openThreadLink,
        openWorkflowRun: (run) => navigation.navigate("WorkflowRun", run),
        openOnDevice,
        openSkillInstructions,
        findFileLinkTarget,
        previewPreparationInput,
        openManagedBrowser,
        openPullRequest,
        navigateFile,
        openPreview: (media) => openPreview(markdownLinkScope, media),
        m,
      },
      { href, imageEmbed, reply, withGallery },
    );
  const resolveNativeImageSource = useMarkdownImageSource({
    environmentId: props.environmentId,
    threadId: props.threadId,
    workspaceRoot: props.workspaceRoot ?? null,
  });
  const resolveImageSource: MarkdownImageSourceResolver = async (image) => {
    const source = await resolveNativeImageSource(image);
    return source && /^(?:https?:)?\/\//i.test(image.href)
      ? { ...source, uri: await prepareMarkdownMediaUrl(source.uri) }
      : source;
  };
  const menuLabels = {
    viewInstructions: () => gt`View instructions`,
    copySkill: () => gt`Copy skill`,
    thread: () => gt`Thread`,
    openThread: () => gt`Open thread`,
    copyLink: () => gt`Copy link`,
    openOnDevice: () => gt`Open on this device`,
  };
  const markdownLinkHandlers: MarkdownLinkHandlers = {
    fileEmbedLabel: (href, standalone) =>
      markdownFileEmbedLabel(
        href,
        {
          environmentId: props.environmentId,
          threadId: props.threadId,
          workspaceRoot: props.workspaceRoot,
        },
        standalone,
      ),
    onLinkPress: (href, reply) => onMarkdownLinkPress(href, false, reply),
    linkCustomization: enrichedThreadLinkCustomization,
    onImagePress: (href, withGallery) => onMarkdownLinkPress(href, true, undefined, withGallery),
    resolveImageSource,
    fileContextMenu: (href) =>
      threadFeedMenuForLink(
        props,
        { resolveLinkedThread, deviceLoopbackUrl, labels: menuLabels },
        href,
      ),
    onFileContextMenuAction: (href, action, reply) =>
      runThreadFeedMenuAction(
        props,
        {
          resolveLinkedThread,
          deviceLoopbackUrl,
          abortRequest,
          startRequest,
          openOnDevice,
          openSkillInstructions,
          onMarkdownLinkPress,
          shareFileChip,
          findFileLinkTarget,
        },
        { href, action, reply },
      ),
  };
  const onPressPreview = (source: FilePreviewSource) => {
    markdownLinkRequest.current?.abort();
    openPreview(markdownLinkScope, { file: source });
  };
  return {
    expandedFile,
    expandedVideo,
    closeFilePreview,
    closeVideoPreview,
    fileShareSourceIdentifier,
    savedToPhotos,
    onPressPreview,
    onInlinePlaybackStart,
    markdownLinkHandlers,
    onMarkdownLinkPress,
    environmentUrl,
    hasPreparedConnection,
    prepareMarkdownMediaUrl,
  };
}
