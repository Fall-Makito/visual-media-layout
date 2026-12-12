import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const project = fileURLToPath(new URL('../', import.meta.url));
const output = await mkdtemp(path.join(tmpdir(), 'vml-audit-'));
const results = [];
const mockObsidian = `
export class TFile { constructor(path) { this.path = path; } }
export class Notice { constructor(text) { (globalThis.auditNotices ??= []).push(text); } }
export class Plugin {}
export class Menu {}
export class Modal {}
`;
const extraExports = {
  'renderer.ts': 'renderResizeHandle, renderColumnResizeHandle, updateItemAlign, moveItemWithinLayout, moveItemToAnotherLayout',
  'autoConvert.ts': 'autoConvertCurrentMediaLine, isMediaOnlyMarkdown',
};
const bundleOptions = {
  bundle: true, write: false, format: 'esm', platform: 'browser',
  plugins: [{
    name: 'isolated-obsidian-test-host',
    setup(builder) {
      builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'audit' }));
      builder.onLoad({ filter: /.*/, namespace: 'audit' }, () => ({ contents: mockObsidian, loader: 'js' }));
      builder.onLoad({ filter: /(?:renderer|autoConvert)\.ts$/ }, async ({ path: filename }) => ({
        contents: `${await readFile(filename, 'utf8')}\nexport { ${extraExports[path.basename(filename)]} };`,
        loader: 'ts', resolveDir: path.dirname(filename),
      }));
    },
  }],
};
const bundle = await build({
  ...bundleOptions,
  stdin: {
    contents: ['parser', 'serializer', 'restore', 'editorWrites', 'commands', 'autoConvert', 'renderer']
      .map(name => `export * from './src/${name}.ts';`).join('\n') + '\nexport { TFile } from "obsidian";',
    resolveDir: project, loader: 'ts',
  },
});
const modulePath = path.join(output, 'plugin-under-test.mjs');
await writeFile(modulePath, bundle.outputFiles[0].text);
const api = await import(pathToFileURL(modulePath));

function editorFor(initial) {
  let text = initial;
  let cursor = { line: initial.split('\n').length - 1, ch: 0 };
  let reads = 0;
  const offset = pos => text.split('\n').slice(0, pos.line).reduce((sum, line) => sum + line.length + 1, 0) + pos.ch;
  return {
    getValue: () => text,
    getSelection: () => text,
    somethingSelected: () => false,
    lineCount: () => text.split('\n').length,
    lastLine: () => text.split('\n').length - 1,
    getLine: line => { reads++; return text.split('\n')[line] ?? ''; },
    getCursor: which => which === 'from' ? { line: 0, ch: 0 } : cursor,
    setCursor: value => { cursor = value; },
    getRange: (from, to) => text.slice(offset(from), offset(to)),
    replaceRange: (value, from, to) => { text = text.slice(0, offset(from)) + value + text.slice(offset(to)); },
    replaceSelection: value => { text = value; },
    readCount: () => reads,
  };
}
const layoutFor = (...names) => api.parseMarkdownMediaToLayout(names.map(name => `![[${name}]]`).join('\n'));
function hostFor(initial) {
  let content = initial;
  const file = new api.TFile('audit.md');
  return {
    app: { vault: {
      getAbstractFileByPath: () => file,
      read: async () => content,
      process: async (_, update) => { content = update(content); return content; },
      modify: async (_, next) => { content = next; },
    } },
    content: () => content,
  };
}
async function check(name, run) {
  try {
    const detail = await run();
    results.push({ name, passed: true, detail });
  } catch (error) {
    results.push({ name, passed: false, detail: error.message });
  }
  console.log(JSON.stringify(results.at(-1)));
}

await check('Mixed image and PDF auto conversion preserves PDF', () => {
  const editor = editorFor('![[cat.png]] ![[manual.pdf]]');
  api.autoConvertCurrentMediaLine(editor);
  api.autoConvertCurrentMediaLine(editor);
  // The split-prefix pass prevents this exact case from being converted as a single line.
  assert.ok(editor.getValue().includes('manual.pdf'));
});
await check('Editing below a tilde-fenced example preserves its literal media link', () => {
  const initial = '~~~markdown\n![[example.png]]\n~~~\nBody';
  const editor = editorFor(initial);
  api.autoConvertCurrentMediaLine(editor);
  assert.equal(editor.getValue(), initial);
});
await check('Converting a selection preserves surrounding prose', () => {
  const commands = [];
  api.registerVisualMediaCommands({ addCommand: c => commands.push(c), registerEvent() {}, app: { workspace: { on() {} } } }, {});
  const editor = editorFor('BEFORE\n![[cat.png]]\nAFTER');
  commands.find(c => c.id === 'convert-selected-media-to-layout').editorCallback(editor);
  assert.ok(editor.getValue().includes('BEFORE') && editor.getValue().includes('AFTER'), 'Both prose paragraphs disappeared from the converted selection');
});
await check('Native fallback flag survives serialization and parsing', () => {
  const layout = layoutFor('cat.png');
  layout.nativeFallback = true;
  assert.equal(api.parseVisualMediaLayout(api.serializeVisualMediaLayout(layout)).nativeFallback, true);
});
await check('Saving layout preserves unrelated code block whitespace', async () => {
  const layout = layoutFor('cat.png');
  const unrelated = '```text\nfirst\n\n\nlast\n```';
  const host = hostFor(`${unrelated}\n\n${api.serializeVisualMediaLayoutBlock(layout)}`);
  await api.saveVisualMediaLayout({ app: host.app, context: { sourcePath: 'audit.md', getSectionInfo: () => null }, containerEl: {}, layout, source: api.serializeVisualMediaLayout(layout) });
  assert.ok(host.content().includes(unrelated), 'Saving the media collapsed blank lines in an unrelated code block');
});
await check('Repeated save targets the same one of two identical layouts', async () => {
  const layout = layoutFor('cat.png');
  const source = api.serializeVisualMediaLayout(layout);
  const block = api.serializeVisualMediaLayoutBlock(layout);
  const host = hostFor(`${block}\n\nSEPARATOR\n\n${block}`);
  let line = 0;
  const options = { app: host.app, context: { sourcePath: 'audit.md', getSectionInfo: () => line === null ? null : { lineStart: line } }, containerEl: {}, layout, source };
  layout.rows[0].items[0].align = 'left';
  await api.saveVisualMediaLayout(options);
  line = null;
  layout.rows[0].items[0].align = 'right';
  await api.saveVisualMediaLayout(options);
  const [first, second] = host.content().split('SEPARATOR');
  assert.ok(first.includes('"align": "right"') && !second.includes('"align": "right"'), 'Second save modified the other identical block instead of the original block');
});
await check('Restoration leaves layout examples inside outer code fences unchanged', () => {
  const example = `\`\`\`\`markdown\n${api.serializeVisualMediaLayoutBlock(layoutFor('cat.png'))}\n\`\`\`\``;
  assert.equal(api.restoreLayoutsInContent(example).content, example);
});
await check('Markdown filenames containing parentheses are parsed', () => {
  assert.equal(api.parseMarkdownMediaToLayout('![photo](photos/cat(1).png)')?.rows[0]?.items[0]?.src, 'photos/cat(1).png');
});
await check('Last single row can move into the preceding row', () => {
  const layout = layoutFor('a.png', 'b.png');
  const item = layout.rows[0].items.pop();
  layout.rows.push({ id: 'last', align: 'center', height: 220, items: [item] });
  assert.equal(api.moveItemWithinLayout(layout, item.id, { type: 'item', itemId: layout.rows[0].items[0].id, side: 'left' }), true);
  assert.deepEqual(layout.rows.flatMap(r => r.items.map(i => i.src)), ['b.png', 'a.png']);
});
await check('Cross-layout move handles duplicate media IDs', () => {
  const source = layoutFor('a.png');
  const target = layoutFor('b.png');
  assert.equal(api.moveItemToAnotherLayout(source, target, source.rows[0].items[0].id, { type: 'item', itemId: target.rows[0].items[0].id, side: 'right' }), true);
  assert.equal(source.rows.length, 0);
  assert.equal(new Set(target.rows[0].items.map(i => i.id)).size, 2);
});

const require = createRequire(import.meta.url);
const packages = process.env.AUDIT_NODE_MODULES;
if (packages) {
  const { chromium } = require(path.join(packages, 'playwright'));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.AUDIT_BROWSER_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    await page.setContent('<div id="host" style="width:700px"></div>');
    await page.addStyleTag({ path: path.join(project, 'styles.css') });
    const browserBundle = await build({ ...bundleOptions, stdin: { contents: "export * from './src/renderer'; export * from './src/attachmentRename'; export { TFile } from 'obsidian';", resolveDir: project }, format: 'iife', globalName: 'auditRenderer' });
    await page.addScriptTag({ content: browserBundle.outputFiles[0].text });
    await page.evaluate(() => {
      HTMLElement.prototype.createDiv = function(options) { return this.createEl('div', options); };
      HTMLElement.prototype.createEl = function(tag, options = {}) {
        const el = document.createElement(tag);
        if (options.cls) el.className = options.cls;
        for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
        if (options.text) el.textContent = options.text;
        this.appendChild(el);
        return el;
      };
      window.auditLayout = { version: 1, rows: [{ id: 'row', align: 'center', height: 800, items: ['a', 'b'].map(id => ({ id, type: 'image', src: `${id}.png`, sourceType: 'vault', alt: '', align: 'center', width: 360, aspectRatio: 2, fit: 'contain' })) }] };
      const host = document.getElementById('host');
      const root = host.createDiv({ cls: 'visual-media-layout' });
      const row = root.createDiv({ cls: 'visual-media-layout__row' });
      row.style.setProperty('--visual-media-row-height', '800px');
      const grid = row.createDiv({ cls: 'visual-media-layout__grid' });
      grid.style.gridTemplateColumns = 'minmax(80px, 360fr) minmax(80px, 360fr)';
      for (const item of window.auditLayout.rows[0].items) {
        const card = grid.createDiv({ cls: 'visual-media-layout__item visual-media-layout__item--has-aspect-ratio', attr: { 'data-fit': 'contain', 'data-aspect-ratio': '2', tabindex: '0' } });
        card.style.setProperty('--visual-media-aspect-ratio', '2');
        const frame = card.createDiv({ cls: 'visual-media-layout__media-frame', attr: { 'data-fit-managed': 'true' } });
        frame.style.setProperty('--visual-media-frame-max-width', '1600px');
        frame.style.background = '#538f70';
        window.auditRenderer.renderResizeHandle(root, card, window.auditLayout, 0, 0, {}, 2);
      }
    });
    await check('Column corner resize responds to a 40px inward drag', async () => {
      const card = page.locator('.visual-media-layout__item').first();
      const before = await card.boundingBox();
      const handle = await page.locator('.visual-media-layout__resize-handle').first().boundingBox();
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
      await page.mouse.down();
      await page.mouse.move(handle.x + handle.width / 2 - 40, handle.y + handle.height / 2 - 40, { steps: 8 });
      const after = await card.boundingBox();
      const state = await page.evaluate(() => ({ rowHeight: window.auditLayout.rows[0].height }));
      await page.screenshot({ path: path.join(output, 'resize-dead-zone.png') });
      assert.ok(Math.abs(after.height - before.height) > 1, `Visible height stayed ${before.height}px -> ${after.height}px while row height changed 800px -> ${state.rowHeight}px`);
    });
    await check('Print multi-column rows with captions across A4 pages', async () => {
      await page.goto('about:blank');
      await page.addStyleTag({path: path.join(project, 'styles.css')});
      await page.addScriptTag({content: browserBundle.outputFiles[0].text});
      await page.route('https://vml.test/**', route => {
        const url = new URL(route.request().url());
        const [,row,col] = url.pathname.match(/(\d+)\/([^/]+)\.png/);
        const height = col === '1' ? 360 : 180;
        return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="240" height="'+height+'"><rect width="240" height="'+height+'" fill="'+(col === '1' ? '#3a7869':'#b7593d')+'"/><text x="24" y="95" fill="white" font-size="24">Row '+(+row+1)+' / '+col+'</text></svg>'});
      });
      await page.evaluate(() => {
        HTMLElement.prototype.createDiv = function(options) { return this.createEl('div', options); };
        HTMLElement.prototype.createEl = function(tag, options) {
          const el = document.createElement(tag);
          el.className = options.cls ?? '';
          for (const [k,v] of Object.entries(options.attr ?? {})) el.setAttribute(k,v);
          el.textContent = options.text ?? ''; this.append(el); return el;
        };
        const rows = Array.from({length: 7}, (_, row) => ({
          id: 'r'+row, height: 260, items: [1,2].map((col) => {
            return {id: row+'-'+col,type:'image',src:'https://vml.test/'+row+'/'+col+'.png',width:col*240,caption:'Caption '+(row+1)+' / '+col};
          })
        }));
        for (const [i,row] of rows.entries()) {
          document.body.createEl('hr',{});
          document.body.createEl('h4',{text:'Section '+(i+1)});
          const host = document.body.createDiv({});
          const source = JSON.stringify({version:1, rows:[row]});
          window.auditRenderer.renderVisualMediaLayout({source,containerEl:host,context:{sourcePath:'print.md'},app:{}});
        }
      });
      await page.evaluate(async () => { await Promise.all(Array.from(document.images, img => img.decode())); });
      await page.emulateMedia({media:'print'});
      assert.equal(await page.locator('.visual-media-layout__row').count(),7);
      await page.pdf({path:path.join(output,'pagination.pdf'),format:'A4',margin:{top:'15mm',bottom:'15mm',left:'15mm',right:'15mm'}});
    });
    await page.emulateMedia({media:'screen'});
    await page.evaluate(() => {
      const fence = String.fromCharCode(96).repeat(3);
      window.fixture = (count) => {
        const file = new auditRenderer.TFile('test.md');
        const names = Array.from({length:count}, (_,i) => 'assets/'+(i+1)+'.png');
        window.files = new Set(names);
        const items = names.map((src,i) => ({id:'i'+i,src,type:'image',width:300}));
        window.note = [fence+'visual-media-layout',JSON.stringify({version:1,rows:[{id:'r',height:180,items}]}),fence].join('\n');
        window.reloadFixture = () => {
          const host = document.createElement('div');
          document.body.replaceChildren(host);
          auditRenderer.renderVisualMediaLayout({source:note.split('\n').slice(1,-1).join('\n'), containerEl:host,
            context:{sourcePath:'test.md',getSectionInfo:()=>({lineStart:0})},
            app:{metadataCache:{getFirstLinkpathDest:src=>files.has(src)?new auditRenderer.TFile(src):null},
              vault:{getAbstractFileByPath:()=>file,getResourcePath:f=>'https://vml.test/0/'+f.path.split('/').pop(),
                process:async (_,update)=>{window.note=update(note);}}}});
        };
        reloadFixture();
      };
    });
    const ids = () => page.locator('.visual-media-layout__item').evaluateAll(cards=>cards.map(c=>c.dataset.itemId));
    await check('Swap two cards using mouse, then reopen', async () => {
      await page.evaluate(()=>fixture(2));
      const cards = page.locator('.visual-media-layout__item');
      await page.locator('img').first().evaluate(img=>img.decode());
      const a = await cards.nth(0).boundingBox(), b = await cards.nth(1).boundingBox();
      await page.mouse.move(a.x+a.width/2,a.y+a.height/2);
      await page.mouse.down();
      await page.mouse.move(b.x+b.width*0.75,b.y+b.height/2,{steps:12});
      await page.mouse.up();
      await page.evaluate(()=>reloadFixture());
      assert.deepEqual(await ids(),['i1','i0']);
    });
    for (const key of ['Backspace','Delete']) await check('Delete middle card using '+key+' and reopen',async()=>{
      await page.evaluate(()=>fixture(3));
      await page.locator('.visual-media-layout__item').nth(1).click();
      await page.keyboard.press(key);
      await page.evaluate(()=>reloadFixture());
      assert.deepEqual(await ids(),['i0','i2']);
      assert.equal(await page.evaluate(()=>files.size),3);
    });
    for (const dest of ['assets/renamed.png','archive/1.png']) await check('Resolve saved full path after relocation to '+dest,async()=>{
      await page.evaluate(async dest=>{
        fixture(2); files.delete('assets/1.png'); files.add(dest);
        const file = new auditRenderer.TFile(dest);
        let onRename;
        const vault = {
          on: (event, cb) => { if (event === 'rename') onRename = cb; },
          getFiles: () => [...files].map(path => ({path,name:path.split('/').pop()})),
          getAbstractFileByPath: path => files.has(path) ? {path} : null,
          getMarkdownFiles: () => [{path:'test.md'}],
          cachedRead: async () => note, process: async (_, update) => { window.note = update(note); }
        };
        auditRenderer.registerAttachmentRenames({app:{vault},registerEvent(){}});
        onRename(file,'assets/1.png');
        await new Promise(resolve=>setTimeout(resolve,0));
        reloadFixture();
      },dest);
      assert.equal(await page.locator('.visual-media-layout__missing').count(),0,'Old attachment path could not be resolved');
    });
  } finally { await browser.close(); }
}
await writeFile(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
console.log(`Audit artifacts: ${output}`);
console.log(`Passed ${results.filter(r => r.passed).length}/${results.length}`);
process.exitCode = results.some(r => !r.passed) ? 1 : 0;
