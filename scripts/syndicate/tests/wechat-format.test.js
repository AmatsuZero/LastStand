import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  WECHAT_FORMAT_VERSION,
  prepareWechatArticle,
  sanitizeWechatMetadata,
  buildWechatPreviewHtml,
} from '../src/wechat-format.js';

const BASE_URL = 'https://laststand.example/LastStand/';
const PERMALINK = 'https://laststand.example/LastStand/posts/demo/';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wechat-format-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const postDir = path.join(dir, 'posts', 'demo');
  await mkdir(postDir, { recursive: true });
  await writeFile(path.join(postDir, 'photo.png'), Buffer.from([137, 80, 78, 71, 1, 2, 3]));
  await writeFile(path.join(postDir, 'pic.jpg'), Buffer.from([255, 216, 255, 1]));
  await writeFile(path.join(postDir, 'anim.gif'), Buffer.from('GIF89a'));
  await writeFile(path.join(postDir, 'modern.webp'), Buffer.from('RIFFdemoWEBP'));
  await writeFile(path.join(postDir, 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
  return { assetDir: dir, postDir };
}

test('exports format version and defaults author to 主线程之外', async (t) => {
  const { assetDir } = await fixture(t);
  assert.equal(WECHAT_FORMAT_VERSION, '1');
  const article = await prepareWechatArticle('Hello world.', {
    title: 'Demo Title',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });
  assert.equal(article.author, '主线程之外');
  assert.equal(article.title, 'Demo Title');
  assert.match(article.html, /^<section style="[^"]+">[\s\S]*<\/section>$/);
  assert.doesNotMatch(article.html, /<style\b/i);
  assert.doesNotMatch(article.html, /<a\b/i);
});

test('renders headings (h1 demoted to h2, h2-h4 inline styled), inline formatting, code blocks, tables, blockquotes, lists, and hr', async (t) => {
  const { assetDir } = await fixture(t);
  const markdown = [
    '# Top Heading',
    '',
    '## Section Two',
    '',
    '### Section Three',
    '',
    '#### Section Four',
    '',
    'Paragraph with **bold**, *italic*, ~~strike~~, and `const a = x < 1`.',
    '',
    '```js',
    'if (a < b && c > 0) {',
    '  console.log("<tag>");',
    '}',
    '```',
    '',
    '| Col A | Col B |',
    '| :--- | ---: |',
    '| 1 | 2 |',
    '',
    '> Quoted line',
    '',
    '- item one',
    '- item two',
    '',
    '1. first',
    '2. second',
    '',
    '---',
  ].join('\n');

  const article = await prepareWechatArticle(markdown, {
    title: 'Style Test',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });

  assert.doesNotMatch(article.html, /<h1\b/i, 'h1 must be demoted to h2');
  assert.match(article.html, /<h2 style="[^"]+">Top Heading<\/h2>/);
  assert.match(article.html, /<h2 style="[^"]+">Section Two<\/h2>/);
  assert.match(article.html, /<h3 style="[^"]+">Section Three<\/h3>/);
  assert.match(article.html, /<h4 style="[^"]+">Section Four<\/h4>/);
  assert.match(article.html, /<strong style="[^"]+">bold<\/strong>/);
  assert.match(article.html, /<em style="[^"]+">italic<\/em>/);
  assert.match(article.html, /<del style="[^"]+">strike<\/del>/);
  assert.match(article.html, /<code style="[^"]+">const a = x &lt; 1<\/code>/);
  assert.match(article.html, /<pre style="[^"]*overflow-x:\s*auto[^"]*"><code style="[^"]*white-space:\s*pre[^"]*">if \(a &lt; b &amp;&amp; c &gt; 0\) \{\n  console\.log\(&quot;&lt;tag&gt;&quot;\);\n\}<\/code><\/pre>/);
  assert.match(article.html, /<table style="[^"]*border-collapse:\s*collapse[^"]*">/);
  assert.match(article.html, /<th style="[^"]*border:[^"]*background:[^"]*">Col A<\/th>/);
  assert.match(article.html, /<td style="[^"]*border:[^"]*">1<\/td>/);
  assert.match(article.html, /<td style="[^"]*text-align:\s*right[^"]*">2<\/td>/);
  assert.match(article.html, /<blockquote style="[^"]+">[\s\S]*Quoted line[\s\S]*<\/blockquote>/);
  assert.match(article.html, /<ul style="[^"]+">[\s\S]*<li style="[^"]+">[\s\S]*item one/);
  assert.match(article.html, /<ol style="[^"]+">[\s\S]*<li style="[^"]+">[\s\S]*first/);
  assert.match(article.html, /<hr style="[^"]+"\s*\/?>/);
  assert.doesNotMatch(article.html, /<style\b/i);
  assert.doesNotMatch(article.html, /<a\b/i);
});

test('emits plain-text backlink box at top with 原文首发于 LastStand and full permalink URL', async (t) => {
  const { assetDir } = await fixture(t);
  const article = await prepareWechatArticle('Body paragraph.', {
    title: 'Display Title',
    sourceTitle: 'Original Post Title',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });

  const backlinkPos = article.html.indexOf('原文首发于 LastStand');
  const bodyPos = article.html.indexOf('Body paragraph.');
  assert.ok(backlinkPos !== -1 && backlinkPos < bodyPos, 'backlink box must appear before body');
  assert.match(article.html, /https:\/\/laststand\.example\/LastStand\/posts\/demo\//);
  assert.doesNotMatch(article.html, /<a\b/i);
});

test('converts relative links, external links, footnotes, video tags, and youtube iframes to deduplicated references', async (t) => {
  const { assetDir } = await fixture(t);
  const markdown = [
    'See [Part Five](../part-five/) and [Docs](https://example.com/docs) again [Docs Again](https://example.com/docs).',
    '',
    'Footnote ref[^docs] and second[^note].',
    '',
    '<video src="demo.mp4" controls muted></video>',
    '',
    '<div style="position: relative; padding-bottom: 56.25%; height: 0; overflow: hidden;">',
    '  <iframe src="https://www.youtube.com/embed/abc123XYZ" allowfullscreen></iframe>',
    '</div>',
    '',
    '[^docs]: [Docs](https://example.com/docs)',
    '[^note]: [Extra](https://example.com/extra)',
  ].join('\n');

  const article = await prepareWechatArticle(markdown, {
    title: 'Refs Test',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });

  assert.doesNotMatch(article.html, /<a\b/i);
  assert.doesNotMatch(article.html, /<video\b/i);
  assert.doesNotMatch(article.html, /<iframe\b/i);
  assert.match(article.html, /参考链接/);
  assert.deepEqual(article.references, [
    { index: 1, label: 'Part Five', url: 'https://laststand.example/LastStand/posts/part-five/' },
    { index: 2, label: 'Docs', url: 'https://example.com/docs' },
    { index: 3, label: 'Extra', url: 'https://example.com/extra' },
    { index: 4, label: '▶ 查看样片', url: 'https://laststand.example/LastStand/posts/demo/demo.mp4' },
    { index: 5, label: '▶ 观看视频', url: 'https://www.youtube.com/watch?v=abc123XYZ' },
  ]);
  // Docs URL appears 3 times (two inline links + one footnote) and shares [2]
  const supMatches = article.html.match(/<sup\b[^>]*>\[2\]<\/sup>/g) ?? [];
  assert.equal(supMatches.length, 3);
  assert.match(article.html, /\[1\] Part Five.*https:\/\/laststand\.example\/LastStand\/posts\/part-five\//);
  assert.match(article.html, /\[4\] ▶ 查看样片.*https:\/\/laststand\.example\/LastStand\/posts\/demo\/demo\.mp4/);
  assert.match(article.html, /\[5\] ▶ 观看视频.*https:\/\/www\.youtube\.com\/watch\?v=abc123XYZ/);
});

test('omits 参考链接 section when there are no references', async (t) => {
  const { assetDir } = await fixture(t);
  const article = await prepareWechatArticle('Plain text only.', {
    title: 'No Refs',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });
  assert.deepEqual(article.references, []);
  assert.doesNotMatch(article.html, /参考链接/);
});

test('strips trailing prose punctuation from bare-URL footnotes while preserving balanced parentheses', async (t) => {
  const { assetDir } = await fixture(t);
  const markdown = [
    '中文[^zh]、英文[^en]、百科[^wiki]和括号[^paren]。',
    '',
    '[^zh]: 参见 https://example.com/a。',
    '[^en]: See https://example.com/b.',
    '[^wiki]: https://en.wikipedia.org/wiki/Foo_(bar).',
    '[^paren]: (see https://example.com/c)',
  ].join('\n');

  const article = await prepareWechatArticle(markdown, {
    title: 'Bare URL Punctuation',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });

  assert.deepEqual(article.references, [
    { index: 1, label: '参见 https://example.com/a。', url: 'https://example.com/a' },
    { index: 2, label: 'See https://example.com/b.', url: 'https://example.com/b' },
    { index: 3, label: 'https://en.wikipedia.org/wiki/Foo_(bar).', url: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
    { index: 4, label: '(see https://example.com/c)', url: 'https://example.com/c' },
  ]);
  assert.match(article.html, /\[1\] 参见 https:\/\/example\.com\/a。：https:\/\/example\.com\/a/);
  assert.match(article.html, /\[2\] See https:\/\/example\.com\/b\.：https:\/\/example\.com\/b/);
  assert.match(article.html, /\[3\] https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)\.：https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)/);
  assert.match(article.html, /\[4\] \(see https:\/\/example\.com\/c\)：https:\/\/example\.com\/c/);
});

test('extracts local raster images, svg, mermaid fences, and html-block assets', async (t) => {
  const { assetDir } = await fixture(t);
  const markdown = [
    '![png](photo.png)',
    '',
    '![jpg](pic.jpg)',
    '',
    '![gif](anim.gif)',
    '',
    '![webp](modern.webp)',
    '',
    '![svg](diagram.svg)',
    '',
    '```mermaid',
    'graph TD',
    '  A --> B',
    '```',
    '',
    '<div class="arch-diagram">',
    '  <div class="box">Service A</div>',
    '</div>',
  ].join('\n');

  const article = await prepareWechatArticle(markdown, {
    title: 'Assets Test',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });

  assert.equal(article.assets.length, 7);
  assert.deepEqual(
    article.assets.map((a) => ({ marker: a.marker, kind: a.kind, mime: a.mime })),
    [
      { marker: 'SYNDICATE_ASSET_1', kind: 'image', mime: 'image/png' },
      { marker: 'SYNDICATE_ASSET_2', kind: 'image', mime: 'image/jpeg' },
      { marker: 'SYNDICATE_ASSET_3', kind: 'image', mime: 'image/gif' },
      { marker: 'SYNDICATE_ASSET_4', kind: 'image', mime: 'image/webp' },
      { marker: 'SYNDICATE_ASSET_5', kind: 'svg', mime: 'image/svg+xml' },
      { marker: 'SYNDICATE_ASSET_6', kind: 'mermaid', mime: 'image/png' },
      { marker: 'SYNDICATE_ASSET_7', kind: 'html-block', mime: 'image/png' },
    ],
  );
  assert.equal(article.assets[0].base64, Buffer.from([137, 80, 78, 71, 1, 2, 3]).toString('base64'));
  assert.match(article.assets[4].source, /<svg\b/);
  assert.equal(article.assets[5].source, 'graph TD\n  A --> B');
  assert.match(article.assets[6].html, /class="arch-diagram"/);
  for (let i = 1; i <= 7; i++) {
    assert.match(article.html, new RegExp(`<p[^>]*>SYNDICATE_ASSET_${i}<\/p>`));
  }
  assert.doesNotMatch(article.html, /<p[^>]*>\s*<p[^>]*>SYNDICATE_ASSET_/);
});

test('emits unique marker per duplicate local image slot sharing sha', async (t) => {
  const { assetDir } = await fixture(t);
  const markdown = '![first](photo.png)\n\nBetween text.\n\n![second](photo.png)';
  const article = await prepareWechatArticle(markdown, {
    title: 'Dup Images',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });

  assert.equal(article.assets.length, 2);
  assert.equal(article.assets[0].marker, 'SYNDICATE_ASSET_1');
  assert.equal(article.assets[1].marker, 'SYNDICATE_ASSET_2');
  assert.ok(article.assets[0].sha, 'asset should include sha');
  assert.equal(article.assets[0].sha, article.assets[1].sha, 'duplicate slots share sha');
  assert.match(article.html, /SYNDICATE_ASSET_1[\s\S]*Between text\.[\s\S]*SYNDICATE_ASSET_2/);
});

test('resolves same-directory ./ local image paths while still rejecting ../ traversal', async (t) => {
  const { assetDir } = await fixture(t);
  const opts = { title: 'Dot Slash', permalink: PERMALINK, baseURL: BASE_URL, assetDir };

  const article = await prepareWechatArticle('![alt](./photo.png)', opts);
  assert.equal(article.assets.length, 1);
  assert.equal(article.assets[0].filename, 'photo.png');
  assert.equal(article.assets[0].base64, Buffer.from([137, 80, 78, 71, 1, 2, 3]).toString('base64'));

  await assert.rejects(
    () => prepareWechatArticle('![alt](../secret.png)', opts),
    /越界/,
  );
});

test('rejects external images mentioning 下载 and rejects path traversal or oversized files', async (t) => {
  const { assetDir, postDir } = await fixture(t);
  const opts = { title: 'Asset Errors', permalink: PERMALINK, baseURL: BASE_URL, assetDir };

  await assert.rejects(
    () => prepareWechatArticle('![ext](https://example.com/a.png)', opts),
    /下载/,
  );
  await assert.rejects(
    () => prepareWechatArticle('![bad](../secret.png)', opts),
    /越界|不存在/,
  );
  await assert.rejects(
    () => prepareWechatArticle('![enc](%2e%2e%2fsecret.png)', opts),
    /越界|不存在/,
  );

  const outsideFile = path.join(os.tmpdir(), `outside-${Date.now()}.png`);
  await writeFile(outsideFile, Buffer.from([1, 2, 3]));
  t.after(() => rm(outsideFile, { force: true }));
  await symlink(outsideFile, path.join(postDir, 'escape.png'));
  await assert.rejects(
    () => prepareWechatArticle('![sym](escape.png)', opts),
    /越界/,
  );

  await writeFile(path.join(postDir, 'huge.png'), Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(
    () => prepareWechatArticle('![huge](huge.png)', opts),
    /8 MiB/,
  );

  await writeFile(path.join(postDir, 'note.bmp'), Buffer.from([1, 2]));
  await assert.rejects(
    () => prepareWechatArticle('![bmp](note.bmp)', opts),
    /不支持的图片格式/,
  );
});

test('rejects body text already containing reserved SYNDICATE_ASSET_ marker', async (t) => {
  const { assetDir } = await fixture(t);
  await assert.rejects(
    () => prepareWechatArticle('Literal SYNDICATE_ASSET_1 in text.', {
      title: 'Marker Collision',
      permalink: PERMALINK,
      baseURL: BASE_URL,
      assetDir,
    }),
    /保留|SYNDICATE_ASSET_/,
  );
});

test('sanitizes corporate identifiers in metadata and body when sanitizeCorporateFlag is true while preserving https URLs', async (t) => {
  const { assetDir } = await fixture(t);
  const corpPermalink = 'https://laststand.example/LastStand/posts/ugreen-notes/demo/';
  const meta = sanitizeWechatMetadata(
    {
      title: 'ugreenhome CI on npm.ugreeniot.com',
      digest: 'Deploying ugreen001 build at ugreensmart.com',
      tags: ['ugreen', 'CI'],
      categories: ['ugreen-notes'],
    },
    true,
  );
  assert.deepEqual(meta, {
    title: 'mainapp CI on npm.corp.example.com',
    digest: 'Deploying builduser build at corp.example.com',
    tags: ['corp', 'CI'],
    categories: ['corp-notes'],
  });

  const unsanitized = sanitizeWechatMetadata({ title: 'ugreenhome', digest: 'ugreen', tags: ['ugreen'], categories: ['ugreen'] }, false);
  assert.equal(unsanitized.title, 'ugreenhome');

  const article = await prepareWechatArticle(
    'Host npm.ugreeniot.com and user ugreen001, see [Origin](https://laststand.example/LastStand/posts/ugreen-notes/other/).',
    {
      title: 'ugreenhome note',
      digest: 'About ugreensmart.com and ugreen',
      tags: ['ugreen'],
      categories: ['ugreen-notes'],
      permalink: corpPermalink,
      baseURL: BASE_URL,
      assetDir,
      sanitizeCorporateFlag: true,
    },
  );
  assert.equal(article.title, 'mainapp note');
  assert.equal(article.digest, 'About corp.example.com and corp');
  assert.deepEqual(article.tags, ['corp']);
  assert.deepEqual(article.categories, ['corp-notes']);
  assert.match(article.html, /npm\.corp\.example\.com/);
  assert.match(article.html, /builduser/);
  assert.match(article.html, /https:\/\/laststand\.example\/LastStand\/posts\/ugreen-notes\/demo\//);
  assert.equal(article.references[0].url, 'https://laststand.example/LastStand/posts/ugreen-notes/other/');
});

test('applies sanitizeSensitiveTopics to matching permalinks regardless of sanitizeCorporateFlag', async (t) => {
  const { assetDir } = await fixture(t);

  const tennis = await prepareWechatArticle(
    '但这就涉及版权问题了，这么做差不多就是把比赛现场一比一还原了，这个是会被告侵权的。',
    {
      title: 'CocosTennis',
      permalink: 'https://laststand.example/LastStand/posts/cocostennis/part-three/',
      baseURL: BASE_URL,
      assetDir,
      sanitizeCorporateFlag: false,
    },
  );
  assert.doesNotMatch(tennis.html, /会被告侵权/);
  assert.match(tennis.html, /赛事版权授权/);

  const proxy = await prepareWechatArticle(
    [
      '使用 Clash Verge Rev（混合端口 7897）和两个机场订阅。',
      '',
      '### 3. chatgpt 命令',
      '',
      'pure proxy section',
      '',
      '### 5. Gradle 配置',
      '',
      '网段（`192.168.0.0/16` 网段内）',
    ].join('\n'),
    {
      title: 'Proxy Guide',
      permalink: 'https://laststand.example/LastStand/posts/ugreen-notes/network-proxy-gradle-troubleshooting/',
      baseURL: BASE_URL,
      assetDir,
      sanitizeCorporateFlag: false,
    },
  );
  assert.doesNotMatch(proxy.html, /机场订阅/);
  assert.doesNotMatch(proxy.html, /pure proxy section/);
  assert.doesNotMatch(proxy.html, /192\.168\.0\.0\/16/);
  assert.match(proxy.html, /本地代理客户端（混合端口 7897）/);
  assert.match(proxy.html, /两套代理配置/);
  assert.match(proxy.html, /内网网段/);
});

test('strips footnote css/js outside code fences and rejects unknown shortcodes, dangerous raw HTML, and over-limit title/digest', async (t) => {
  const { assetDir } = await fixture(t);
  const opts = { title: 'Guardrails', permalink: PERMALINK, baseURL: BASE_URL, assetDir };

  const cleaned = await prepareWechatArticle(
    [
      '```html',
      '<link rel="stylesheet" href="./footnotes.css">',
      '<script>alert(1)</script>',
      '{{< example >}}',
      '```',
      '',
      '<link rel="stylesheet" href="./footnotes.css">',
      '<script defer src="./footnotes.js"></script>',
      '',
      'Use <Project Access Token>.',
    ].join('\n'),
    opts,
  );
  assert.match(cleaned.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(cleaned.html, /\{\{&lt; example &gt;\}\}/);
  assert.match(cleaned.html, /&lt;Project Access Token&gt;/);
  const outsideCode = cleaned.html.replace(/<pre[\s\S]*?<\/pre>/g, '');
  assert.doesNotMatch(outsideCode, /footnotes\.(css|js)/);

  await assert.rejects(() => prepareWechatArticle('{{< foo >}}', opts), /短代码/);
  await assert.rejects(() => prepareWechatArticle('<script>alert(1)</script>', opts), /HTML/);
  await assert.rejects(() => prepareWechatArticle('<style>body{}</style>', opts), /HTML/);
  await assert.rejects(() => prepareWechatArticle('<iframe src="https://evil.example"></iframe>', opts), /HTML/);
  await assert.rejects(() => prepareWechatArticle('<form action="/x"></form>', opts), /HTML/);

  await assert.rejects(
    () => prepareWechatArticle('Body', { ...opts, title: '字'.repeat(65) }),
    /64/,
  );
  await assert.rejects(
    () => prepareWechatArticle('Body', { ...opts, digest: '摘'.repeat(121) }),
    /120/,
  );
});

test('does not misparse html-block inside fenced code blocks', async (t) => {
  const { assetDir } = await fixture(t);
  const markdown = [
    '```html',
    '<div class="arch-diagram">',
    '  <div>example</div>',
    '</div>',
    '```',
  ].join('\n');
  const article = await prepareWechatArticle(markdown, {
    title: 'Code Html Block',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });
  assert.equal(article.assets.length, 0);
  assert.match(article.html, /&lt;div class=&quot;arch-diagram&quot;&gt;/);
});

test('builds standalone HTML preview with embedded image data URLs and optional cover', async (t) => {
  const { assetDir } = await fixture(t);
  const article = await prepareWechatArticle('![png](photo.png)\n\n```mermaid\ngraph LR\n  X-->Y\n```', {
    title: 'Preview Title',
    digest: 'Preview Digest',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });
  const html = buildWechatPreviewHtml(article, { coverDataUrl: 'data:image/png;base64,AAAA' });
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /Preview Title/);
  assert.match(html, /Preview Digest/);
  assert.match(html, /主线程之外/);
  assert.match(html, /data:image\/png;base64,AAAA/);
  assert.match(html, /data:image\/png;base64,/);
  assert.match(html, /class="mermaid"/);
});

test('unwraps raw and Hugo md-details blocks (converting Chroma highlight), extracts flow-timeline, and renders centered caption p', async (t) => {
  const { assetDir } = await fixture(t);
  const md = [
    '<details>',
    '<summary>展开查看示例</summary>',
    '',
    '```js',
    'const x = "<details></details>";',
    '```',
    '',
    '</details>',
    '',
    '<details class="md-details">',
    '  <summary>展开 C++ 代码</summary>',
    '  <div class="md-details-body">',
    '<div class="highlight"><pre tabindex="0"><code class="language-cpp" data-lang="cpp"><span style="display:flex"><span>int x = 1 &amp; 2;</span></span></code></pre></div>',
    '  </div>',
    '</details>',
    '',
    '<div class="flow-timeline">',
    '  <div class="ft-title">初始化</div>',
    '</div>',
    '',
    '<p style="text-align:center;color:#94a3b8;font-size:13px;">图 1｜流程总览</p>',
  ].join('\n');

  const res = await prepareWechatArticle(md, {
    title: '细节与流程测试',
    permalink: PERMALINK,
    baseURL: BASE_URL,
    assetDir,
  });

  assert.match(res.html, /▸ 展开查看示例/);
  assert.match(res.html, /&lt;details&gt;&lt;\/details&gt;/);
  assert.match(res.html, /▸ 展开 C\+\+ 代码/);
  assert.match(res.html, /int x = 1 &amp; 2;/);
  assert.ok(!res.html.includes('md-details-body'));
  assert.ok(!res.html.includes('<details>'));
  assert.match(res.html, /text-align:center[^>]*>图 1｜流程总览<\/p>/);
  assert.ok(res.assets.some((a) => a.kind === 'html-block' && a.html.includes('flow-timeline')));
  assert.ok(res.warnings.some((w) => w.includes('2 处折叠块')));
});
