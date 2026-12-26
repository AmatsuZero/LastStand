import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareZhihuArticle, writeZhihuPreview } from '../src/zhihu-format.js';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zhihu-format-'));
  t.after(() => import('node:fs/promises').then(({ rm }) => rm(dir, { recursive: true, force: true })));
  await mkdir(path.join(dir, 'posts', 'demo'), { recursive: true });
  await writeFile(path.join(dir, 'posts', 'demo', 'photo.png'), Buffer.from([1, 2, 3]));
  return dir;
}

test('renders GFM tables, code, repeated footnotes, mermaid and local images deterministically', async (t) => {
  const assetDir = await fixture(t);
  const markdown = [
    '| A | B |', '| - | - |', '| 1 | 2 |', '',
    '```js', 'const x = 1;', '```', '',
    'A[^note] and B[^note].', '', '[^note]: [source](https://example.com/source)', '',
    '```mermaid', 'graph TD', '  A --> B', '```', '',
    '![photo](photo.png)',
  ].join('\n');
  const article = await prepareZhihuArticle(markdown, {
    title: 'Demo', permalink: 'https://laststand.example/LastStand/posts/demo/', baseURL: 'https://laststand.example/LastStand/', assetDir,
  });

  assert.equal(article.title, 'Demo');
  assert.match(article.html, /原文发布于 LastStand/);
  assert.match(article.html, /<table data-draft-node="block" data-draft-type="table" data-size="normal" data-row-style="normal"><tbody><tr><th>A<\/th>/);
  assert.match(article.html, /<pre lang="js">const x = 1;/);
  assert.equal((article.html.match(/data-numero="1"/g) ?? []).length, 2, 'two references share one stable native reference number');
  assert.match(article.html, /data-text="source" data-url="https:\/\/example\.com\/source"/);
  assert.match(article.html, /SYNDICATE_ASSET_1/);
  assert.match(article.html, /SYNDICATE_ASSET_2/);
  assert.deepEqual(article.assets.map(({ marker, kind }) => ({ marker, kind })), [
    { marker: 'SYNDICATE_ASSET_1', kind: 'mermaid' },
    { marker: 'SYNDICATE_ASSET_2', kind: 'image' },
  ]);
  assert.equal(article.assets[1].filename, 'photo.png');
  assert.equal(article.assets[1].base64, Buffer.from([1, 2, 3]).toString('base64'));
  assert.match(writeZhihuPreview(article), /data:image\/png;base64,AQID/);
});

test('uses current Hugo output bytes and rejects missing or escaping local assets', async (t) => {
  const assetDir = await fixture(t);
  const opts = { title: 'Demo', permalink: 'https://laststand.example/LastStand/posts/demo/', baseURL: 'https://laststand.example/LastStand/', assetDir };
  const first = await prepareZhihuArticle('![photo](photo.png)', opts);
  const sameOrigin = await prepareZhihuArticle('![photo](https://laststand.example/LastStand/posts/demo/photo.png)', opts);
  assert.equal(sameOrigin.assets[0].base64, first.assets[0].base64, '同源绝对 URL 也必须读取本次 Hugo 构建产物');
  await writeFile(path.join(assetDir, 'posts', 'demo', 'photo.png'), Buffer.from([4]));
  const second = await prepareZhihuArticle('![photo](photo.png)', opts);
  assert.notEqual(first.assets[0].base64, second.assets[0].base64);
  await assert.rejects(() => prepareZhihuArticle('![bad](../secret.png)', opts), /不存在|越界/);
  await assert.rejects(() => prepareZhihuArticle('![bad](%2e%2e%2fsecret.png)', opts), /不存在|越界/);
});

test('keeps table footnotes and repeated references as stable numbers with their sources', async (t) => {
  const assetDir = await fixture(t);
  const markdown = [
    '正文[^note]。', '',
    '| 项目 | 说明 |', '| - | - |', '| 示例 | 见资料[^note] |', '',
    '[^note]: [参考来源](https://example.com/source)', '', '    补充说明。',
  ].join('\n');
  const article = await prepareZhihuArticle(markdown, {
    title: 'Demo', permalink: 'https://laststand.example/LastStand/posts/demo/', baseURL: 'https://laststand.example/LastStand/', assetDir,
  });

  assert.match(article.html, /<p>正文\[1\]。<\/p>/);
  assert.match(article.html, /<td>见资料\[1\]<\/td>/);
  assert.doesNotMatch(article.html, /data-draft-type="reference"/);
  assert.match(article.html, /<h2>参考资料<\/h2>\s*<p>\[1\] <a href="https:\/\/example\.com\/source">参考来源<\/a><\/p>\s*<p>补充说明。<\/p>/);
});

test('keeps inline code literal without the light background used by Zhihu in dark mode', async (t) => {
  const assetDir = await fixture(t);
  const article = await prepareZhihuArticle('调用 `getUserMedia()`，比较 `value < 3`。\n\n```js\nconst value = 1;\n```', {
    title: 'Demo', permalink: 'https://laststand.example/LastStand/posts/demo/', baseURL: 'https://laststand.example/LastStand/', assetDir,
  });
  assert.match(article.html, /<p>调用 getUserMedia\(\)，比较 value &lt; 3。<\/p>/);
  assert.match(article.html, /<pre lang="js">const value = 1;<\/pre>/);
});

test('preserves table links outside the table and separates adjacent code blocks', async (t) => {
  const assetDir = await fixture(t);
  const markdown = [
    '| 协议 | 下载 |', '| --- | --- |', '| [QUIC](https://example.com/quic) | [原文](https://example.com/quic) |', '',
    '```cpp', '// Windows', '```', '', '```swift', '// macOS', '```',
  ].join('\n');
  const article = await prepareZhihuArticle(markdown, {
    title: 'Demo', permalink: 'https://laststand.example/LastStand/posts/demo/', baseURL: 'https://laststand.example/LastStand/', assetDir,
  });
  assert.match(article.html, /<td>QUIC<\/td><td>原文<\/td>/);
  assert.match(article.html, /<\/table>\s*<p>表格链接\s*<a href="https:\/\/example\.com\/quic">QUIC<\/a><\/p>/);
  assert.match(article.html, /<pre lang="cpp">\/\/ Windows<\/pre>\s*<hr>\s*<pre lang="swift">\/\/ macOS<\/pre>/);
});

test('downgrades rendered video, supports only public HTTPS images, and rejects unsafe markup', async (t) => {
  const assetDir = await fixture(t);
  const opts = { title: 'Demo', permalink: 'https://laststand.example/LastStand/posts/demo/', baseURL: 'https://laststand.example/LastStand/', assetDir };
  const article = await prepareZhihuArticle('<video src="clip.mp4"></video>', opts);
  assert.match(article.html, /查看样片/);
  assert.match(article.html, /https:\/\/laststand\.example\/LastStand\/posts\/demo\/clip\.mp4/);
  await assert.rejects(() => prepareZhihuArticle('![bad](https://cdn.example/a.png)', opts), /不支持外部图片/);
  await assert.rejects(() => prepareZhihuArticle('<script>alert(1)</script>', opts), /原始 HTML/);
  await assert.rejects(() => prepareZhihuArticle('{{< video src="clip.mp4" >}}', opts), /短代码/);
});

test('preserves HTML and shortcodes in code literals while stripping only exact exported footnote assets', async (t) => {
  const assetDir = await fixture(t);
  const opts = { title: 'Demo', permalink: 'https://laststand.example/LastStand/posts/demo/', baseURL: 'https://laststand.example/LastStand/', assetDir };
  const article = await prepareZhihuArticle('```html\n<script>alert(1)</script>\n{{< example >}}\n```\n\n<link rel="stylesheet" href="./footnotes.css">\n<script defer src="./footnotes.js"></script>', opts);
  assert.match(article.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(article.html, /\{\{&lt; example &gt;\}\}/);
  assert.doesNotMatch(article.html, /footnotes\.(css|js)/);
  const placeholder = await prepareZhihuArticle('使用 <Project Access Token>。', opts);
  assert.match(placeholder.html, /&lt;Project Access Token&gt;/);
});

test('unwraps Hugo md-details and converts Chroma highlight blocks to clean pre tags', async (t) => {
  const assetDir = await fixture(t);
  const opts = { title: 'Demo', permalink: 'https://laststand.example/LastStand/posts/demo/', baseURL: 'https://laststand.example/LastStand/', assetDir };
  const markdown = [
    '<details class="md-details">',
    '<summary>展开 / 折叠 PBP 示例 JSON</summary>',
    '<div class="md-details-body">',
    '<div class="highlight"><pre tabindex="0" class="chroma"><code class="language-json" data-lang="json"><span class="line"><span class="cl"><span class="p">{</span></span></span>',
    '<span class="line"><span class="cl">  <span class="nt">&quot;match_id&quot;</span><span class="p">:</span> <span class="s2">&quot;atp-2026&quot;</span></span></span>',
    '<span class="line"><span class="cl"><span class="p">}</span></span></span></code></pre></div>',
    '</div>',
    '</details>',
  ].join('\n');
  const article = await prepareZhihuArticle(markdown, opts);
  assert.match(article.html, /展开 \/ 折叠 PBP 示例 JSON/);
  assert.match(article.html, /<pre lang="json">\{\n  &quot;match_id&quot;: &quot;atp-2026&quot;\n\}<\/pre>/);
  assert.doesNotMatch(article.html, /md-details|chroma|class="line"/);
  assert.ok(article.warnings.some((w) => w.includes('折叠块')));
});
