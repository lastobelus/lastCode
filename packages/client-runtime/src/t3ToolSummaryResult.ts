import { asRecord } from "./t3ToolSummaryContext.ts";

interface ToolResult {
  readonly data: Record<string, unknown> | undefined;
  readonly failed: boolean;
}

const emptyResult: ToolResult = { data: undefined, failed: false };

function readJsonResult(value: string, depth: number): ToolResult {
  try {
    return readResult(JSON.parse(value), depth + 1);
  } catch {
    return emptyResult;
  }
}

function readContentBlocks(blocks: ReadonlyArray<unknown>, depth: number): ToolResult {
  let data: ToolResult["data"];
  let failed = false;
  for (const block of blocks) {
    const record = asRecord(block);
    const text = record?.text ?? asRecord(record?.content)?.text;
    const result = readResult(asRecord(text)?.text ?? text, depth + 1);
    data ??= result.data;
    failed ||= result.failed;
  }
  return { data, failed };
}

function readRecordResult(record: Record<string, unknown>, depth: number): ToolResult {
  const failed =
    record.isError === true ||
    record.is_error === true ||
    hasErrorTag(record._tag) ||
    record.error != null;
  const content = record.structuredContent ?? record.content;
  if (content === undefined) return { data: record, failed };
  const result = readResult(content, depth + 1);
  return { data: result.data, failed: failed || result.failed };
}

function hasErrorTag(tag: unknown): boolean {
  return typeof tag === "string" && /(?:Error|Failure)$/.test(tag);
}

export function readResult(value: unknown, depth = 0): ToolResult {
  if (depth > 4) return emptyResult;
  if (typeof value === "string") return readJsonResult(value, depth);
  if (Array.isArray(value)) return readContentBlocks(value, depth);
  const record = asRecord(value);
  return record ? readRecordResult(record, depth) : emptyResult;
}

export function readInput(value: unknown): Record<string, unknown> | undefined {
  const input = readResult(value).data;
  // Historical Cursor items retain the MCP args envelope.
  return input && typeof input.toolName === "string" ? asRecord(input.args) : input;
}
