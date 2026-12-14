import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEpisodeWorkflow } from '../src/workflow.js';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function makeWave() {
  const sampleRate = 16000;
  const sampleCount = sampleRate;
  const bytes = Buffer.alloc(44 + sampleCount * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8);
  bytes.write('fmt ', 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(sampleCount * 2, 40);
  return bytes;
}

function fixture({ inspect } = {}) {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'video-studio-workflow-'));
  const sourcePath = 'content/posts/demo/part-one.md';
  const sourceAbsolutePath = path.join(repoRoot, sourcePath);
  mkdirSync(path.dirname(sourceAbsolutePath), { recursive: true });
  writeFileSync(sourceAbsolutePath, '## Engineering\nA useful source claim.\n');

  const pngPath = '.cache/video-studio/demo/episode-01/scene.png';
  const pngAbsolutePath = path.join(repoRoot, pngPath);
  mkdirSync(path.dirname(pngAbsolutePath), { recursive: true });
  const png = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png, 0);
  png.write('IHDR', 12);
  png.writeUInt32BE(1080, 16);
  png.writeUInt32BE(1920, 20);
  writeFileSync(pngAbsolutePath, png);

  const project = {
    id: 'demo',
    title: 'Demo project',
    sourceRoot: 'content/posts/demo',
    episodes: [{ id: 'episode-01', sourcePaths: ['part-one.md'] }],
    defaults: { width: 1080, height: 1920, fps: 30 },
  };
  const episode = {
    id: 'episode-01',
    title: 'Episode one',
    scenes: [{
      id: 'scene-01',
      narrationText: 'A narrated scene.',
      durationMs: 1000,
      captions: [{ text: 'A scene.', startMs: 0, endMs: 1000 }],
      visual: {
        type: 'slide', assetKey: 'scene-01', slideIndex: 1,
        pptxSha256: 'a'.repeat(64), exportSha256: hash(png), status: 'ready',
      },
    }],
  };
  const assets = { assets: [{
    key: 'scene-01', kind: 'png', status: 'ready', relativePath: pngPath,
    driveFileId: 'local-fixture', mimeType: 'image/png', sizeBytes: png.length,
    sha256: hash(png), episodeId: episode.id, slideIndex: 1, pptxSha256: 'a'.repeat(64),
  }] };
  let synthesizeCalls = 0;
  const ttsProvider = {
    async synthesize({ outputPath }) {
      synthesizeCalls += 1;
      const absolutePath = path.join(repoRoot, outputPath);
      mkdirSync(path.dirname(absolutePath), { recursive: true });
      const bytes = makeWave();
      writeFileSync(absolutePath, bytes);
      return { outputPath: absolutePath, durationMs: 1000, sampleRateHz: 16000, channels: 1, sha256: hash(bytes) };
    },
  };
  const render = async ({ outputLocation }) => writeFileSync(outputLocation, Buffer.from('fixture mp4'));
  const inspectRender = inspect ?? (() => []);
  const workflow = createEpisodeWorkflow({ repoRoot, ttsProvider, render, inspectRender });
  return {
    repoRoot, project, episode, assets, workflow,
    get synthesizeCalls() { return synthesizeCalls; },
    previewPath: path.join(repoRoot, '.cache/video-studio/demo/episode-01/preview.mp4'),
    previewManifestPath: path.join(repoRoot, '.cache/video-studio/demo/episode-01/preview.json'),
    approvalPath: path.join(repoRoot, '.cache/video-studio/demo/episode-01/approval.json'),
    finalPath: path.join(repoRoot, '.cache/video-studio/demo/episode-01/final.mp4'),
    finalManifestPath: path.join(repoRoot, '.cache/video-studio/demo/episode-01/final.json'),
    sourceAbsolutePath,
    dispose() { rmSync(repoRoot, { recursive: true, force: true }); },
  };
}

async function withFixture(options, operation) {
  const state = fixture(options);
  try {
    await operation(state);
  } finally {
    state.dispose();
  }
}

test('preview reuses local narration cache keyed by narration and voice', async () => {
  await withFixture({}, async (state) => {
    await state.workflow.previewEpisode({ project: state.project, episode: state.episode, assets: state.assets });
    await state.workflow.previewEpisode({ project: state.project, episode: state.episode, assets: state.assets });
    assert.equal(state.synthesizeCalls, 1);
  });
});

test('GIFs must belong to an episode article and match the reviewed bytes before TTS or approval', async () => {
  await withFixture({}, async (state) => {
    const file = path.join(path.dirname(state.sourceAbsolutePath), 'demo.gif');
    const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
    writeFileSync(file, bytes);
    const gif = { path: '../demo/demo.gif', sha256: hash(bytes) };
    state.episode.scenes[0].visual.shots = [{ title: 'Demo', startMs: 0, gif }];
    await assert.rejects(state.workflow.previewEpisode(state), { code: 'GIF_PATH_INVALID' });
    gif.path = 'demo.gif';
    gif.sha256 = '0'.repeat(64);
    await assert.rejects(state.workflow.previewEpisode(state), { code: 'GIF_HASH_MISMATCH' });
    assert.equal(state.synthesizeCalls, 0);
    gif.sha256 = hash(bytes);
    await state.workflow.previewEpisode(state);
    writeFileSync(file, Buffer.concat([bytes, Buffer.from('changed')]));
    await assert.rejects(state.workflow.approveEpisode(state), { code: 'GIF_HASH_MISMATCH' });
    gif.sha256 = hash(readFileSync(file));
    await assert.rejects(state.workflow.approveEpisode(state), { code: 'PREVIEW_STALE' });
  });
});

test('preview sidecar is created only after QC passes', async () => {
  await withFixture({ inspect: () => [{ code: 'VIDEO_CODEC_INVALID', field: 'render.video', message: 'Bad codec' }] }, async (state) => {
    await assert.rejects(
      state.workflow.previewEpisode({ project: state.project, episode: state.episode, assets: state.assets }),
      (error) => error.code === 'PREVIEW_QC_FAILED',
    );
    assert.equal(existsSync(state.previewManifestPath), false);
    assert.equal(existsSync(state.previewPath), false);
  });
});

test('approval rejects a missing preview before synthesizing narration', async () => {
  await withFixture({}, async (state) => {
    await assert.rejects(
      state.workflow.approveEpisode({ project: state.project, episode: state.episode, assets: state.assets }),
      (error) => error.code === 'PREVIEW_REQUIRED',
    );
    assert.equal(state.synthesizeCalls, 0);
    assert.equal(existsSync(path.join(state.repoRoot, '.cache/video-studio/demo/episode-01/audio')), false);
  });
});

test('final render rejects a missing preview before synthesizing narration', async () => {
  await withFixture({}, async (state) => {
    await assert.rejects(
      state.workflow.renderFinalEpisode({ project: state.project, episode: state.episode, assets: state.assets }),
      (error) => error.code === 'PREVIEW_REQUIRED',
    );
    assert.equal(state.synthesizeCalls, 0);
    assert.equal(existsSync(path.join(state.repoRoot, '.cache/video-studio/demo/episode-01/audio')), false);
  });
});

test('approval requires a current QC-passing preview', async () => {
  await withFixture({}, async (state) => {
    await assert.rejects(
      state.workflow.approveEpisode({ project: state.project, episode: state.episode, assets: state.assets }),
      (error) => error.code === 'PREVIEW_REQUIRED',
    );
    await state.workflow.previewEpisode({ project: state.project, episode: state.episode, assets: state.assets });
    const record = await state.workflow.approveEpisode({ project: state.project, episode: state.episode, assets: state.assets, reviewer: 'author' });
    assert.equal(record.digest, JSON.parse(readFileSync(state.previewManifestPath, 'utf8')).digest);
    assert.equal(record.reviewer, 'author');
  });
});

test('approval rejects a preview after its source digest changes', async () => {
  await withFixture({}, async (state) => {
    await state.workflow.previewEpisode({ project: state.project, episode: state.episode, assets: state.assets });
    writeFileSync(state.sourceAbsolutePath, '## Engineering\nChanged source claim.\n');
    await assert.rejects(
      state.workflow.approveEpisode({ project: state.project, episode: state.episode, assets: state.assets }),
      (error) => error.code === 'PREVIEW_STALE',
    );
  });
});

test('final QC failure removes the output and does not write final artifact metadata', async () => {
  await withFixture({ inspect: ({ mode }) => mode === 'final'
    ? [{ code: 'AUDIO_PEAK_TOO_HIGH', field: 'render.audio', message: 'Peak exceeded' }]
    : [] }, async (state) => {
    const request = { project: state.project, episode: state.episode, assets: state.assets };
    await state.workflow.previewEpisode(request);
    await state.workflow.approveEpisode({ ...request, reviewer: 'author' });
    await assert.rejects(
      state.workflow.renderFinalEpisode(request),
      (error) => error.code === 'FINAL_QC_FAILED',
    );
    assert.equal(existsSync(state.finalPath), false);
    assert.equal(existsSync(state.finalManifestPath), false);
  });
});
