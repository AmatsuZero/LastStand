import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { MemoryStore } from '../../src/drive/memory-store.js';
import { describeAsset, pushAsset, pullAsset } from '../../src/drive/store.js';

async function setup(t) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'drive-test-'));
  t.after(() => rmSync(repoRoot, { recursive: true }));
  const ctx = { repoRoot, projectId: 'blog', episodeId: 'one', store: new MemoryStore() };
  const relativePath = '.cache/video-studio/blog/one/photo.png';
  const path = join(repoRoot, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'photo');
  const asset = await describeAsset(ctx, { relativePath, category: 'png', source: 'slide', mimeType: 'image/png' });
  const { entry } = await pushAsset(ctx, asset);
  const remote = await ctx.store.getMetadata(entry.driveFileId);
  return { ctx, asset, entry, path, remote };
}

test('retry recovers an uploaded object without ledger or duplicates, conflicts fail closed', async t => {
  const { ctx, asset, entry, remote } = await setup(t);
  assert.deepEqual(await pushAsset(ctx, asset), { entry, status: 'reused' });
  assert.equal(ctx.store.files.size, 1);
  remote.sha256Checksum = '0'.repeat(64);
  await assert.rejects(pushAsset(ctx, asset), /checksum/i);
  delete remote.sha256Checksum;
  assert.equal((await pushAsset(ctx, asset)).status, 'reused');
  delete remote.md5Checksum;
  await assert.rejects(pushAsset(ctx, asset), /checksum/i);
  remote.appProperties.assetKey = 'other';
  await assert.rejects(pushAsset(ctx, asset), /conflict/i);
  assert.equal(ctx.store.files.size, 1);
});

test('pull validates bytes before installation, skips matches and preserves local edits', async t => {
  const { ctx, entry, path } = await setup(t);
  assert.equal(await pullAsset(ctx, entry), 'local');
  writeFileSync(path, 'edits');
  await assert.rejects(pullAsset(ctx, entry), /conflict/i);
  assert.equal(readFileSync(path, 'utf8'), 'edits');
  rmSync(path);
  const original = ctx.store.download.bind(ctx.store);
  ctx.store.download = ({ outputPath }) => writeFileSync(outputPath, 'wrong');
  await assert.rejects(pullAsset(ctx, entry), /checksum/i);
  assert.deepEqual(readdirSync(dirname(path)), []);
  ctx.store.download = original;
  assert.equal(await pullAsset(ctx, entry), 'downloaded');
  assert.equal(readFileSync(path, 'utf8'), 'photo');
});
