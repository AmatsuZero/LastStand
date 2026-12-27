import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CliError,
  parseCommandArgs,
  parseXArticleId,
  xEditUrl,
} from '../src/args.js';
import { prepareXArticle, buildXCoverHtml, buildXPreviewHtml } from '../src/x-format.js';
import { parseDraftIdFromUrl } from '../src/x-browser.js';
import { runXOperation } from '../src/x-publish.js';
import { createEntry, loadEntry } from '../src/manifest.js';
import { validateSchema } from '../src/cli.js';

const BASE = 'https://amatsuzero.github.io/LastStand/';
const PERMA = `${BASE}posts/demo/`;

test('parseCommandArgs 支持 --platform x 并拒绝 --yes/--update', () => {
  assert.deepEqual(
    parseCommandArgs('select', ['content/posts/a/index.md', '--platform', 'x', '--title', '标题']),
    {
      platform: 'x',
      flags: ['--title'],
      positionals: ['content/posts/a/index.md'],
      values: { title: '标题' },
    },
  );
  assert.equal(parseCommandArgs('draft', ['content/posts/a/index.md', '--platform', 'x']).platform, 'x');
  assert.deepEqual(
    parseCommandArgs('adopt', ['content/posts/a/index.md', '2137138906864984064', '--platform', 'x']).positionals,
    ['content/posts/a/index.md', '2137138906864984064'],
  );
  assert.throws(
    () => parseCommandArgs('publish', ['content/posts/a/index.md', '--platform', 'x', '--yes']),
    (err) => err instanceof CliError && /仅支持推送到草稿箱/.test(err.message),
  );
  assert.throws(
    () => parseCommandArgs('publish', ['content/posts/a/index.md', '--platform', 'x', '--update']),
    (err) => err instanceof CliError && /仅支持推送到草稿箱/.test(err.message),
  );
});

test('parseXArticleId 支持纯 ID 与 edit/article URL', () => {
  assert.equal(parseXArticleId('2137138906864984064'), '2137138906864984064');
  assert.equal(parseXArticleId('https://x.com/compose/articles/edit/2137138906864984064'), '2137138906864984064');
  assert.equal(parseXArticleId('https://x.com/DaubertJzh16s/article/2137138906864984064?s=20'), '2137138906864984064');
  assert.equal(parseXArticleId('https://x.com/DaubertJzh16s/status/2137144253855715399'), '2137144253855715399');
  assert.equal(xEditUrl('2137138906864984064'), 'https://x.com/compose/articles/edit/2137138906864984064');
  const published = createEntry({ id: 'synd-33445566', source: 'content/posts/c/index.md' });
  published.phase = 'published';
  published.draft_id = '2137138906864984064';
  published.article_id = '2137144253855715399';
  published.url = 'https://x.com/DaubertJzh16s/status/2137144253855715399';
  assert.deepEqual(validateSchema(published, 'x'), []);
  assert.equal(parseDraftIdFromUrl('https://x.com/compose/articles/edit/2137138906864984064'), '2137138906864984064');
  assert.equal(parseDraftIdFromUrl('https://x.com/compose/articles'), null);
  assert.throws(() => parseXArticleId('not-an-id'), CliError);
});

test('prepareXArticle 保留原生表格、正确映射标题层级并使用裸 pre 代码块', async () => {
  const md = [
    '## 第一节',
    '',
    '### 小节',
    '',
    '#### 更小标题',
    '',
    '正文含 `inlineCode` 与脚注[^ref-1]。',
    '',
    '| 能力 | 来源 |',
    '| --- | --- |',
    '| 表格 | 原生 |',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '[^ref-1]: https://example.com',
  ].join('\n');

  const out = await prepareXArticle(md, { title: '测试标题', permalink: PERMA, baseURL: BASE });
  assert.match(out.html, /<blockquote><p>本文首发于 <a href="https:\/\/amatsuzero\.github\.io\/LastStand\/posts\/demo\/">测试标题<\/a><\/p><\/blockquote>/);
  assert.match(out.html, /<h1>第一节<\/h1>/);
  assert.match(out.html, /<h2>小节<\/h2>/);
  assert.match(out.html, /<p><strong>更小标题<\/strong><\/p>/);
  assert.match(out.html, /<table><thead><tr><th>能力<\/th><th>来源<\/th><\/tr><\/thead><tbody><tr><td>表格<\/td><td>原生<\/td><\/tr><\/tbody><\/table>/);
  assert.match(out.html, /<pre>const x = 1;<\/pre>/);
  assert.doesNotMatch(out.html, /<pre><code/);
  assert.match(out.html, /<h1>参考资料<\/h1>/);
  assert.equal(out.chunks.length, 1);
  assert.equal(out.chunks[0].type, 'html');
});

test('prepareXArticle 拆解 Mermaid 资产并警告超 4000 字符代码块', async () => {
  const bigCode = 'a'.repeat(4001);
  const md = [
    '前面',
    '',
    '```mermaid',
    'flowchart LR',
    'A --> B',
    '```',
    '',
    '```text',
    bigCode,
    '```',
  ].join('\n');

  const out = await prepareXArticle(md, { title: '资产测试', permalink: PERMA, baseURL: BASE });
  assert.equal(out.assets.length, 1);
  assert.equal(out.assets[0].kind, 'mermaid');
  assert.deepEqual(out.chunks.map((c) => c.type), ['html', 'asset', 'html']);
  assert.ok(out.warnings.some((w) => /4000/.test(w)));
  assert.match(buildXCoverHtml({ title: '标题', tags: ['iOS', '原创'] }), /1200px/);
  assert.match(buildXPreviewHtml(out), /X Articles 预览/);
});

test('prepareXArticle 将 arch-diagram 等标记 HTML 块抽成 html-block 资产', async () => {
  const md = [
    '前面文字',
    '',
    '<div class="arch-diagram">',
    '  <div class="node">A</div>',
    '</div>',
    '',
    '后面文字',
  ].join('\n');

  const out = await prepareXArticle(md, { title: '图表测试', permalink: PERMA, baseURL: BASE });
  assert.equal(out.assets.length, 1);
  assert.equal(out.assets[0].kind, 'html-block');
  assert.deepEqual(out.chunks.map((c) => c.type), ['html', 'asset', 'html']);
});

test('prepareXArticle sanitize=true 脱敏公司词但保留原文 URL', async () => {
  const md = '测试 ugreenhome 与 npm.ugreeniot.com 场景。';
  const out = await prepareXArticle(md, {
    title: '脱敏测试',
    permalink: `${BASE}posts/ugreen-notes/demo/`,
    baseURL: BASE,
    sanitize: true,
  });
  assert.match(out.html, /mainapp/);
  assert.match(out.html, /corp\.example\.com/);
  assert.match(out.html, /posts\/ugreen-notes\/demo\//);
});

test('runXOperation 支持新建、复用更新、拦截无 draft_id 的 creating 与 adopt', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-x-test-'));
  try {
    const entry = createEntry({ id: 'synd-11223344', source: 'content/posts/a/index.md', overrides: { title: 'A' } });
    const calls = [];
    const client = {
      async createDraft() {
        calls.push('create');
        return { draft_id: '2137138906864984064', url: xEditUrl('2137138906864984064'), fingerprint: 'fp1' };
      },
      async updateDraft(id) {
        calls.push(`update:${id}`);
        return { draft_id: id, url: xEditUrl(id), fingerprint: 'fp2' };
      },
      async inspect(id) {
        calls.push(`inspect:${id}`);
        return { id, url: xEditUrl(id), published: false, fingerprint: 'fp3' };
      },
    };

    const created = await runXOperation({
      dir, entry, client, action: 'draft', bundle: { title: 'A', html: '<p>hi</p>' }, previewHash: 'hash1',
    });
    assert.equal(created.phase, 'drafted');
    assert.equal(created.draft_id, '2137138906864984064');
    assert.equal((await loadEntry(dir, entry.id)).output_hash, 'hash1');

    const updated = await runXOperation({
      dir, entry: created, client, action: 'draft', bundle: { title: 'A', html: '<p>v2</p>' }, previewHash: 'hash2',
    });
    assert.equal(updated.remote_content_hash, 'fp2');
    assert.deepEqual(calls, ['create', 'update:2137138906864984064']);

    const stuck = createEntry({ id: 'synd-22334455', source: 'content/posts/b/index.md' });
    stuck.phase = 'creating';
    await assert.rejects(
      () => runXOperation({ dir, entry: stuck, client, action: 'draft', bundle: { title: 'B' } }),
      /adopt/,
    );

    const adopted = await runXOperation({ dir, entry: stuck, client, action: 'adopt', remoteId: '2137138906864984064' });
    assert.equal(adopted.phase, 'drafted');
    assert.equal(adopted.remote_content_hash, 'fp3');
    assert.deepEqual(validateSchema(adopted, 'x'), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
