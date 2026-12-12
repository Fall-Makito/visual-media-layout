import { Notice, TFile, type App, type Plugin } from "obsidian";
import { scanLayoutBlocks } from "./restore";
import { NATIVE_FALLBACK_START } from "./serializer";

function relativePath(note: string, src: string): string {
  const parts = note.split("/").slice(0, -1);
  for (const part of src.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

export async function updateAttachmentReferences(app: App, oldPath: string, newPath: string): Promise<void> {
  const oldName = oldPath.split("/").pop();
  const siblings = app.vault.getFiles().filter(f => f.name === oldName && f.path !== newPath);
  function rewrite(content: string, note: string): string {
    if (!content.includes("visual-media-layout")) return content;
    for (const block of scanLayoutBlocks(content).reverse()) {
      let layout;
      try { layout = JSON.parse(block.source); } catch { continue; }
      if (layout?.version !== 1 || !Array.isArray(layout.rows)) continue;
      const changed = new Set<string>();
      for (const row of layout.rows) {
        if (!Array.isArray(row?.items)) continue;
        for (const item of row.items) {
          const src = item?.src;
          if (typeof src !== "string" || item.sourceType === "url") continue;
          const local = relativePath(note, src);
          const absolute = src.replace(/^\//, "");
          const sameNameElsewhere = siblings.some(f => f.path === absolute || f.path.endsWith("/" + src));
          if (!src.includes("/") && sameNameElsewhere && local !== oldPath) continue;
          const exact = absolute === oldPath;
          const relative = local === oldPath && !app.vault.getAbstractFileByPath(absolute);
          const short = oldPath.endsWith("/" + src) && !sameNameElsewhere;
          if (!(exact || relative || short)) continue;
          changed.add(src);
          item.src = newPath;
        }
      }
      if (!changed.size) continue;
      const original = content.slice(block.start, block.end);
      const eol = original.includes("\r\n") ? "\r\n" : "\n";
      const lines = original.split(eol);
      const closing = lines.findIndex((line, i) => i > 0 && /^\s*(?:`{3,}|~{3,})\s*$/.test(line));
      if (closing < 0) continue;
      const tail = lines.slice(closing);
      if (tail.includes(NATIVE_FALLBACK_START)) {
        for (let i = 1; i < tail.length; i++) {
          const embed = /^!\[\[(.+)\]\]$/.exec(tail[i]);
          if (embed && changed.has(embed[1])) tail[i] = `![[${newPath}]]`;
        }
      }
      const replacement = [lines[0], JSON.stringify(layout, null, 2).replace(/\n/g, eol), ...tail].join(eol);
      content = content.slice(0, block.start) + replacement + content.slice(block.end);
    }
    return content;
  }
  for (const note of app.vault.getMarkdownFiles()) {
    const cached = await app.vault.cachedRead(note);
    if (rewrite(cached, note.path) !== cached) {
      await app.vault.process(note, current => rewrite(current, note.path));
    }
  }
}

export function registerAttachmentRenames(plugin: Plugin): void {
  let pending = Promise.resolve();
  plugin.registerEvent(plugin.app.vault.on("rename", (file, oldPath) => {
    if (!(file instanceof TFile) || !/\.(png|jpe?g|gif|webp|svg|mp4|webm|mov|m4v)$/i.test(oldPath)) return;
    const destination = file.path;
    pending = pending.then(() => updateAttachmentReferences(plugin.app, oldPath, destination)).catch(error => {
      console.error("Visual Media Layout: attachment rename", error);
      new Notice("部分布局中的附件路径更新失败，请检查相关笔记。");
    });
  }));
}
