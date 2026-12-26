import type * as Atom from "effect/reactivity/Atom";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import {
  type MarkdownFileContextMenu,
  type MarkdownImageSourceResolver,
  type MarkdownLinkCustomization,
} from "../../native/SelectableMarkdownText";

/** The reply a link sits in; a file it cites may be where the agent worked before writing it. */
export type MarkdownLinkReply = Pick<
  OrchestrationV2ProjectedTurnItem,
  "sourceThreadId" | "sourceItemId"
>;

export interface MarkdownLinkHandlers {
  readonly onLinkPress: (href: string, reply?: MarkdownLinkReply) => void;
  readonly fileContextMenu: (
    href: string,
    checkpoints?: ReadonlyArray<ThreadCheckpointSummary>,
    reply?: MarkdownLinkReply,
  ) => MarkdownFileContextMenu | undefined;
  readonly checkpointSummariesAtom?: (
    reply?: MarkdownLinkReply,
  ) => Atom.Atom<ReadonlyArray<ThreadCheckpointSummary>>;
  readonly onFileContextMenuAction: (
    href: string,
    actionId: string,
    reply?: MarkdownLinkReply,
  ) => void;
  /** `withGallery` pages the image through its message's images; the feed's viewer sits outside that scope. */
  readonly onImagePress?: (
    href: string,
    withGallery?: (source: FilePreviewSource) => FilePreviewSource,
  ) => void;
  readonly resolveImageSource?: MarkdownImageSourceResolver;
  readonly windowsDrivePaths?: boolean | undefined;
  readonly fileEmbedLabel?: (href: string, standalone: boolean) => string | null;
  readonly linkCustomization?: (href: string) => MarkdownLinkCustomization | undefined;
}
