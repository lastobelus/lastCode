import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { classifyMarkdownImageSource } from "@t3tools/shared/markdownImages";
import {
  normalizeNativeMarkdownUrl,
  resolveMarkdownLinkPresentation,
} from "../../lib/markdownLinks";
import { resolveMarkdownMediaPreview } from "../../lib/markdownMedia";
import { INLINE_SVG_DATA_URL } from "../../lib/svgDataUrl";

export function resolveThreadFeedMarkdownEmbed(
  href: string,
  thread: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly workspaceRoot?: string | null;
  },
) {
  const media = resolveMarkdownMediaPreview(href, {
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    workspaceRoot: thread.workspaceRoot,
    imageEmbed: true,
  });
  if (media?.kind === "video") return { kind: "video", source: media.source } as const;
  if (media?.kind === "audio") return { kind: "audio", source: media.source } as const;

  const fileLink = resolveMarkdownLinkPresentation(href);
  if (media?.kind === "pdf" || media?.kind === "document" || media?.kind === "file") {
    return { kind: "link", name: media.source.name } as const;
  }
  if (fileLink.kind === "file" && fileLink.line !== undefined) {
    return { kind: "link", name: media?.source.name ?? fileLink.label } as const;
  }

  const image = classifyMarkdownImageSource(href, thread.workspaceRoot ?? null);
  if (image._tag === "Direct") {
    return {
      kind: "direct",
      sourceKey: image.uri,
      uri: normalizeNativeMarkdownUrl(image.uri),
      format: markdownImageFormat(image.uri),
      actionsSource: media?.source.actionsSource,
    } as const;
  }
  if (media?.kind !== "image" || !("resource" in media.source))
    return { kind: "unavailable" } as const;
  const { resource, environmentId, srcFragment, actionsSource } = media.source;
  if (resource._tag !== "media-file") return { kind: "unavailable" } as const;
  return { kind: "workspace-image", resource, environmentId, srcFragment, actionsSource } as const;
}

function markdownImageFormat(uri: string) {
  return /\.svg(?:[?#]|$)/i.test(uri) || INLINE_SVG_DATA_URL.test(uri) ? "svg" : undefined;
}
