import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from '../../src/cli.js';
import { MemoryStore } from '../../src/drive/memory-store.js';
import { narrationSpec } from '../../src/workflow.js';

const hash = data => createHash('sha256').update(data).digest('hex');
function fixture(t) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'video-sync-'));
  t.after(() => rmSync(repoRoot, { recursive: true }));
  const file = path => join(repoRoot, path);
  function put(path, data) {
    mkdirSync(dirname(file(path)), { recursive: true });
    writeFileSync(file(path), typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }
  const project = { schemaVersion: 1, id: 'p', title: 'demo', sourceRoot: 'posts',
    episodes: [{ id: 'e', title: 'first', sourcePaths: ['first.md'] }],
    defaults: { width: 1080, height: 1920, targetDurationMs: 1000 } };
  const scene = { id: 'one', purpose: 'demo', screenText: 'demo', narrationText: 'hello', durationMs: 1000,
    transition: 'cut', demonstrationReason: 'example', sourceRefs: [],
    captions: [{ text: 'hello', startMs: 0, endMs: 1000 }],
    visual: { type: 'demo', assetKey: 'slide', slideIndex: 1, status: 'local',
      pptxSha256: hash('deck'), exportSha256: hash('img') } };
  const episode = { id: 'e', schemaVersion: 1, title: 'first', scenes: [scene] };
  const base = '.cache/video-studio/p/e/';
  const relativePath = base + 'slide.png';
  put('posts/first.md', '# First');
  put('video-projects/p/project.json', project);
  put('video-projects/p/episodes/e.json', episode);
  put('video-projects/p/assets.json', { schemaVersion: 1, projectId: 'p', assets: [{
    key: 'slide', kind: 'png', status: 'local', relativePath, driveFileId: null,
    mimeType: 'image/png', sizeBytes: 3, sha256: hash('img'), episodeId: 'e', slideIndex: 1, pptxSha256: hash('deck'),
  }] });
  put(relativePath, 'img');
  put(base + 'old-preview.mp4', 'never upload');
  put(base + 'approval.json', 'never restore');
  put(base + 'preview.json', { digest: hash('old'), kind: 'preview' });
  put(base + 'preview.mp4', 'stale');
  const audio = narrationSpec(project, episode, scene);
  const wav = Buffer.alloc(76);
  wav.write('RIFF'); wav.writeUInt32LE(68, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(32, 40);
  put(audio.relativePath, wav);
  put(audio.metadataPath, { schemaVersion: 1, relativePath: audio.relativePath, inputDigest: audio.inputDigest,
    sha256: hash(wav), durationMs: 1, channels: 1, sampleRateHz: 16000 });
  const store = new MemoryStore();
  const output = [];
  const io = { stdout: { write: s => output.push(s) }, stderr: { write: s => output.push(s) } };
  let connections = 0;
  const run = command => main(command.split(' '), io, { repoRoot, lockRoot: file('locks'), getStore: async () => { connections++; return store; },
    createWorkflow: () => ({ previewEpisode: async () => ({}), renderFinalEpisode: async () => ({}) }) });
  return { run, file, store, base, audio, output, get connections() { return connections; } };
}

test('only explicit Drive commands connect, dry run selects current media and leaves no ledger', async t => {
  const f = fixture(t);
  for (const command of ['project validate p', 'episode preview p e', 'episode render p e --quality final',
    'assets push p e --dry-run']) assert.equal(await f.run(command), 0, f.output.join(''));
  assert.equal(await f.run('assets push p e --unknown'), 2);
  assert.equal(f.connections, 0);
  assert.match(f.output.join(''), /slide\.png/);
  assert.doesNotMatch(f.output.join(''), /old-preview|approval\.json/);
  assert.ok(!existsSync(f.file('video-projects/p/drive/e.json')));
});

test('concurrent push is blocked before Drive access and completion releases the lock', async t => {
  const f = fixture(t);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const upload = f.store.upload.bind(f.store);
  f.store.upload = async options => {
    started.resolve();
    f.store.upload = upload;
    await resume.promise;
    return upload(options);
  };
  const first = f.run('assets push p e');
  await started.promise;
  try {
    await assert.rejects(f.run('assets push p e'), /sync already running/);
    assert.equal(f.connections, 1);
    assert.equal(await f.run('assets push p e --dry-run'), 0);
  } finally {
    resume.resolve();
    await first;
  }
  assert.equal(await f.run('assets push p e'), 0);
  assert.equal(f.store.files.size, 2);
});

test('an interrupted process leaves a recoverable lock', async t => {
  const f = fixture(t);
  const child = spawnSync(process.execPath, ['-e', '']);
  const lock = f.file('locks/drive.lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, child.pid + '-deadbeef'), '');
  assert.equal(await f.run('assets push p e'), 0);
  assert.ok(!existsSync(lock));
});

test('CLI preserves per-file progress, recovers a lost response and restores usable audio without approvals', async t => {
  const f = fixture(t);
  const ledger = f.file('video-projects/p/drive/e.json');
  const upload = f.store.upload.bind(f.store);
  f.store.upload = async options => {
    const result = await upload(options);
    if (f.store.files.size === 2) throw new Error('lost response');
    return result;
  };
  await assert.rejects(f.run('assets push p e'), /lost response/);
  assert.equal(JSON.parse(readFileSync(ledger)).assets.length, 1);
  f.store.upload = upload;
  assert.equal(await f.run('assets push p e'), 0);
  assert.equal(f.store.files.size, 2);
  const synced = readFileSync(ledger, 'utf8');
  assert.equal(JSON.parse(synced).assets.length, 2);
  rmSync(f.file(f.base), { recursive: true });
  assert.equal(await f.run('assets pull p e --dry-run'), 0);
  assert.ok(!existsSync(f.file(f.base)));
  assert.equal(await f.run('assets pull p e'), 0);
  assert.equal(readFileSync(f.file(f.base + 'slide.png'), 'utf8'), 'img');
  assert.equal(JSON.parse(readFileSync(f.file(f.audio.metadataPath))).inputDigest, f.audio.inputDigest);
  assert.ok(!existsSync(f.file(f.base + 'approval.json')));
  assert.equal(await f.run('assets push p e'), 0);
  assert.equal(f.store.files.size, 2);
  assert.equal(readFileSync(ledger, 'utf8'), synced);
});
