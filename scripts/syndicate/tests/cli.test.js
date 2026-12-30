import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isPublishedArticle,
  parseCsvLine,
  normalizePath,
  validateSchema,
  previewDir,
  chromeProfileDir,
  xhsChromeProfileDir,
  xhsSourceHash,
  statusCheck,
} from '../src/cli.js';
import { createEntry } from '../src/manifest.js';
import { verifyWechatPreviewCache } from '../src/wechat-publish.js';
import { verifyXhsPreviewCache } from '../src/xhs-publish.js';

test('shared page eligibility accepts the published Ugreen bundle and rejects its section', () => {
  const root = 'content/posts/ugreen-notes/';
  assert.equal(isPublishedArticle({ path: `${root}gitlab-kmp-build/index.md`, kind: 'page' }), true);
  assert.equal(isPublishedArticle({ path: `${root}_index.md`, kind: 'section' }), false);
  assert.equal(isPublishedArticle(undefined), false);
});

test('parseCsvLine：引号内逗号与双引号不挤偏列位', () => {
  assert.deepEqual(
    parseCsvLine('path,title,permalink,kind\ncontent/a.md,"标题, 含逗号与""引号""",https://x/p,page'.split('\n')[1]),
    ['content/a.md', '标题, 含逗号与"引号"', 'https://x/p', 'page'],
  );
  assert.deepEqual(parseCsvLine('a,b,c'), ['a', 'b', 'c']);
  assert.deepEqual(parseCsvLine(''), ['']);
});

test('normalizePath：去 ./ 前缀，绝对路径转仓库相对，分隔符统一为 /', () => {
  assert.equal(normalizePath('  ./content/posts/a/index.md  '), 'content/posts/a/index.md');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  assert.equal(normalizePath(path.join(root, 'content/posts/a/index.md')), 'content/posts/a/index.md');
  assert.equal(normalizePath(''), '');
});

test('validateSchema：createEntry 通过；缺字段/多字段/非法值被拒', () => {
  const valid = createEntry({ id: 'synd-abc12345', source: 'content/posts/a/index.md' });
  assert.deepEqual(validateSchema(valid), []);

  const missing = { ...valid };
  delete missing.meta_hash;
  assert.match(validateSchema(missing).join(';'), /缺少字段 meta_hash/);

  const extra = { ...valid, unexpected: 1 };
  assert.match(validateSchema(extra).join(';'), /多余字段 unexpected/);

  assert.match(validateSchema({ ...valid, version: 2 }).join(';'), /version=2/);
  assert.match(validateSchema({ ...valid, id: 'bad' }).join(';'), /id 格式非法/);
  assert.match(validateSchema({ ...valid, phase: 'updating' }).join(';'), /phase 非法/);
  assert.match(validateSchema({ ...valid, source: 'posts/a.md' }).join(';'), /source 非法/);
  assert.match(validateSchema({ ...valid, nonce: 'xyz' }).join(';'), /nonce 非法/);
  assert.match(validateSchema({ ...valid, output_hash: 42 }).join(';'), /output_hash 应为 string 或 null/);
  assert.match(validateSchema({ ...valid, images: [] }).join(';'), /images 应为对象/);
});

test('validateSchema：hash 字段接受 null 与 64 位 hex 字符串', () => {
  const valid = createEntry({ id: 'synd-abc12345', source: 'content/posts/a/index.md' });
  const hashed = {
    ...valid,
    output_hash: 'a'.repeat(64),
    meta_hash: 'b'.repeat(64),
    pending_output_hash: null,
    remote_content_hash: null,
  };
  assert.deepEqual(validateSchema(hashed), []);
});

test('validateSchema(wechat)：接受合法 selected / creating / drafted / published 条目', () => {
  const selected = createEntry({ id: 'synd-11112222', source: 'content/posts/ios-app-traffic-capture-postmortem/index.md' });
  assert.deepEqual(validateSchema(selected, 'wechat'), []);

  const creating = { ...selected, phase: 'creating', draft_id: null };
  assert.deepEqual(validateSchema(creating, 'wechat'), []);

  const drafted = {
    ...selected,
    phase: 'drafted',
    draft_id: '10000123',
    article_id: null,
    url: null,
  };
  assert.deepEqual(validateSchema(drafted, 'wechat'), []);

  const published = {
    ...selected,
    phase: 'published',
    draft_id: '10000123',
    article_id: '2247484463',
    url: 'https://mp.weixin.qq.com/s/6Tppb1uK0e8c6MyzHer8rg',
  };
  assert.deepEqual(validateSchema(published, 'wechat'), []);
});

test('validateSchema(wechat)：拒绝 token= URL、非公开 URL、非纯数字 draft_id/article_id 与缺字段 published', () => {
  const base = createEntry({ id: 'synd-11112222', source: 'content/posts/a/index.md' });

  const tokenUrl = { ...base, phase: 'drafted', draft_id: '10000123', url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=10000123&token=secret123' };
  assert.match(validateSchema(tokenUrl, 'wechat').join(';'), /token/);

  const nonPublicUrl = { ...base, phase: 'drafted', draft_id: '10000123', url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=10000123' };
  assert.match(validateSchema(nonPublicUrl, 'wechat').join(';'), /公开文章链接/);

  const badDraftId = { ...base, phase: 'drafted', draft_id: '0123abc' };
  assert.match(validateSchema(badDraftId, 'wechat').join(';'), /草稿 ID|draft_id/);

  const badArticleId = { ...base, phase: 'published', draft_id: '10000123', article_id: '0123abc', url: 'https://mp.weixin.qq.com/s/abc' };
  assert.match(validateSchema(badArticleId, 'wechat').join(';'), /article_id/);

  const incompletePublished = { ...base, phase: 'published', draft_id: '10000123' };
  assert.match(validateSchema(incompletePublished, 'wechat').join(';'), /article_id/);
});

test('previewDir 与 chromeProfileDir：wechat 使用独立缓存子目录', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  assert.equal(previewDir('juejin', 'synd-11112222'), path.join(root, '.cache/syndicate/synd-11112222'));
  assert.equal(previewDir('zhihu', 'synd-11112222'), path.join(root, '.cache/syndicate/zhihu/synd-11112222'));
  assert.equal(previewDir('wechat', 'synd-11112222'), path.join(root, '.cache/syndicate/wechat/synd-11112222'));
  assert.equal(chromeProfileDir, path.join(root, '.cache/syndicate/wechat/chrome-profile'));
});

test('statusCheck(wechat)：空目录通过，且检测到重复 draft_id 与 token= 泄漏', async () => {
  const tmpEmpty = await mkdtemp(path.join(os.tmpdir(), 'synd-wechat-empty-'));
  const tmpDup = await mkdtemp(path.join(os.tmpdir(), 'synd-wechat-dup-'));
  const errors = [];
  const origError = console.error;
  const origLog = console.log;
  console.error = (...args) => errors.push(args.join(' '));
  console.log = () => {};
  const listPages = async (kind) => (
    kind === 'published'
      ? [{
        path: 'content/posts/ios-app-traffic-capture-postmortem/index.md',
        permalink: 'https://example.com/posts/ios-app-traffic-capture-postmortem/',
        kind: 'page',
        title: 'iOS 抓包复盘',
      }]
      : []
  );
  try {
    const emptyCode = await statusCheck('wechat', { dir: tmpEmpty, checkGit: false, listPages });
    assert.equal(emptyCode, 0);

    const a = {
      ...createEntry({ id: 'synd-aaaa1111', source: 'content/posts/ios-app-traffic-capture-postmortem/index.md' }),
      phase: 'drafted',
      draft_id: '10000999',
    };
    const b = {
      ...createEntry({ id: 'synd-bbbb2222', source: 'content/posts/ios-app-traffic-capture-postmortem/index.md' }),
      phase: 'drafted',
      draft_id: '10000999',
      url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?token=leak',
    };
    await writeFile(path.join(tmpDup, `${a.id}.json`), JSON.stringify(a, null, 2), 'utf8');
    await writeFile(path.join(tmpDup, `${b.id}.json`), JSON.stringify(b, null, 2), 'utf8');

    const dupCode = await statusCheck('wechat', { dir: tmpDup, checkGit: false, listPages });
    assert.equal(dupCode, 1);
    const joined = errors.join('\n');
    assert.match(joined, /10000999/);
    assert.match(joined, /token/);
  } finally {
    console.error = origError;
    console.log = origLog;
    await rm(tmpEmpty, { recursive: true, force: true });
    await rm(tmpDup, { recursive: true, force: true });
  }
});

test('verifyWechatPreviewCache：篡改 cover.png 或缺少 article_sha256 时在打开浏览器前拒绝', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'synd-wechat-preview-'));
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');
  try {
    const html = '<section><p>hello</p></section>';
    const cover = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await writeFile(path.join(dir, 'article.html'), html, 'utf8');
    await writeFile(path.join(dir, 'cover.png'), cover);

    const validPreview = {
      version: 1,
      id: 'synd-11112222',
      source: 'content/posts/a/index.md',
      source_hash: 'src-hash',
      previewed_output_hash: 'out-hash',
      article_sha256: sha(Buffer.from(html, 'utf8')),
      cover_file: 'cover.png',
      cover_sha256: sha(cover),
      assets: [],
      title: '测试标题',
      digest: '',
      author: '主线程之外',
      previewed_at: new Date().toISOString(),
    };

    const ok = await verifyWechatPreviewCache({
      preview: validPreview,
      previewDir: dir,
      expectedSourceHash: 'src-hash',
    });
    assert.equal(ok.html, html);

    const missingArticleSha = { ...validPreview };
    delete missingArticleSha.article_sha256;
    await assert.rejects(
      () => verifyWechatPreviewCache({ preview: missingArticleSha, previewDir: dir, expectedSourceHash: 'src-hash' }),
      /重新 preview/,
    );

    await writeFile(path.join(dir, 'cover.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]));
    await assert.rejects(
      () => verifyWechatPreviewCache({ preview: validPreview, previewDir: dir, expectedSourceHash: 'src-hash' }),
      /重新 preview/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('validateSchema(xhs)：接受合法 selected / creating / drafted 条目', () => {
  const selected = createEntry({ id: 'synd-11112222', source: 'content/posts/ios-app-traffic-capture-postmortem/index.md' });
  assert.deepEqual(validateSchema(selected, 'xhs'), []);

  const creating = { ...selected, phase: 'creating', draft_id: null, article_id: null, url: null };
  assert.deepEqual(validateSchema(creating, 'xhs'), []);

  const drafted = {
    ...selected,
    phase: 'drafted',
    draft_id: '550e8400-e29b-41d4-a716-446655440000',
    article_id: null,
    url: null,
  };
  assert.deepEqual(validateSchema(drafted, 'xhs'), []);

  const published = {
    ...selected,
    phase: 'published',
    draft_id: '550e8400-e29b-41d4-a716-446655440000',
    article_id: '6b345682000000001203c0e1',
    url: 'https://www.xiaohongshu.com/explore/6b345682000000001203c0e1',
  };
  assert.deepEqual(validateSchema(published, 'xhs'), []);
});

test('validateSchema(xhs)：拒绝缺字段 published、token/xsec_token URL、未发布非空 article_id/url 与非法 draft_id', () => {
  const base = createEntry({ id: 'synd-11112222', source: 'content/posts/a/index.md' });
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  const noteId = '6b345682000000001203c0e1';

  const incompletePublished = { ...base, phase: 'published', draft_id: uuid };
  assert.match(validateSchema(incompletePublished, 'xhs').join(';'), /article_id/);

  const badArticleId = { ...base, phase: 'published', draft_id: uuid, article_id: 'not-hex', url: `https://www.xiaohongshu.com/explore/${noteId}` };
  assert.match(validateSchema(badArticleId, 'xhs').join(';'), /article_id/);

  const tokenUrl = { ...base, phase: 'published', draft_id: uuid, article_id: noteId, url: `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=secret` };
  assert.match(validateSchema(tokenUrl, 'xhs').join(';'), /xsec_token/);

  const mismatchUrl = { ...base, phase: 'published', draft_id: uuid, article_id: noteId, url: 'https://www.xiaohongshu.com/explore/6b345ae200000000040196b7' };
  assert.match(validateSchema(mismatchUrl, 'xhs').join(';'), /不匹配/);

  const withArticleId = { ...base, phase: 'drafted', draft_id: uuid, article_id: noteId };
  assert.match(validateSchema(withArticleId, 'xhs').join(';'), /article_id/);

  const withUrl = { ...base, phase: 'drafted', draft_id: uuid, url: `https://www.xiaohongshu.com/explore/${noteId}` };
  assert.match(validateSchema(withUrl, 'xhs').join(';'), /url/);

  const nonUuid = { ...base, phase: 'drafted', draft_id: '10000123' };
  assert.match(validateSchema(nonUuid, 'xhs').join(';'), /UUID/);

  const upperUuid = { ...base, phase: 'drafted', draft_id: uuid.toUpperCase() };
  assert.match(validateSchema(upperUuid, 'xhs').join(';'), /UUID/);

  const draftedWithoutId = { ...base, phase: 'drafted', draft_id: null, article_id: null, url: null };
  assert.match(validateSchema(draftedWithoutId, 'xhs').join(';'), /draft_id|UUID/);
});

test('previewDir 与 xhsChromeProfileDir：xhs 使用独立缓存子目录', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  assert.equal(previewDir('xhs', 'synd-11112222'), path.join(root, '.cache/syndicate/xhs/synd-11112222'));
  assert.equal(xhsChromeProfileDir, path.join(root, '.cache/syndicate/xhs/chrome-profile'));
});

test('statusCheck(xhs)：空目录通过，且检测到重复 draft_id UUID 与非空 url', async () => {
  const tmpEmpty = await mkdtemp(path.join(os.tmpdir(), 'synd-xhs-empty-'));
  const tmpDup = await mkdtemp(path.join(os.tmpdir(), 'synd-xhs-dup-'));
  const errors = [];
  const origError = console.error;
  const origLog = console.log;
  console.error = (...args) => errors.push(args.join(' '));
  console.log = () => {};
  const listPages = async (kind) => (
    kind === 'published'
      ? [{
        path: 'content/posts/ios-app-traffic-capture-postmortem/index.md',
        permalink: 'https://example.com/posts/ios-app-traffic-capture-postmortem/',
        kind: 'page',
        title: 'iOS 抓包复盘',
      }]
      : []
  );
  const dupUuid = '550e8400-e29b-41d4-a716-446655440000';
  try {
    const emptyCode = await statusCheck('xhs', { dir: tmpEmpty, checkGit: false, listPages });
    assert.equal(emptyCode, 0);

    const a = {
      ...createEntry({ id: 'synd-aaaa1111', source: 'content/posts/ios-app-traffic-capture-postmortem/index.md' }),
      phase: 'drafted',
      draft_id: dupUuid,
      article_id: null,
      url: null,
    };
    const b = {
      ...createEntry({ id: 'synd-bbbb2222', source: 'content/posts/ios-app-traffic-capture-postmortem/index.md' }),
      phase: 'drafted',
      draft_id: dupUuid,
      article_id: null,
      url: 'https://www.xiaohongshu.com/explore/abc',
    };
    await writeFile(path.join(tmpDup, `${a.id}.json`), JSON.stringify(a, null, 2), 'utf8');
    await writeFile(path.join(tmpDup, `${b.id}.json`), JSON.stringify(b, null, 2), 'utf8');

    const dupCode = await statusCheck('xhs', { dir: tmpDup, checkGit: false, listPages });
    assert.equal(dupCode, 1);
    const joined = errors.join('\n');
    assert.match(joined, new RegExp(dupUuid));
    assert.match(joined, /url/);
  } finally {
    console.error = origError;
    console.log = origLog;
    await rm(tmpEmpty, { recursive: true, force: true });
    await rm(tmpDup, { recursive: true, force: true });
  }
});

test('verifyXhsPreviewCache 与 xhsSourceHash：缺失 preview.json 或 wechat_url 变更时拒绝', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'synd-xhs-preview-'));
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');
  const article = {
    rendered: '<p>hello</p>',
    permalink: 'https://example.com/posts/a/',
    title: '测试标题',
    description: '测试摘要',
    tags: ['原创'],
    categories: ['工程'],
  };
  const overrides = { keep_style: true, font: 'system-v1', theme: 'default' };
  const wechatUrl = 'https://mp.weixin.qq.com/s/6Tppb1uK0e8c6MyzHer8rg';
  const changedWechatUrl = 'https://mp.weixin.qq.com/s/AnotherArticleId12345';
  const expectedHash = xhsSourceHash({
    article,
    wechatUrl,
    wechatArticleId: '2247484463',
    overrides,
    coverRenderVersion: '1',
  });
  const changedHash = xhsSourceHash({
    article,
    wechatUrl: changedWechatUrl,
    wechatArticleId: '2247484463',
    overrides,
    coverRenderVersion: '1',
  });
  assert.notEqual(expectedHash, changedHash);

  try {
    const cover = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await writeFile(path.join(dir, 'cover.png'), cover);

    const validPreview = {
      version: 1,
      id: 'synd-11112222',
      source: 'content/posts/a/index.md',
      wechat_url: wechatUrl,
      wechat_article_id: '2247484463',
      cover_file: 'cover.png',
      cover_sha256: sha(cover),
      source_hash: expectedHash,
      previewed_output_hash: 'out-hash-1',
      keep_style: true,
      font: 'system-v1',
      theme: 'default',
      title: '测试标题',
      cover_title: '测试标题',
      subtitle: '',
      resolved_cover_provider: 'gradient',
      prompt: null,
      seed: 1,
      warning: null,
    };

    const ok = await verifyXhsPreviewCache({
      preview: validPreview,
      previewDir: dir,
      expectedSourceHash: expectedHash,
    });
    assert.equal(ok.wechatUrl, wechatUrl);
    assert.equal(ok.coverFile, path.join(dir, 'cover.png'));

    await assert.rejects(
      () => verifyXhsPreviewCache({ preview: null, previewDir: dir, expectedSourceHash: expectedHash }),
      /重新 preview/,
    );

    await assert.rejects(
      () => verifyXhsPreviewCache({ preview: validPreview, previewDir: dir, expectedSourceHash: changedHash }),
      /重新 preview/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
