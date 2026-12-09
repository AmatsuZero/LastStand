import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEntry, loadEntry, saveEntry } from '../src/manifest.js';
import { runZhihuOperation, parseZhihuId } from '../src/zhihu-publish.js';

const id = '2114047854075565007';
const url = `https://zhuanlan.zhihu.com/p/${id}`;
const sourceUrl = 'https://amatsuzero.github.io/LastStand/posts/a/';
const article = { title: '标题', html: '<p>正文</p>', assets: [] };
const snapshot = (overrides = {}) => ({
  id, url, published: true, owned: true, fingerprint: 'remote', links: [sourceUrl], ...overrides,
});

async function scenario(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-zhihu-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = createEntry({ id: 'synd-0123abcd', source: 'content/posts/a/index.md' });
  const calls = [];
  const client = {
    async createDraft() { calls.push('create'); return id; },
    async writeDraft() { calls.push('write'); return snapshot({ published: false, url: `${url}/edit` }); },
    async publish() { calls.push('publish'); return snapshot(); },
    async inspect() { calls.push('inspect'); return snapshot(); },
    matches() { return true; },
  };
  const read = () => loadEntry(dir, entry.id);
  const run = (action, extra = {}) => runZhihuOperation({ entry, dir, client, article, action, sourceUrl, previewHash: 'preview', ...extra });
  return { entry, client, calls, read, run, dir };
}

test('first publish records the assigned draft before changing the body and uses the same ID', async t => {
  const { client, calls, read, run } = await scenario(t);
  const write = client.writeDraft;
  client.writeDraft = async (target, ...args) => {
    assert.equal(target, id);
    assert.equal((await read()).draft_id, id);
    return write(...args);
  };
  const published = await run('publish');
  assert.deepEqual(calls, ['create', 'write', 'publish']);
  assert.equal(published.article_id, id);
  assert.equal(published.output_hash, 'preview');
  assert.equal((await read()).remote_content_hash, 'remote');
});

test('ambiguous submit retains pending state and only reconciles from the public reader', async t => {
  const { entry, client, calls, read, run } = await scenario(t);
  client.publish = async () => { calls.push('publish'); throw new Error('offline'); };
  await assert.rejects(run('publish'), /offline/);
  assert.equal((await read()).phase, 'publishing');
  client.matches = () => false;
  await assert.rejects(run('publish', { entry: await read() }), /待核对/);
  client.matches = () => true;
  assert.equal((await run('publish', { entry: await read() })).article_id, id);
  assert.equal(calls.filter(call => call === 'publish').length, 1);
  assert.equal(entry.draft_id, id);
});

test('known rate limit keeps the verified draft and clears the unknown outcome marker', async t => {
  const { client, calls, read, run } = await scenario(t);
  client.publish = async () => {
    calls.push('publish');
    throw Object.assign(new Error('操作频繁'), { code: 'ZHIHU_RATE_LIMIT' });
  };
  await assert.rejects(run('publish'), /操作频繁/);
  assert.deepEqual(calls, ['create', 'write', 'publish']);
  const state = await read();
  assert.equal(state.phase, 'drafted');
  assert.equal(state.draft_id, id);
  assert.equal(state.pending_output_hash, null);
});

test('update requires the recorded public version and the backend must keep the article ID', async t => {
  const { entry, client, calls, read, run } = await scenario(t);
  Object.assign(entry, { phase: 'published', article_id: id, draft_id: id, url, remote_content_hash: 'remote' });
  client.inspect = async () => snapshot({ fingerprint: 'manual change' });
  await assert.rejects(run('update'), /远端.*变化/);
  assert.deepEqual(calls, []);
  client.inspect = async () => snapshot();
  client.matches = (value) => value.fingerprint === 'staged';
  client.writeDraft = async () => snapshot({ fingerprint: 'staged', url: `${url}/edit` });
  client.publish = async () => snapshot({ id: '999', url: 'https://zhuanlan.zhihu.com/p/999' });
  await assert.rejects(run('update'), /文章 ID/);
  assert.equal((await read()).article_id, id);
  assert.equal((await read()).phase, 'republishing');
});

test('update confirms the original ID and replaces the recorded remote version', async t => {
  const { entry, client, read, run } = await scenario(t);
  Object.assign(entry, { phase: 'published', draft_id: id, article_id: id, url, remote_content_hash: 'remote' });
  client.matches = (value) => value.fingerprint === 'new version';
  client.writeDraft = async (target, _article, options) => {
    assert.equal(target, id);
    assert.equal(options.update, true);
    return snapshot({ fingerprint: 'new version', url: `${url}/edit` });
  };
  client.publish = async (target) => {
    assert.equal(target, id);
    assert.equal((await read()).phase, 'republishing');
    return snapshot({ fingerprint: 'new version' });
  };
  const result = await run('update');
  assert.equal(result.url, url);
  assert.equal(result.remote_content_hash, 'new version');
});

test('an uncertain update cannot be reconciled using the old image at the same position', async t => {
  const { entry, client, read, run } = await scenario(t);
  const withImage = (key) => snapshot({ shape: { images: [{ url: `https://pic-private.zhihu.com/v2-${key}~resize:1440.png` }] } });
  Object.assign(entry, { phase: 'published', draft_id: id, article_id: id, url, remote_content_hash: 'remote', output_hash: 'old-preview' });
  client.inspect = async () => withImage('aaaaaaaa');
  client.writeDraft = async () => withImage('bbbbbbbb');
  client.publish = async () => { throw new Error('ambiguous'); };
  await assert.rejects(run('update'), /ambiguous/);
  await assert.rejects(run('update', { entry: await read() }), /待核对/);
  client.inspect = async () => snapshot({ shape: { images: [{ url: 'https://pic1.zhimg.com/v2-bbbbbbbb_r.jpg' }] } });
  assert.equal((await run('update', { entry: await read() })).phase, 'published');
});

test('adoption recognizes an owned article with the source link and rejects duplicate mappings', async t => {
  const { entry, read, run, dir } = await scenario(t);
  assert.equal(parseZhihuId(`${url}/edit`), id);
  assert.throws(() => parseZhihuId(`https://not-zhihu.example/p/${id}`), /知乎/);
  assert.equal((await run('adopt', { remoteId: id })).article_id, id);
  assert.equal((await read()).remote_content_hash, 'remote');
  const another = createEntry({ id: 'synd-0123abce', source: 'content/posts/b/index.md' });
  await saveEntry(dir, another);
  await assert.rejects(run('adopt', { remoteId: id, entry: another }), /已绑定/);
  assert.equal(entry.article_id, id);
});
