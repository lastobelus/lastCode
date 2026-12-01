import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";
import type { InlineSkill } from "./inlineSkills.ts";
import { isMarkdownFileLinkLabel } from "./markdownLinks.ts";
import {
  searchableMessageSegments as sharedMessageSegments,
  searchablePlanSegments as sharedPlanSegments,
  type ProjectThreadFindFileLink,
} from "./threadFindText.ts";

type LabelNode = Parameters<ProjectThreadFindFileLink>[0];

function labelText(node: LabelNode): string {
  if (node.tagName === "br") return "\n";
  return node.value?.replace(/\r?\n/g, " ") ?? (node.children ?? []).map(labelText).join("");
}

function hasImage(node: LabelNode): boolean {
  return node.tagName === "img" || (node.children ?? []).some(hasImage);
}

const projectFileLink: ProjectThreadFindFileLink = (node, href, chip) => {
  if (node.tagName !== "a") return chip;
  const label = labelText(node);
  return hasImage(node) || !isMarkdownFileLinkLabel(label, href) ? `${label} (${chip})` : chip;
};

export function searchableMessageSegments(
  message: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "streaming" | "context">,
  cwd?: string,
  skills: readonly InlineSkill[] = [],
  theme?: "dark" | "light",
): readonly string[] | null {
  return sharedMessageSegments(message, cwd, skills, theme, projectFileLink);
}

export function searchablePlanSegments(
  markdown: string,
  cwd?: string,
  theme?: "dark" | "light",
): readonly string[] {
  return sharedPlanSegments(markdown, cwd, theme, projectFileLink);
}
