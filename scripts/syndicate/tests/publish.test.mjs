import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEntry, loadEntry } from '../src/manifest.mjs';
import { publishEntry, injectNonce, hasNonce } from '../src/publish.mjs';

// 本机 Node v26 的 TestContext 没有 tempDir()，用 mkdtemp + t.after 代替。
async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-publish-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const N = /^[0-9a-f]{16}$/;

function fakeClient({ remoteDrafts = () => [], crashAfterCreate = false, onCreateDraft, onPublish } = {}) {
  const drafts = remoteDrafts().map((d) => ({ ...d }));
  let createCalls = 0;
  let publishCalls = 0;
  let lastCreateMarkdown = null;
  return {
    get createCalls() { return createCalls; },
    get publishCalls() { return publishCalls; },
    get lastCreateMarkdown() { return lastCreateMarkdown; },
    async listDrafts() { return drafts.map((d) => ({ ...d })); },
    async createDraft({ markdown } = {}) {
      createCalls++;
      lastCreateMarkdown = markdown;
      // 服务端先「真的」建了草稿再抛错，才能模拟「超时但已写入」的非幂等场景。
      drafts.push({ id: `d-${createCalls}`, mark_content: markdown ?? '' });
      if (onCreateDraft) await onCreateDraft();
      if (crashAfterCreate) throw new Error('模拟 createDraft 写后崩溃');
      return { draft_id: `d-${createCalls}` };
    },
    async publish(draftId) {
      publishCalls++;
      if (onPublish) await onPublish();
      return { article_id: 'a1', url: 'https://juejin.cn/post/a1' };
    },
  };
}

test('injectNonce：嵌入可回读 nonce 标记且原文原样保留', () => {
  const body = '# 标题\n\n正文 `code`\n\n```mermaid\nA -->|边：标签| B\n```';
  const out = injectNonce(body, 'a1b2c3d4e5f60718');
  assert.match(out, /nonce=a1b2c3d4e5f60718/);
  assert.ok(out.includes(body), '正文必须原样保留，不能破坏 mermaid/行内代码');
  assert.equal(hasNonce(out, 'a1b2c3d4e5f60718'), true);
  assert.equal(hasNonce(out, 'deadbeefdeadbeef'), false);
  assert.equal(hasNonce(undefined, 'a1b2c3d4e5f60718'), false);
});

test('首次发布：写前落盘 creating+nonce，远端草稿带 nonce，发布后 article_id/url 落盘', async (t) => {
  const dir = await tempDir(t);
  const id = 'synd-abc12345';
  // overrides 里故意带 markdown，验证它不能覆盖掉带 nonce 的正文。
  const entry = createEntry({ id, source: 'x', overrides: { markdown: '不应生效' } });
  let beforeCreate = null;
  const client = fakeClient({ onCreateDraft: async () => { beforeCreate = await loadEntry(dir, id); } });

  const result = await publishEntry({ dir, entry, client, markdown: '# 正文' });

  assert.equal(beforeCreate.phase, 'creating', '任何远端写之前必须先落盘 creating');
  assert.match(beforeCreate.nonce, N);
  assert.equal(hasNonce(client.lastCreateMarkdown, beforeCreate.nonce), true, 'nonce 必须嵌进发给 createDraft 的正文');
  assert.equal(result.phase, 'published');
  assert.equal(result.article_id, 'a1');

  const saved = await loadEntry(dir, id);
  assert.equal(saved.phase, 'published');
  assert.equal(saved.article_id, 'a1');
  assert.equal(saved.url, 'https://juejin.cn/post/a1');
  assert.equal(saved.draft_id, 'd-1');
  assert.equal(saved.nonce, beforeCreate.nonce, 'nonce 全流程稳定');
});

test('publish 调用前状态已落盘 publishing（每步远端写后立即落盘）', async (t) => {
  const dir = await tempDir(t);
  const id = 'synd-abc12345';
  let beforePublish = null;
  const client = fakeClient({ onPublish: async () => { beforePublish = await loadEntry(dir, id); } });

  await publishEntry({ dir, entry: createEntry({ id, source: 'x' }), client, markdown: '# 正文' });

  assert.equal(beforePublish.phase, 'publishing');
  assert.equal(beforePublish.draft_id, 'd-1');
});

test('远端已有同 nonce 草稿时不重复创建，直接认领其 draft_id', async (t) => {
  const dir = await tempDir(t);
  const entry = { ...createEntry({ id: 'synd-abc12345', source: 'x' }), nonce: 'xyz' };
  const client = fakeClient({ remoteDrafts: () => [{ id: 'd-existing', mark_content: '前缀 nonce=xyz 后缀' }] });

  const result = await publishEntry({ dir, entry, client, markdown: '# 正文' });

  assert.equal(client.createCalls, 0, '同 nonce 草稿已存在，绝不能再 createDraft');
  assert.equal(result.draft_id, 'd-existing');
  assert.equal(result.phase, 'published');
});

test('createDraft 崩溃后重跑凭 nonce 恢复，不重复建草稿也不重复发文', async (t) => {
  const dir = await tempDir(t);
  const id = 'synd-abc12345';
  const entry = createEntry({ id, source: 'x' });
  const client = fakeClient({ crashAfterCreate: true });

  // 第一次：服务端已建草稿，但客户端在拿到响应前「崩溃」。
  await assert.rejects(
    publishEntry({ dir, entry, client, markdown: '# 正文' }),
    /模拟 createDraft 写后崩溃/,
  );
  assert.equal(client.createCalls, 1);
  assert.equal(client.publishCalls, 0, '崩溃在 publish 之前，不应已发文');

  const crashed = await loadEntry(dir, id);
  assert.equal(crashed.phase, 'creating');
  assert.match(crashed.nonce, N);
  assert.equal(crashed.draft_id, null, '崩溃时草稿 id 尚未落盘，只能凭 nonce 找回');

  // 服务端其实留下了带 nonce 的草稿 —— 这正是重跑要认领的对象。
  const remote = await client.listDrafts();
  assert.equal(remote.length, 1);
  assert.equal(hasNonce(remote[0].mark_content, crashed.nonce), true);

  // 第二次：模拟进程重启，从磁盘重载状态后重跑。
  const resumed = await loadEntry(dir, id);
  const result = await publishEntry({ dir, entry: resumed, client, markdown: '# 正文' });

  assert.equal(client.createCalls, 1, '重跑绝不能再次 createDraft（非幂等，会重复建草稿）');
  assert.equal(result.nonce, crashed.nonce, '重跑必须复用已落盘的 nonce');
  assert.equal(result.draft_id, remote[0].id, '必须认领崩溃前已建的草稿');
  assert.equal(client.publishCalls, 1, '只发一次文');
  assert.equal(result.phase, 'published');
  assert.equal(result.article_id, 'a1');

  const saved = await loadEntry(dir, id);
  assert.equal(saved.phase, 'published');
  assert.equal(saved.draft_id, remote[0].id);
});
