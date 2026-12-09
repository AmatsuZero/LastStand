import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEntry, loadEntry } from '../src/manifest.js';
import { publishEntry, injectNonce, hasNonce, createJuejinClient } from '../src/publish.js';

// 本机 Node v26 的 TestContext 没有 tempDir()，用 mkdtemp + t.after 代替。
async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-publish-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const N = /^[0-9a-f]{16}$/;

function fakeClient({ remoteDrafts = () => [], crashAfterCreate = false, onCreateDraft, onPublish, onUpdateDraft } = {}) {
  const drafts = remoteDrafts().map((d) => ({ ...d }));
  let createCalls = 0;
  let publishCalls = 0;
  let getDraftCalls = 0;
  let updateCalls = 0;
  let lastCreateMarkdown = null;
  let lastUpdateMarkdown = null;
  return {
    get createCalls() { return createCalls; },
    get publishCalls() { return publishCalls; },
    get getDraftCalls() { return getDraftCalls; },
    get updateCalls() { return updateCalls; },
    get lastCreateMarkdown() { return lastCreateMarkdown; },
    get lastUpdateMarkdown() { return lastUpdateMarkdown; },
    // 模拟真实 list_by_user：只给摘要，正文须 getDraft 回读（设计 §5）。
    async listDrafts() { return drafts.map(({ id }) => ({ id })); },
    async getDraft(id) {
      getDraftCalls++;
      return drafts.find((d) => d.id === id) ?? null;
    },
    async createDraft({ markdown } = {}) {
      createCalls++;
      lastCreateMarkdown = markdown;
      // 服务端先「真的」建了草稿再抛错，才能模拟「超时但已写入」的非幂等场景。
      drafts.push({ id: `d-${createCalls}`, mark_content: markdown ?? '' });
      if (onCreateDraft) await onCreateDraft();
      if (crashAfterCreate) throw new Error('模拟 createDraft 写后崩溃');
      return { draft_id: `d-${createCalls}` };
    },
    async updateDraft(draftId, { markdown } = {}) {
      updateCalls++;
      lastUpdateMarkdown = markdown;
      if (onUpdateDraft) await onUpdateDraft();
      return {};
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
  assert.equal(injectNonce(out, 'a1b2c3d4e5f60718'), out, '已有标记时不得重复注入');
  assert.equal(hasNonce(out, 'deadbeefdeadbeef'), false);
  assert.equal(hasNonce(undefined, 'a1b2c3d4e5f60718'), false);
});

test('hasNonce：只认带定界符的完整标记，宽松 nonce= 子串不命中', () => {
  const nonce = 'a1b2c3d4e5f60718';
  assert.equal(hasNonce(injectNonce('正文', nonce), nonce), true);
  assert.equal(hasNonce(`前缀 nonce=${nonce} 后缀`, nonce), false, '没有 HTML 注释定界符不算');
  assert.equal(hasNonce(`<!-- syndicate:nonce=${nonce}extra -->`, nonce), false, 'nonce 后必须直接跟空白与 -->');
  assert.equal(hasNonce('', nonce), false);
  assert.equal(hasNonce(injectNonce('正文', nonce), 'xyz'), false, '非 hex nonce 不参与匹配');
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

test('meta_hash 落盘：记录 draft create 所用 overrides 的快照', async (t) => {
  const dir = await tempDir(t);
  const id = 'synd-abc12345';
  const overrides = { title: 'T', brief: 'B', category: 'C', tags: ['x'] };
  let beforeCreate = null;
  const client = fakeClient({ onCreateDraft: async () => { beforeCreate = await loadEntry(dir, id); } });

  await publishEntry({ dir, entry: createEntry({ id, source: 'x', overrides }), client, markdown: '# 正文' });

  const expected = createHash('sha256').update(JSON.stringify(overrides), 'utf8').digest('hex');
  assert.match(beforeCreate.meta_hash, /^[0-9a-f]{64}$/);
  assert.equal(beforeCreate.meta_hash, expected, '远端写前 meta_hash 必须已落盘');
  assert.equal((await loadEntry(dir, id)).meta_hash, expected, '终态仍保留 meta_hash');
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
  const nonce = 'abcdef0123456789';
  const entry = { ...createEntry({ id: 'synd-abc12345', source: 'x' }), nonce };
  const client = fakeClient({
    remoteDrafts: () => [{ id: 'd-existing', mark_content: injectNonce('已有正文', nonce) }],
  });

  const result = await publishEntry({ dir, entry, client, markdown: '# 正文' });

  assert.equal(client.createCalls, 0, '同 nonce 草稿已存在，绝不能再 createDraft');
  assert.ok(client.getDraftCalls > 0, 'list 只给摘要，必须 getDraft 回读正文才能认领');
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
  assert.equal(remote[0].mark_content, undefined, 'list 只给摘要，正文必须 getDraft 回读');
  const remoteDetail = await client.getDraft(remote[0].id);
  assert.equal(hasNonce(remoteDetail.mark_content, crashed.nonce), true);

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

test('终态保护：已发布条目重入直接返回，不产生任何远端写', async (t) => {
  const dir = await tempDir(t);
  const entry = {
    ...createEntry({ id: 'synd-published', source: 'x' }),
    phase: 'published', article_id: 'a1', draft_id: 'd-1',
    url: 'https://juejin.cn/post/a1', nonce: 'abcdef0123456789',
  };
  const client = fakeClient();

  const result = await publishEntry({ dir, entry, client, markdown: '# 正文' });

  assert.equal(result, entry, '终态重入应原样返回');
  assert.equal(client.getDraftCalls, 0);
  assert.equal(client.createCalls, 0);
  assert.equal(client.publishCalls, 0);
  assert.equal(result.phase, 'published');
  assert.equal(result.article_id, 'a1');
});

test('掘金公开提交超时后保留原草稿，重跑先核对', async (t) => {
  const dir = await tempDir(t);
  const entry = createEntry({ id: 'synd-timeout', source: 'x' });
  const client = fakeClient({ onPublish: () => { throw new Error('提交超时'); } });
  await assert.rejects(publishEntry({ dir, entry, client }), /提交超时/);
  const saved = await loadEntry(dir, entry.id);
  assert.equal(saved.phase, 'publishing');
  await assert.rejects(publishEntry({ dir, entry: saved, client }), /待核对/);
  assert.equal(client.publishCalls, 1);
});

test('掘金明确限流后保留已保存的草稿', async (t) => {
  const dir = await tempDir(t);
  const entry = createEntry({ id: 'synd-limit', source: 'x' });
  const client = fakeClient({ onPublish: () => { throw Object.assign(new Error('操作频繁'), { code: 'JUEJIN_RATE_LIMIT' }); } });
  await assert.rejects(publishEntry({ dir, entry, client }), /操作频繁/);
  const saved = await loadEntry(dir, entry.id);
  assert.equal(saved.phase, 'drafted');
  assert.equal(saved.draft_id, 'd-1');
});

test('force: true 可绕过终态保护（供 Task 6 更新链）', async (t) => {
  const dir = await tempDir(t);
  const entry = {
    ...createEntry({ id: 'synd-force', source: 'x' }),
    phase: 'published', article_id: 'a1', draft_id: 'd-1', nonce: 'abcdef0123456789',
  };
  const client = fakeClient();

  const result = await publishEntry({ dir, entry, client, markdown: '# 正文', force: true });

  assert.equal(client.publishCalls, 1);
  assert.equal(result.phase, 'published');
});

function jsonData(data) {
  return { stdout: JSON.stringify({ ok: true, data }), stderr: '' };
}

function failingExec(stderr) {
  return async () => {
    const err = new Error('Command failed');
    err.stderr = stderr;
    throw err;
  };
}

test('createJuejinClient：失败 JSON 从 stderr 解析出错误码与消息', async () => {
  const stderr = JSON.stringify({ ok: false, error: { code: 'AUTH', message: '登录已过期' } });
  const client = createJuejinClient({ exec: failingExec(stderr) });
  await assert.rejects(client.publish('d-1'), /AUTH: 登录已过期/);
});

test('createJuejinClient：stderr 非 JSON 时原样包裹错误信息', async () => {
  const client = createJuejinClient({ exec: failingExec('command not found\n') });
  await assert.rejects(client.publish('d-1'), /command not found/);
});

test('createJuejinClient：透传 cwd、禁自动更新、设置 timeout、追加 --json', async () => {
  let seen;
  const exec = async (bin, args, opts) => {
    seen = { bin, args, opts };
    return jsonData({ items: [], has_more: false });
  };
  const client = createJuejinClient({ cwd: '/tmp/syndicate-cwd', exec });
  await client.listDrafts();

  assert.equal(seen.bin, 'juejin');
  assert.deepEqual(seen.args, ['draft', 'list', '--page', '1', '--limit', '100', '--json']);
  assert.equal(seen.opts.cwd, '/tmp/syndicate-cwd');
  assert.equal(seen.opts.env.JUEJIN_AUTO_UPDATE, '0', '禁止 CLI 业务命令联网自更新，锁定 0.2.8');
  assert.equal(seen.opts.env.PATH, process.env.PATH, '原环境变量必须保留');
  assert.ok(Number.isFinite(seen.opts.timeout) && seen.opts.timeout > 0);
});

test('createJuejinClient：命令参数与返回值（含 cover、临时文件清理）', async () => {
  const calls = [];
  const exec = async (bin, args) => {
    calls.push(args);
    if (args[1] === 'list') return jsonData({ items: [{ id: '1' }, { id: '2' }] });
    if (args[1] === 'get') return jsonData({ id: args[2], mark_content: '正文' });
    if (args[1] === 'create') {
      assert.equal(await readFile(args[2], 'utf8'), '# 正文');
      return jsonData({ draft_id: 'd-9' });
    }
    if (args[0] === 'article') return jsonData({ article_id: 'a9', url: 'https://juejin.cn/post/a9' });
    throw new Error(`unexpected args: ${args.join(' ')}`);
  };
  const client = createJuejinClient({ exec });

  assert.deepEqual(await client.listDrafts(), [{ id: '1' }, { id: '2' }]);
  assert.deepEqual(await client.getDraft('d-9'), { id: 'd-9', mark_content: '正文' });
  assert.deepEqual(
    await client.createDraft({
      markdown: '# 正文', title: 'T', brief: 'B', category: 'C', tags: ['x', 'y'], cover: 'https://img',
    }),
    { draft_id: 'd-9' },
  );
  const createArgs = calls.find((a) => a[1] === 'create');
  assert.deepEqual(createArgs.slice(0, 2), ['draft', 'create']);
  assert.deepEqual(createArgs.slice(3), [
    '--title', 'T', '--brief', 'B', '--category', 'C', '--tags', 'x,y', '--cover', 'https://img', '--json',
  ]);
  await assert.rejects(readFile(createArgs[2]), { code: 'ENOENT' }, '临时草稿文件应被清理');
  assert.deepEqual(await client.publish('d-9'), { article_id: 'a9', url: 'https://juejin.cn/post/a9' });
  assert.deepEqual(calls.find((a) => a[0] === 'article'), ['article', 'publish', '--draft', 'd-9', '--json']);
});

test('createJuejinClient：listDrafts 分页，has_more 缺失按末页处理', async () => {
  const calls = [];
  const exec = async (bin, args) => {
    calls.push(args);
    if (args[3] === '1') return jsonData({ items: [{ id: '1' }], has_more: true });
    if (args[3] === '2') return jsonData({ items: [{ id: '2' }], has_more: false });
    throw new Error('超出预期页数');
  };
  const client = createJuejinClient({ exec });

  assert.deepEqual(await client.listDrafts(), [{ id: '1' }, { id: '2' }]);
  assert.equal(calls.length, 2);
});

test('createJuejinClient：listDrafts 超过最大页数直接报错，不静默截断', async () => {
  let pages = 0;
  const exec = async () => {
    pages++;
    return jsonData({ items: [{ id: String(pages) }], has_more: true });
  };
  const client = createJuejinClient({ exec });

  await assert.rejects(client.listDrafts(), /超过 10 页/);
  assert.equal(pages, 10);
});

// ---------------------------------------------------------------- 更新链

test('update 模式：复用既有 draft_id，走 draft update → publish，不新建草稿', async (t) => {
  const dir = await tempDir(t);
  const entry = createEntry({ id: 'synd-abc12345', source: 'content/posts/a/index.md' });
  entry.phase = 'published';
  entry.nonce = 'a1b2c3d4e5f60718';
  entry.draft_id = 'd-existing';
  entry.article_id = 'a1';
  entry.url = 'https://juejin.cn/post/a1';
  entry.output_hash = 'old-hash';
  await (await import('../src/manifest.js')).saveEntry(dir, entry);
  const client = fakeClient();
  const out = await publishEntry({ dir, entry, client, markdown: '新正文', update: true });
  assert.equal(client.createCalls, 0, '更新不应新建草稿');
  assert.equal(client.updateCalls, 1);
  assert.equal(client.publishCalls, 1);
  assert.equal(out.lastUpdateMarkdown ?? client.lastUpdateMarkdown, '新正文');
  assert.equal(out.phase, 'published');
  assert.equal(out.pending_output_hash, null);
});

test('update 模式：article_id 变化时记入 previous_article_id，供调用方告警', async (t) => {
  const dir = await tempDir(t);
  const entry = createEntry({ id: 'synd-abc12345', source: 'content/posts/a/index.md' });
  entry.phase = 'published';
  entry.draft_id = 'd-existing';
  entry.article_id = 'a1';
  await (await import('../src/manifest.js')).saveEntry(dir, entry);
  const client = fakeClient({ onPublish: () => {} });
  // 改写 publish 返回值模拟 article_id 变化
  client.publish = async () => ({ article_id: 'a2', url: 'https://juejin.cn/post/a2' });
  const out = await publishEntry({ dir, entry, client, markdown: '新正文', update: true });
  assert.equal(out.previous_article_id, 'a1');
  assert.equal(out.article_id, 'a2');
  assert.equal(out.url, 'https://juejin.cn/post/a2');
});

test('update 模式：缺 article_id/draft_id 时拒绝', async (t) => {
  const dir = await tempDir(t);
  const entry = createEntry({ id: 'synd-abc12345', source: 'content/posts/a/index.md' });
  const client = fakeClient();
  await assert.rejects(
    publishEntry({ dir, entry, client, markdown: 'x', update: true }),
    /更新需要已发布的条目/,
  );
});
