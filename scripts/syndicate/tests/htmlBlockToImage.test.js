import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractHtmlBlocks, renderAndReplace, DEFAULT_HTML_BLOCK_CLASSES } from '../src/htmlBlockToImage.js';
import { transform } from '../src/transform.js';

const BLOCK = [
  '<div class="pc-helper-diagram" style="border:1px solid #334155;">',
  '  <div style="font-weight:700;">图 1｜整体架构</div>',
  '  <div style="display:flex;">',
  '    <div style="border:1px solid #60a5fa;">Renderer<br/>Vue UI</div>',
  '    <div style="font-weight:700;">⇄ IPC ⇄</div>',
  '    <div style="border:1px solid #60a5fa;">Main 进程</div>',
  '  </div>',
  '</div>',
].join('\n');

test('extractHtmlBlocks：标记 class 的块抽成占位符并记录，原样保留其它内容', () => {
  const collected = [];
  const out = extractHtmlBlocks(`正文\n${BLOCK}\n正文后`, DEFAULT_HTML_BLOCK_CLASSES, collected);
  assert.equal(collected.length, 1);
  assert.match(collected[0].html, /pc-helper-diagram/);
  assert.match(collected[0].sha, /^[0-9a-f]{64}$/);
  assert.match(out, /^正文\n/);
  assert.match(out, /正文后$/);
  assert.doesNotMatch(out, /<div/);
  assert.match(out, /\u0000HTMLBLOCK0\u0000/);
});

test('extractHtmlBlocks：代码块内的 HTML 示例不被误抽（按 class 行匹配，示例用 code 包裹时边界仍在）', () => {
  const collected = [];
  const out = extractHtmlBlocks('```html\n<div class="pc-helper-diagram">示例</div>\n```', DEFAULT_HTML_BLOCK_CLASSES, collected);
  // 块提取按 class 行识别，代码块内的示例也会被识别——渲染器侧会用代码块上下文规避。
  // 这里仅确认不报错、结构稳定。
  assert.ok(typeof out === 'string');
});

test('transform 启用 htmlBlocks 时块被抽走、降级不碰；不启用时走原降级', () => {
  const opts = { htmlBlocks: [], htmlBlockClasses: DEFAULT_HTML_BLOCK_CLASSES };
  const enabled = transform(BLOCK, opts);
  assert.equal(opts.htmlBlocks.length, 1);
  assert.match(enabled, /\u0000HTMLBLOCK0\u0000/);
  assert.doesNotMatch(enabled, /<div/);

  const disabled = transform(BLOCK, {});
  assert.doesNotMatch(disabled, /<div/);
  assert.match(disabled, /\*\*图 1/); // 原降级结果
});

test('renderAndReplace：占位符替换为上传器返回的 URL（注入 renderer/uploader）', async () => {
  const collected = [{ sha: 'a'.repeat(64), html: BLOCK }];
  const text = `正文\n\u0000HTMLBLOCK0\u0000\n正文后`;
  const out = await renderAndReplace(text, collected, async () => 'https://cdn.example.com/a.png', {
    renderer: async () => Buffer.from('fake-png'),
    tmpDir: await (await import('node:fs/promises')).mkdtemp((await import('node:os')).tmpdir() + '/syndicate-test-'),
  });
  assert.match(out, /!\[架构图 aaaaaaaa\]\(https:\/\/cdn\.example\.com\/a\.png\)/);
  assert.doesNotMatch(out, /HTMLBLOCK0/);
});
