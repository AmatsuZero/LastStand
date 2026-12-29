import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEntry, loadEntry, saveEntry } from '../src/manifest.js';
import { CliError } from '../src/args.js';
import {
  extractNewDraftUuid,
  runXhsOperation,
  verifyXhsPreviewCache,
} from '../src/xhs-publish.js';

const UUID_1 = '429b31bc-1b9b-42b7-acb1-a189dfe92841';
const UUID_2 = '9c3a7e10-2d4f-4a88-9b11-0f1e2d3c4b5a';
const EXISTING_UUID = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
const WECHAT_PUBLIC_URL = 'https://mp.weixin.qq.com/s/AbC_123-xyz';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const baseBundle = () => ({
  wechatUrl: WECHAT_PUBLIC_URL,
  title: '小红书长文测试标题',
  coverFile: '/tmp/cover.png',
  keepStyle: true,
  font: 'system-v1',
  theme: 'default',
});

async function scenario(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-xhs-pub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = createEntry({ id: 'synd-aabbccdd', source: 'content/posts/a/index.md' });
  const calls = [];
  const client = {
    async importArticle(bundle) {
      calls.push(['importArticle', bundle]);
      return { draftId: UUID_1, title: bundle.title, imageCount: 2, wordCount: 1500 };
    },
    async inspectDraft(uuid) {
      calls.push(['inspectDraft', uuid]);
      return { uuid, updatedAt: 1735430400000 };
    },
  };
  const read = () => loadEntry(dir, entry.id);
  const run = (action, extra = {}) =>
    runXhsOperation({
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
  const root = await mkdtemp(path.join(os.tmpdir(), 'syndicate-xhs-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previewDir = path.join(root, 'preview');
  await mkdir(previewDir, { recursive: true });

  const coverBytes = Buffer.from('fake-xhs-1080x1440-cover-png');
  const coverPath = path.join(previewDir, 'cover.png');
  await writeFile(coverPath, coverBytes);

  const preview = {
    version: 1,
    id: 'synd-aabbccdd',
    source: 'content/posts/a/index.md',
    wechat_url: WECHAT_PUBLIC_URL,
    wechat_article_id: '1000012345',
    cover_file: 'cover.png',
    cover_sha256: sha256(coverBytes),
    source_hash: 'src-hash-1',
    previewed_output_hash: 'out-hash-1',
    keep_style: true,
    font: 'system-v1',
    theme: 'default',
    title: '小红书长文测试标题',
    cover_title: '测试封面标题',
    subtitle: '测试副标题',
    resolved_cover_provider: 'gradient',
  };

  return { root, previewDir, coverPath, coverBytes, preview };
}

test('extractNewDraftUuid extracts unique trailing UUID from IndexedDB keys', () => {
  const before = [`html-article:acct:${EXISTING_UUID}`];
  const after = [...before, `html-article:acct:${UUID_1}`];
  assert.equal(extractNewDraftUuid(before, after), UUID_1);
  assert.equal(extractNewDraftUuid([], [`html-article:60f42141000000000100ba3c:${UUID_2}`]), UUID_2);
});

test('extractNewDraftUuid throws CliError on 0 new keys, 2 new keys, or malformed suffix', () => {
  const k1 = `html-article:acct:${EXISTING_UUID}`;
  const k2 = `html-article:acct:${UUID_1}`;
  const k3 = `html-article:acct:${UUID_2}`;

  assert.throws(() => extractNewDraftUuid([k1], [k1]), CliError);
  assert.throws(() => extractNewDraftUuid([k1], []), CliError);
  assert.throws(() => extractNewDraftUuid([k1], [k1, k2, k3]), CliError);
  assert.throws(() => extractNewDraftUuid([], [UUID_1]), CliError);
  assert.throws(() => extractNewDraftUuid([], ['html-article:acct:not-a-uuid']), CliError);
  assert.throws(() => extractNewDraftUuid([], [`html-article:acct:${UUID_1.toUpperCase()}`]), CliError);
  assert.throws(() => extractNewDraftUuid([], [`html-article:acct:`]), CliError);
  assert.throws(() => extractNewDraftUuid(null, [k2]), CliError);

  assert.throws(
    () => extractNewDraftUuid([], ['html-article:super-secret-acct:bad-suffix']),
    (err) => err instanceof CliError
      && !err.message.includes('super-secret-acct')
      && !err.message.includes('bad-suffix'),
  );
  assert.throws(
    () => extractNewDraftUuid([], ['secret-raw-key-no-colon']),
    (err) => err instanceof CliError && !err.message.includes('secret-raw-key-no-colon'),
  );
});

test('verifyXhsPreviewCache passes on valid cache and rejects tamper, missing sha, traversal, symlink, source drift, or token URLs', async (t) => {
  const { root, previewDir, coverPath, coverBytes, preview } = await createPreviewFixture(t);

  const ok = await verifyXhsPreviewCache({
    preview,
    previewDir,
    expectedSourceHash: 'src-hash-1',
  });
  assert.deepEqual(ok, {
    coverFile: coverPath,
    previewedOutputHash: 'out-hash-1',
    wechatUrl: WECHAT_PUBLIC_URL,
    keepStyle: true,
    font: 'system-v1',
    theme: 'default',
    title: '小红书长文测试标题',
  });

  // Mismatched source_hash
  await assert.rejects(
    verifyXhsPreviewCache({ preview, previewDir, expectedSourceHash: 'different-src' }),
    CliError,
  );

  // Tampered cover.png
  await writeFile(coverPath, Buffer.from('tampered-cover-bytes'));
  await assert.rejects(
    verifyXhsPreviewCache({ preview, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改/,
  );
  await writeFile(coverPath, coverBytes);

  // Missing cover_sha256
  const { cover_sha256: _omittedSha, ...missingSha } = preview;
  await assert.rejects(
    verifyXhsPreviewCache({ preview: missingSha, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改/,
  );

  // Missing previewed_output_hash
  const { previewed_output_hash: _omittedOut, ...missingOut } = preview;
  await assert.rejects(
    verifyXhsPreviewCache({ preview: missingOut, previewDir, expectedSourceHash: 'src-hash-1' }),
    CliError,
  );

  // Path traversal
  const outsideFile = path.join(root, 'outside.png');
  const outsideBytes = Buffer.from('outside-png-bytes');
  await writeFile(outsideFile, outsideBytes);
  await assert.rejects(
    verifyXhsPreviewCache({
      preview: { ...preview, cover_file: '../outside.png', cover_sha256: sha256(outsideBytes) },
      previewDir,
      expectedSourceHash: 'src-hash-1',
    }),
    /预览产物已缺失或被修改/,
  );

  // Symlink escaping previewDir
  const linkPath = path.join(previewDir, 'evil-cover.png');
  await symlink(outsideFile, linkPath);
  await assert.rejects(
    verifyXhsPreviewCache({
      preview: { ...preview, cover_file: 'evil-cover.png', cover_sha256: sha256(outsideBytes) },
      previewDir,
      expectedSourceHash: 'src-hash-1',
    }),
    /预览产物已缺失或被修改/,
  );
  await unlink(linkPath);

  // Deleted cover.png
  await unlink(coverPath);
  await assert.rejects(
    verifyXhsPreviewCache({ preview, previewDir, expectedSourceHash: 'src-hash-1' }),
    /预览产物已缺失或被修改/,
  );
  await writeFile(coverPath, coverBytes);

  // Non-public or token-containing wechat_url
  for (const badUrl of [
    `${WECHAT_PUBLIC_URL}?token=12345`,
    'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&appmsgid=100001&token=999',
    'http://mp.weixin.qq.com/s/AbC_123-xyz',
    'https://mp.weixin.qq.com/s/',
    'https://example.com/s/AbC_123-xyz',
  ]) {
    await assert.rejects(
      verifyXhsPreviewCache({
        preview: { ...preview, wechat_url: badUrl },
        previewDir,
        expectedSourceHash: 'src-hash-1',
      }),
      CliError,
    );
  }
});

test('runXhsOperation draft transitions selected -> creating -> drafted and keeps article_id/url null', async (t) => {
  const { client, calls, read, run } = await scenario(t);
  let sawCreatingOnDisk = false;
  client.importArticle = async (bundle) => {
    calls.push(['importArticle', bundle]);
    const mid = await read();
    assert.equal(mid.phase, 'creating');
    assert.equal(mid.draft_id, null);
    assert.equal(mid.article_id, null);
    assert.equal(mid.url, null);
    sawCreatingOnDisk = true;
    return { draftId: UUID_1, title: bundle.title, imageCount: 2, wordCount: 1500 };
  };

  const result = await run('draft');
  assert.equal(sawCreatingOnDisk, true);
  assert.equal(result.phase, 'drafted');
  assert.equal(result.draft_id, UUID_1);
  assert.equal(result.article_id, null);
  assert.equal(result.url, null);
  assert.equal(result.output_hash, 'preview-hash-1');
  assert.equal(result.pending_output_hash, null);

  const persisted = await read();
  assert.equal(persisted.phase, 'drafted');
  assert.equal(persisted.draft_id, UUID_1);
  assert.equal(persisted.article_id, null);
  assert.equal(persisted.url, null);
  assert.equal(persisted.output_hash, 'preview-hash-1');
});

test('runXhsOperation draft rolls back creating -> selected on XHS_BEFORE_FORMAT and allows retry', async (t) => {
  const s = await scenario(t);
  const preFormatErr = Object.assign(new CliError('login failed before format'), { code: 'XHS_BEFORE_FORMAT' });
  let attempts = 0;
  s.client.importArticle = async (bundle) => {
    attempts += 1;
    s.calls.push(['importArticle']);
    if (attempts === 1) throw preFormatErr;
    return { draftId: UUID_1, title: bundle.title, imageCount: 0, wordCount: 100 };
  };

  await assert.rejects(s.run('draft'), (err) => err === preFormatErr);
  const rolledBack = await s.read();
  assert.equal(rolledBack.phase, 'selected');
  assert.equal(rolledBack.draft_id, null);
  assert.equal(rolledBack.article_id, null);
  assert.equal(rolledBack.url, null);
  assert.equal(rolledBack.pending_output_hash, null);

  const retried = await s.run('draft', { entry: rolledBack });
  assert.equal(retried.phase, 'drafted');
  assert.equal(retried.draft_id, UUID_1);
  assert.equal(retried.article_id, null);
  assert.equal(retried.url, null);
  assert.equal(attempts, 2);
});

test('runXhsOperation draft leaves phase creating + draft_id null on import failure and blocks re-import until adopt', async (t) => {
  for (const error of [
    new Error('timeout after click'),
    new CliError('0 new keys in IndexedDB'),
    new CliError('2 new keys in IndexedDB'),
  ]) {
    const s = await scenario(t);
    s.client.importArticle = async () => {
      s.calls.push(['importArticle']);
      throw error;
    };

    await assert.rejects(s.run('draft'), (err) => err === error);
    const stuck = await s.read();
    assert.equal(stuck.phase, 'creating');
    assert.equal(stuck.draft_id, null);
    assert.equal(stuck.article_id, null);
    assert.equal(stuck.url, null);

    await assert.rejects(s.run('draft', { entry: stuck }), /adopt/);
    assert.equal(s.calls.filter(([name]) => name === 'importArticle').length, 1);

    // Resolving via adopt succeeds
    const adopted = await s.run('adopt', { entry: stuck, remoteId: UUID_2 });
    assert.equal(adopted.phase, 'drafted');
    assert.equal(adopted.draft_id, UUID_2);
    assert.equal(adopted.article_id, null);
    assert.equal(adopted.url, null);
  }
});

test('runXhsOperation draft refuses silent overwrite/re-import when entry is already drafted', async (t) => {
  const { entry, calls, run } = await scenario(t);
  Object.assign(entry, {
    phase: 'drafted',
    draft_id: UUID_1,
    article_id: null,
    url: null,
    output_hash: 'preview-hash-1',
  });

  await assert.rejects(run('draft'), CliError);
  assert.equal(calls.length, 0);
});

test('runXhsOperation adopt validates UUID, prevents duplicate binding, inspects IndexedDB, and keeps article_id/url null', async (t) => {
  const { dir, entry, client, read, run } = await scenario(t);
  client.inspectDraft = async (uuid) => {
    if (uuid === UUID_2) return null;
    return { uuid, updatedAt: 1735430400000 };
  };

  // Invalid UUID formats rejected before touching inspectDraft
  await assert.rejects(run('adopt', { remoteId: `html-article:acct:${UUID_1}` }), CliError);
  await assert.rejects(run('adopt', { remoteId: UUID_1.toUpperCase() }), CliError);
  await assert.rejects(run('adopt', { remoteId: 'not-a-uuid' }), CliError);

  // Missing draft in IndexedDB rejected
  await assert.rejects(run('adopt', { remoteId: UUID_2 }), CliError);

  // Valid adopt
  const adopted = await run('adopt', { remoteId: UUID_1 });
  assert.equal(adopted.phase, 'drafted');
  assert.equal(adopted.draft_id, UUID_1);
  assert.equal(adopted.article_id, null);
  assert.equal(adopted.url, null);
  assert.equal(adopted.output_hash, null);

  const persisted = await read();
  assert.equal(persisted.phase, 'drafted');
  assert.equal(persisted.draft_id, UUID_1);
  assert.equal(persisted.article_id, null);
  assert.equal(persisted.url, null);

  // Reject re-binding to a different UUID on same entry
  await assert.rejects(run('adopt', { entry: persisted, remoteId: EXISTING_UUID }), CliError);

  // Reject binding a UUID already owned by another entry in dir
  const other = createEntry({ id: 'synd-11223344', source: 'content/posts/b/index.md' });
  await saveEntry(dir, other);
  await assert.rejects(run('adopt', { entry: other, remoteId: UUID_1 }), /已绑定/);
});
