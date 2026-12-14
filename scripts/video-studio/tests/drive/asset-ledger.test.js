import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetKey, safePath, readLedger, writeLedger } from '../../src/drive/asset-ledger.js';

test('ledger binds immutable versions to one episode and rejects duplicate, unsafe or secret fields', t => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-'));
  t.after(() => rmSync(root, { recursive: true }));
  const ctx = { repoRoot: root, projectId: 'p', episodeId: 'e' };
  const item = {
    projectId: 'p', episodeId: 'e', category: 'audio', source: 'track',
    relativePath: '.cache/video-studio/p/e/audio.wav', mimeType: 'audio/wav',
    sizeBytes: 42, sha256: 'a'.repeat(64), md5: 'a'.repeat(32), driveFileId: 'file',
    createdAt: new Date().toISOString(),
  };
  item.assetKey = assetKey(item);
  assert.notEqual(assetKey({ ...item, sha256: 'b'.repeat(64) }), item.assetKey);
  writeLedger(ctx, [item]);
  for (const patch of [{}, { sha256: 'b'.repeat(64) }, { sessionUri: 'secret' }, { episodeId: 'x' },
    { relativePath: '.cache/video-studio/p/e/../b.wav' }, { relativePath: '.cache/video-studio/p/e/approval.json' }]) {
    const fake = { ...item, ...patch };
    if (patch.relativePath) fake.assetKey = assetKey(fake);
    assert.throws(() => writeLedger(ctx, Object.keys(patch).length ? [fake] : [item, fake]));
  }
  assert.deepEqual(readLedger(ctx), [item]);
  symlinkSync(join(root, 'video-projects'), join(root, '.cache'));
  assert.throws(() => safePath(root, item.relativePath), /symlink/i);
});
