import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEntry, loadEntry, saveEntry } from '../src/manifest.js';
import { CliError } from '../src/args.js';
import { runWechatOperation, verifyWechatPreviewCache } from '../src/wechat-publish.js';

const APPMSG_ID = '1000012345';
const OTHER_APPMSG_ID = '1000099999';
const TOKEN_URL = `https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&appmsgid=${APPMSG_ID}&token=1234567890`;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const baseBundle = () => ({
  title: '微信草稿测试标题',
  digest: '微信草稿测试摘要',
  author: '主线程之外',
  html: '<section><p>正文</p></section>',
  coverFile: '/tmp/cover.png',
  assets: [],
});

const makeSnapshot = (overrides = {}) => ({
  id: APPMSG_ID,
  url: TOKEN_URL,
  title: '微信草稿测试标题',
  digest: '微信草稿测试摘要',
  author: '主线程之外',
  hasCover: true,
  fingerprint: 'fp-v1',
  shape: {
    text: '正文',
    markers: 0,
    links: [],
    headings: [],
    tables: [],
    code: [],
    images: [],
  },
  ...overrides,
});

async function scenario(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-wechat-pub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = createEntry({ id: 'synd-aabbccdd', source: 'content/posts/a/index.md' });
  const calls = [];
  const client = {
    async createDraft(title) {
      calls.push(['createDraft', title]);
      return APPMSG_ID;
    },
    async writeDraft(id, bundle) {
      calls.push(['writeDraft', id, bundle]);
      return makeSnapshot({ id });
    },
    async inspectDraft(id) {
      calls.push(['inspectDraft', id]);
      return makeSnapshot({ id });
    },
    matches() {
      return true;
    },
  };
  const read = () => loadEntry(dir, entry.id);
  const run = (action, extra = {}) =>
    runWechatOperation({
      dir,
      entry,
      client,
      action,
      bundle: baseBundle(),
      previewHash: 'preview-hash-1',
      ...extra,
    });
  return { dir, entry, client, calls, read, run };
}

async function createPreviewFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'syndicate-wechat-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previewDir = path.join(root, 'preview');
  const assetsDir = path.join(previewDir, 'assets');
  await mkdir(assetsDir, { recursive: true });

  const htmlBytes = Buffer.from('<section><p>SYNDICATE_ASSET_0</p></section>', 'utf8');
  const coverBytes = Buffer.from('fake-cover-png-bytes');
  const assetBytes = Buffer.from('fake-asset-png-bytes');

  const htmlPath = path.join(previewDir, 'article.html');
  const coverPath = path.join(previewDir, 'cover.png');
  const assetPath = path.join(assetsDir, 'asset-0.png');
  await writeFile(htmlPath, htmlBytes);
  await writeFile(coverPath, coverBytes);
  await writeFile(assetPath, assetBytes);

  const preview = {
    version: 1,
    id: 'synd-aabbccdd',
    source: 'content/posts/a/index.md',
    source_hash: 'src-hash-1',
    previewed_output_hash: 'out-hash-1',
    resolved_cover_provider: 'gradient',
    cover_file: 'cover.png',
    cover_sha256: sha256(coverBytes),
    article_sha256: sha256(htmlBytes),
    title: '微信草稿测试标题',
    digest: '微信草稿测试摘要',
    author: '主线程之外',
    assets: [
      {
        marker: 'SYNDICATE_ASSET_0',
        filename: 'asset-0.png',
        mime: 'image/png',
        filePath: assetPath,
        sha256: sha256(assetBytes),
      },
    ],
    previewed_at: '2026-12-26T00:00:00.000Z',
  };

  return { root, previewDir, htmlPath, coverPath, assetPath, preview };
}

test('selected -> creating -> drafted persists draft_id immediately and recovers crash during writeDraft without creating duplicate', async (t) => {
  const { client, calls, read, run } = await scenario(t);
  let crashed = false;
  client.writeDraft = async (id) => {
    calls.push(['writeDraft', id]);
    const mid = await read();
    assert.equal(mid.phase, 'creating');
    assert.equal(mid.draft_id, APPMSG_ID);
    assert.equal(mid.url, null);
    if (!crashed) {
      crashed = true;
      throw new Error('browser crashed mid-write');
    }
    return makeSnapshot({
      id,
      fingerprint: 'fp-recovered',
      shape: {
        text: '正文',
        markers: 0,
        links: [],
        headings: [],
        tables: [],
        code: [],
        images: [
          { url: 'https://mmbiz.qpic.cn/mmbiz_png/abc123/640?wx_fmt=png&tp=webp#imgIndex=0', loaded: true },
        ],
      },
    });
  };

  await assert.rejects(run('draft'), /browser crashed mid-write/);
  const afterCrash = await read();
  assert.equal(afterCrash.phase, 'creating');
  assert.equal(afterCrash.draft_id, APPMSG_ID);
  assert.equal(afterCrash.url, null);

  const resumed = await run('draft', { entry: afterCrash });
  assert.equal(resumed.phase, 'drafted');
  assert.equal(resumed.draft_id, APPMSG_ID);
  assert.equal(resumed.url, null);
  assert.equal(resumed.article_id, null);
  assert.equal(resumed.output_hash, 'preview-hash-1');
  assert.equal(resumed.remote_content_hash, 'fp-recovered');
  assert.deepEqual(resumed.images, { 0: 'https://mmbiz.qpic.cn/mmbiz_png/abc123/640' });
  assert.equal(calls.filter(([name]) => name === 'createDraft').length, 1);
  assert.equal(calls.filter(([name]) => name === 'writeDraft').length, 2);

  const persisted = await read();
  assert.equal(persisted.url, null);
  assert.equal(JSON.stringify(persisted).includes('token='), false);
});

test('WECHAT_BEFORE_CREATE reverts to selected; generic timeout leaves creating + null draft_id and blocks duplicate creation', async (t) => {
  const s1 = await scenario(t);
  s1.client.createDraft = async () => {
    throw Object.assign(new CliError('login failed'), { code: 'WECHAT_BEFORE_CREATE' });
  };
  await assert.rejects(s1.run('draft'), /login failed/);
  const reverted = await s1.read();
  assert.equal(reverted.phase, 'selected');
  assert.equal(reverted.draft_id, null);
  assert.equal(reverted.url, null);

  const s2 = await scenario(t);
  s2.client.createDraft = async () => {
    s2.calls.push(['createDraft']);
    throw new Error('timeout waiting for appmsgid');
  };
  await assert.rejects(s2.run('draft'), /timeout waiting for appmsgid/);
  const stuck = await s2.read();
  assert.equal(stuck.phase, 'creating');
  assert.equal(stuck.draft_id, null);
  assert.equal(stuck.url, null);

  await assert.rejects(s2.run('draft', { entry: stuck }), /adopt/);
  assert.equal(s2.calls.filter(([name]) => name === 'createDraft').length, 1);
});

test('re-running draft on unchanged drafted entry is a no-op', async (t) => {
  const { entry, client, calls, run } = await scenario(t);
  Object.assign(entry, {
    phase: 'drafted',
    draft_id: APPMSG_ID,
    url: null,
    output_hash: 'preview-hash-1',
    remote_content_hash: 'fp-v1',
  });

  const result = await run('draft');
  assert.equal(result.phase, 'drafted');
  assert.equal(result.url, null);
  assert.deepEqual(calls.map(([name]) => name), ['inspectDraft']);
});

test('re-running draft when remote fingerprint drifted throws without calling writeDraft', async (t) => {
  const { entry, client, calls, run } = await scenario(t);
  Object.assign(entry, {
    phase: 'drafted',
    draft_id: APPMSG_ID,
    url: null,
    output_hash: 'old-hash',
    remote_content_hash: 'fp-v1',
  });
  client.inspectDraft = async (id) => {
    calls.push(['inspectDraft', id]);
    return makeSnapshot({ id, fingerprint: 'fp-manual-edit' });
  };

  await assert.rejects(run('draft'), /adopt/);
  assert.deepEqual(calls.map(([name]) => name), ['inspectDraft']);
});

test('re-running draft when inspectDraft returns null throws without calling createDraft', async (t) => {
  const { entry, client, calls, run } = await scenario(t);
  Object.assign(entry, {
    phase: 'drafted',
    draft_id: APPMSG_ID,
    url: null,
    output_hash: 'old-hash',
    remote_content_hash: 'fp-v1',
  });
  client.inspectDraft = async (id) => {
    calls.push(['inspectDraft', id]);
    return null;
  };

  await assert.rejects(run('draft'), /不存在|删除|发布/);
  assert.deepEqual(calls.map(([name]) => name), ['inspectDraft']);
});

test('adopt binds existing appmsgid, keeps url null, and rejects duplicate/missing/conflicting ids', async (t) => {
  const { dir, entry, client, read, run } = await scenario(t);
  client.inspectDraft = async (id) => {
    if (id === '9999999') return null;
    return makeSnapshot({
      id,
      fingerprint: 'fp-adopted',
      shape: {
        text: '正文',
        markers: 0,
        links: [],
        headings: [],
        tables: [],
        code: [],
        images: [{ url: 'https://mmbiz.qpic.cn/mmbiz_jpg/xyz/640?wx_fmt=jpeg', loaded: true }],
      },
    });
  };

  const adopted = await run('adopt', { remoteId: APPMSG_ID });
  assert.equal(adopted.draft_id, APPMSG_ID);
  assert.equal(adopted.article_id, null);
  assert.equal(adopted.url, null);
  assert.equal(adopted.phase, 'drafted');
  assert.equal(adopted.output_hash, null);
  assert.equal(adopted.remote_content_hash, 'fp-adopted');
  assert.deepEqual(adopted.images, { 0: 'https://mmbiz.qpic.cn/mmbiz_jpg/xyz/640' });

  const persisted = await read();
  assert.equal(persisted.url, null);
  assert.equal(JSON.stringify(persisted).includes('token='), false);

  await assert.rejects(run('adopt', { remoteId: OTHER_APPMSG_ID, entry: persisted }), /已.*绑定|另一个/);

  const another = createEntry({ id: 'synd-11223344', source: 'content/posts/b/index.md' });
  await saveEntry(dir, another);
  await assert.rejects(run('adopt', { remoteId: APPMSG_ID, entry: another }), /已绑定/);

  await assert.rejects(run('adopt', { remoteId: '9999999', entry: another }), /不存在|未找到|缺失/);
  await assert.rejects(run('adopt', { remoteId: TOKEN_URL, entry: another }), /无效/);
});

test('rate-limit and security errors from writeDraft preserve draft_id and rethrow immediately without retry', async (t) => {
  for (const code of ['WECHAT_RATE_LIMIT', 'WECHAT_SECURITY_CHECK']) {
    const { client, calls, read, run } = await scenario(t);
    client.writeDraft = async (id) => {
      calls.push(['writeDraft', id]);
      throw Object.assign(new CliError(`blocked: ${code}`), { code });
    };
    await assert.rejects(run('draft'), (err) => err.code === code);
    assert.equal(calls.filter(([name]) => name === 'writeDraft').length, 1);
    const state = await read();
    assert.equal(state.draft_id, APPMSG_ID);
    assert.equal(state.phase, 'creating');
    assert.equal(state.url, null);
  }
});

test('verifyWechatPreviewCache passes when all hashes match and fails on tamper, deletion, traversal, symlink, or source_hash drift', async (t) => {
  const { root, previewDir, coverPath, assetPath, htmlPath, preview } = await createPreviewFixture(t);

  const ok = await verifyWechatPreviewCache({
    preview,
    previewDir,
    expectedSourceHash: 'src-hash-1',
  });
  assert.equal(ok.html, '<section><p>SYNDICATE_ASSET_0</p></section>');
  assert.equal(ok.coverFile, coverPath);
  assert.equal(ok.assets.length, 1);
  assert.equal(ok.assets[0].filePath, assetPath);
  assert.equal(ok.previewedOutputHash, 'out-hash-1');

  await assert.rejects(
    verifyWechatPreviewCache({ preview, previewDir, expectedSourceHash: 'different-src' }),
    CliError,
  );

  await writeFile(coverPath, Buffer.from('tampered-cover'));
  await assert.rejects(
    verifyWechatPreviewCache({ preview, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改，请重新 preview/,
  );
  await writeFile(coverPath, Buffer.from('fake-cover-png-bytes'));

  await writeFile(htmlPath, Buffer.from('<section><p>tampered</p></section>'));
  await assert.rejects(
    verifyWechatPreviewCache({ preview, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改，请重新 preview/,
  );
  await writeFile(htmlPath, Buffer.from('<section><p>SYNDICATE_ASSET_0</p></section>'));

  await unlink(assetPath);
  await assert.rejects(
    verifyWechatPreviewCache({ preview, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改，请重新 preview/,
  );

  const outsideFile = path.join(root, 'outside.png');
  const outsideBytes = Buffer.from('outside-bytes');
  await writeFile(outsideFile, outsideBytes);
  const traversalPreview = {
    ...preview,
    assets: [{ marker: 'SYNDICATE_ASSET_0', filePath: '../outside.png', sha256: sha256(outsideBytes) }],
  };
  await assert.rejects(
    verifyWechatPreviewCache({ preview: traversalPreview, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改，请重新 preview/,
  );

  const linkPath = path.join(previewDir, 'assets', 'evil-link.png');
  await symlink(outsideFile, linkPath);
  const symlinkPreview = {
    ...preview,
    assets: [{ marker: 'SYNDICATE_ASSET_0', filePath: linkPath, sha256: sha256(outsideBytes) }],
  };
  await assert.rejects(
    verifyWechatPreviewCache({ preview: symlinkPreview, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改，请重新 preview/,
  );

  // Task 7 preview.json contract must emit article_sha256; omitting it or using html_sha256 fails loudly.
  const { article_sha256: _omitted, ...missingArticleSha } = preview;
  await assert.rejects(
    verifyWechatPreviewCache({ preview: missingArticleSha, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改，请重新 preview/,
  );
  const aliasOnly = { ...missingArticleSha, html_sha256: _omitted };
  await assert.rejects(
    verifyWechatPreviewCache({ preview: aliasOnly, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改，请重新 preview/,
  );
});
