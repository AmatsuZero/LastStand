import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeId, createEntry, saveEntry, loadEntry } from '../src/manifest.mjs';

// 本机 Node v26 的 TestContext 没有 tempDir()，用 mkdtemp + t.after 代替。
async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('makeId 生成短随机 ID', () => {
  const id = makeId();
  assert.match(id, /^synd-[0-9a-f]{8}$/);
  assert.notEqual(makeId(), makeId());
});

test('createEntry 初始 phase=selected', () => {
  const e = createEntry({ id: 'synd-abc12345', source: 'content/posts/x/index.md' });
  assert.equal(e.phase, 'selected');
  assert.equal(e.version, 1);
});

test('saveEntry 原子写后 loadEntry 读回一致', async (t) => {
  const dir = await tempDir(t);
  const e = createEntry({ id: 'synd-abc12345', source: 'content/posts/x/index.md' });
  await saveEntry(dir, e);
  assert.deepEqual(await loadEntry(dir, 'synd-abc12345'), e);
});

test('状态文件固定键序、结尾换行，重复保存不留 tmp 且最终内容是最新值', async (t) => {
  const dir = await tempDir(t);
  const id = 'synd-abc12345';
  const first = createEntry({ id, source: 'content/posts/x/index.md', overrides: { brief: '旧' } });
  await saveEntry(dir, first);

  const raw = await readFile(path.join(dir, `${id}.json`), 'utf8');
  assert.ok(raw.endsWith('\n'), '状态文件必须以换行结尾，避免 diff 噪声');
  assert.deepEqual(Object.keys(JSON.parse(raw)), Object.keys(first), 'JSON 键序必须固定');

  const second = { ...first, phase: 'drafted', overrides: { brief: '新' } };
  await saveEntry(dir, second);
  assert.deepEqual(await loadEntry(dir, id), second);
  await assert.rejects(stat(path.join(dir, `${id}.json.tmp`)), { code: 'ENOENT' });
});
