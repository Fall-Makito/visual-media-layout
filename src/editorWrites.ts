import { Notice, TFile, type App, type MarkdownPostProcessorContext } from "obsidian";

import { serializeVisualMediaLayout, serializeVisualMediaLayoutBlockWithFallback } from "./serializer";
import { scanLayoutBlocks } from "./restore";
import type { VisualMediaLayout } from "./types";

const lastSavedSource = new WeakMap<HTMLElement, string>();

export interface SaveVisualMediaLayoutOptions {
  app: App;
  context: MarkdownPostProcessorContext;
  containerEl: HTMLElement;
  layout: VisualMediaLayout;
  source: string;
}

export interface DeleteVisualMediaLayoutOptions {
  app: App;
  context: MarkdownPostProcessorContext;
  containerEl: HTMLElement;
  source: string;
}

export interface VisualMediaLayoutEdit {
  context: MarkdownPostProcessorContext;
  containerEl: HTMLElement;
  layout: VisualMediaLayout | null;
  source: string;
}

export interface SaveVisualMediaLayoutEditsOptions {
  app: App;
  edits: VisualMediaLayoutEdit[];
}

export async function saveVisualMediaLayout(options: SaveVisualMediaLayoutOptions): Promise<void> {
  await saveVisualMediaLayoutEdits({
    app: options.app,
    edits: [{
      context: options.context,
      containerEl: options.containerEl,
      layout: options.layout,
      source: options.source,
    }],
  });
}

export async function saveVisualMediaLayoutEdits(
  options: SaveVisualMediaLayoutEditsOptions,
): Promise<void> {
  try {
    const firstEdit = options.edits[0];
    if (!firstEdit) {
      return;
    }

    const file = options.app.vault.getAbstractFileByPath(firstEdit.context.sourcePath);
    if (!(file instanceof TFile) || options.edits.some((edit) => edit.context.sourcePath !== firstEdit.context.sourcePath)) {
      new Notice("Visual Media Layout: could not find this code block to save.");
      return;
    }

    const updates = options.edits.map(edit => ({
      edit,
      line: edit.context.getSectionInfo(edit.containerEl)?.lineStart,
      source: edit.source.replace(/\r\n/g, "\n").trim(),
      next: edit.layout ? serializeVisualMediaLayout(edit.layout) : "",
      replacement: edit.layout ? serializeVisualMediaLayoutBlockWithFallback(edit.layout) : "",
    }));
    await options.app.vault.process(file, content => {
      const blocks = scanLayoutBlocks(content);
      const used = new Set<number>();
      const ranges = updates.map(update => {
        const source = lastSavedSource.get(update.edit.containerEl) ?? update.source;
        const matches = blocks.filter(block => block.source === source);
        const block = matches.find(match => match.line === update.line)
          ?? (matches.length === 1 ? matches[0] : undefined);
        if (!block || used.has(block.start)) throw new Error("Layout changed or ambiguous");
        used.add(block.start);
        return { ...block, replacement: update.replacement };
      });
      const newline = content.includes("\r\n") ? "\r\n" : "\n";
      for (const range of ranges.sort((a, b) => b.start - a.start)) {
        content = content.slice(0, range.start) + range.replacement.replace(/\n/g, newline) + content.slice(range.end);
      }
      return content;
    });
    for (const update of updates) lastSavedSource.set(update.edit.containerEl, update.next);
  } catch (error) {
    console.error("Visual Media Layout: failed to save layout", error);
    new Notice("Visual Media Layout: 无法确认布局位置或保存失败。请重新打开笔记后再试。");
  }
}

export async function deleteVisualMediaLayoutBlock(
  options: DeleteVisualMediaLayoutOptions,
): Promise<void> {
  await saveVisualMediaLayoutEdits({
    app: options.app,
    edits: [{
      context: options.context,
      containerEl: options.containerEl,
      layout: null,
      source: options.source,
    }],
  });
}
