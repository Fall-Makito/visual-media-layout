import type { App, TFile } from "obsidian";

import { parseVisualMediaLayout } from "./parser.ts";
import { NATIVE_FALLBACK_END, NATIVE_FALLBACK_START, serializeNativeMedia } from "./serializer.ts";

interface RestoreResult {
  content: string;
  count: number;
}

export async function restoreCurrentNoteLayoutsToNativeMedia(app: App): Promise<number> {
  const file = app.workspace.getActiveFile();
  if (!file) {
    return 0;
  }

  return restoreFileLayoutsToNativeMedia(app, file);
}

export async function restoreVaultLayoutsToNativeMedia(app: App): Promise<number> {
  let restoredCount = 0;
  const files = app.vault.getMarkdownFiles();

  for (const file of files) {
    restoredCount += await restoreFileLayoutsToNativeMedia(app, file);
  }

  return restoredCount;
}

async function restoreFileLayoutsToNativeMedia(app: App, file: TFile): Promise<number> {
  const content = await app.vault.read(file);
  const restored = restoreLayoutsInContent(content);

  if (restored.count === 0 || restored.content === content) {
    return 0;
  }

  await app.vault.modify(file, restored.content);
  return restored.count;
}

export function restoreLayoutsInContent(content: string): RestoreResult {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const blocks = scanLayoutBlocks(content);
  let result = content;
  let count = 0;
  for (const block of blocks.reverse()) {
    const layout = parseVisualMediaLayout(block.source);
    if (!layout) continue;
    const native = serializeNativeMedia(layout).replace(/\n/g, newline);
    result = result.slice(0, block.start) + native + result.slice(block.end);
    count++;
  }
  return { content: result, count };
}

export function scanLayoutBlocks(content: string) {
  const blocks = [];
  const lines = content.split("\n");
  let offset = 0;
  let open: { marker: string; start: number; line: number; layout: boolean } | undefined;
  for (let line = 0; line < lines.length; line++) {
    const raw = lines[line];
    const start = offset;
    offset += raw.length + 1;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw.replace(/\r$/, ""));
    if (!fence) continue;
    const [, marker, info] = fence;
    if (!open) {
      open = { marker, start, line, layout: info.trim() === "visual-media-layout" };
      continue;
    }
    if (!marker.startsWith(open.marker) || info.trim()) continue;
    if (open.layout) {
      let last = line;
      let next = line + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (lines[next]?.trim() === NATIVE_FALLBACK_START) {
        const stop = lines.findIndex((value, i) => i > next && value.trim() === NATIVE_FALLBACK_END);
        if (stop > next) last = stop;
      }
      const segment = lines.slice(line, last + 1).join("\n").replace(/\r$/, "");
      blocks.push({ start: open.start, end: start + segment.length, line: open.line,
        source: lines.slice(open.line + 1, line).join("\n").replace(/\r\n/g, "\n").trim() });
    }
    open = undefined;
  }
  return blocks;
}
