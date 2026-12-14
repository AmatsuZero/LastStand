import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

let assetsApi;
try {
  assetsApi = await import('../src/assets.js');
} catch (error) {
  assetsApi = { importError: error };
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function withTempRepo(run) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'video-studio-assets-'));
  try {
    mkdirSync(path.join(root, 'video-projects/demo'), { recursive: true });
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function project() {
  return {
    schemaVersion: 1,
    id: 'demo',
    title: 'Demo project',
    sourceRoot: 'content/posts/demo',
    episodes: [{ id: 'episode-01', title: 'Episode one', sourcePaths: ['part-one/index.md'] }],
    defaults: { width: 1080, height: 1920, targetDurationMs: 300000 },
  };
}

function manifest(overrides = {}) {
  return {
    schemaVersion: 1,
    projectId: 'demo',
    assets: [{
      key: 'episode-01-scene-01',
      kind: 'png',
      status: 'planned',
      relativePath: '.cache/video-studio/demo/episode-01/scene-01.png',
      driveFileId: null,
      mimeType: null,
      sizeBytes: null,
      sha256: null,
      episodeId: 'episode-01',
      slideIndex: 1,
      pptxSha256: null,
      ...overrides,
    }],
  };
}

test('loads and validates the planned asset manifest without fabricated file metadata', () => {
  assert.equal(typeof assetsApi.loadAssetManifest, 'function', assetsApi.importError?.message);
  assert.equal(typeof assetsApi.validateAssets, 'function', assetsApi.importError?.message);
  withTempRepo((root) => {
    writeFileSync(path.join(root, 'video-projects/demo/assets.json'), JSON.stringify(manifest()));
    assert.deepEqual(assetsApi.loadAssetManifest(path.join(root, 'video-projects/demo')), manifest());
    assert.deepEqual(assetsApi.validateAssets(project(), manifest(), { repoRoot: root }), []);
  });
});

test('hashes a file with SHA-256', () => {
  assert.equal(typeof assetsApi.hashFile, 'function', assetsApi.importError?.message);
  withTempRepo((root) => {
    const file = path.join(root, 'asset.bin');
    writeFileSync(file, 'known bytes');
    assert.deepEqual(assetsApi.hashFile(file), { algorithm: 'sha256', value: sha256('known bytes') });
  });
});

test('local media are optional for a clean checkout, but required to render and checked when present', () => {
  withTempRepo((root) => {
    const local = manifest({ status: 'local', mimeType: 'image/png', sizeBytes: 3,
      sha256: sha256('png'), pptxSha256: sha256('deck') });
    const options = { repoRoot: root, allowMissingLocal: true };
    const check = () => assetsApi.validateAssets(project(), local, options).map(d => d.code);
    assert.deepEqual(check(), []);
    assert.ok(assetsApi.validateAssets(project(), local, { repoRoot: root }).some(d => d.code === 'ASSET_FILE_NOT_FOUND'));
    const file = path.join(root, local.assets[0].relativePath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'bad');
    assert.ok(check().includes('ASSET_HASH_MISMATCH'));
    writeFileSync(file, 'png');
    assert.deepEqual(check(), []);
    local.assets[0].status = 'ready';
    assert.ok(check().includes('READY_ASSET_FIELD_REQUIRED'));
  });
});

test('rejects duplicate keys, unknown episodes, and malformed asset keys', () => {
  assert.equal(typeof assetsApi.validateAssets, 'function', assetsApi.importError?.message);
  withTempRepo((root) => {
    const duplicated = manifest();
    duplicated.assets.push({ ...duplicated.assets[0], episodeId: 'episode-404' });
    duplicated.assets.push({ ...duplicated.assets[0], key: '' });
    const diagnostics = assetsApi.validateAssets(project(), duplicated, { repoRoot: root });
    const codes = diagnostics.map(({ code }) => code);
    assert.ok(codes.includes('DUPLICATE_ASSET_KEY'));
    assert.ok(codes.includes('INVALID_ASSET_KEY'));
    assert.ok(codes.includes('UNKNOWN_ASSET_EPISODE'));
  });
});

test('rejects repository escape paths and symlink escapes', () => {
  assert.equal(typeof assetsApi.validateAssets, 'function', assetsApi.importError?.message);
  withTempRepo((root) => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'video-studio-assets-outside-'));
    try {
      const assetDir = path.join(root, '.cache/video-studio/demo/episode-01');
      mkdirSync(assetDir, { recursive: true });
      symlinkSync(outside, path.join(assetDir, 'escape'), 'dir');
      for (const relativePath of [
        '../outside.png',
        path.join(os.tmpdir(), 'outside.png'),
        '.cache/video-studio/demo/episode-01/escape/file.png',
      ]) {
        const diagnostics = assetsApi.validateAssets(project(), manifest({ relativePath }), { repoRoot: root });
        assert.ok(diagnostics.some(({ code }) => code === 'ASSET_PATH_OUTSIDE_REPO'));
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('verifies ready file size, file hash, PPTX revision hash, and episode PNG metadata', () => {
  assert.equal(typeof assetsApi.validateAssets, 'function', assetsApi.importError?.message);
  withTempRepo((root) => {
    const bytes = Buffer.from('png bytes');
    const relativePath = '.cache/video-studio/demo/episode-01/scene-01.png';
    const file = path.join(root, relativePath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    const sha = sha256(bytes);
    const pptxSha = 'a'.repeat(64);
    const ready = manifest({
      status: 'ready',
      driveFileId: 'drive-file-id',
      mimeType: 'image/png',
      sizeBytes: bytes.length,
      sha256: sha,
      pptxSha256: pptxSha,
    });
    const episodes = [{
      schemaVersion: 1,
      id: 'episode-01',
      title: 'Episode one',
      scenes: [{
        id: 'scene-01',
        visual: { assetKey: 'episode-01-scene-01', status: 'ready', pptxSha256: pptxSha, exportSha256: sha, slideIndex: 1 },
      }],
    }];

    assert.deepEqual(assetsApi.validateAssets(project(), ready, { repoRoot: root, episodes }), []);
    const stale = structuredClone(ready);
    stale.assets[0].sha256 = 'b'.repeat(64);
    stale.assets[0].pptxSha256 = 'c'.repeat(64);
    const diagnostics = assetsApi.validateAssets(project(), stale, { repoRoot: root, episodes });
    const codes = diagnostics.map(({ code }) => code);
    assert.ok(codes.includes('ASSET_HASH_MISMATCH'));
    assert.ok(codes.includes('PPTX_REVISION_MISMATCH'));
  });
});
