import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { renderEpisode } from '../../src/render/renderer.js';

function sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function png(width, height) {
  const bytes = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 4, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function wave() {
  const dataSize = 320;
  const bytes = Buffer.alloc(44 + dataSize);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(dataSize, 40);
  return bytes;
}

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'video-studio-render-'));
  const cache = path.join(root, '.cache/video-studio/demo/episode-01');
  mkdirSync(cache, { recursive: true });
  const pptxBytes = Buffer.from('pptx fixture');
  const pptxPath = path.join(cache, 'episode.pptx');
  writeFileSync(pptxPath, pptxBytes);
  const images = ['scene-01.png', 'scene-02.png'].map((name, index) => {
    const bytes = png(108, 192);
    const filePath = path.join(cache, name);
    writeFileSync(filePath, bytes);
    return {
      key: `episode-01-scene-0${index + 1}`,
      kind: 'png', status: 'ready', relativePath: `.cache/video-studio/demo/episode-01/${name}`,
      driveFileId: `fixture-${index}`, mimeType: 'image/png', sizeBytes: bytes.length,
      sha256: sha(bytes), episodeId: 'episode-01', slideIndex: index + 1, pptxSha256: sha(pptxBytes),
    };
  });
  const audioBySceneId = {};
  for (const id of ['scene-01', 'scene-02']) {
    const bytes = wave();
    const filePath = path.join(cache, `${id}.wav`);
    writeFileSync(filePath, bytes);
    audioBySceneId[id] = { outputPath: filePath, sha256: sha(bytes), durationMs: 10 };
  }
  const episode = {
    id: 'episode-01', title: 'Episode', scenes: ['scene-01', 'scene-02'].map((id, index) => ({
      id, durationMs: 1000, narrationText: `Narration ${id}`, screenText: `Screen ${id}`, transition: 'cut',
      visual: { type: 'slide', assetKey: `episode-01-scene-0${index + 1}`, status: 'ready', slideIndex: index + 1, pptxSha256: sha(pptxBytes), exportSha256: sha(png(108, 192)) },
      captions: [{ text: `Caption ${id}`, startMs: 0, endMs: 1000 }], sourceRefs: [],
    })),
  };
  const project = { id: 'demo', defaults: { width: 108, height: 192, fps: 30 } };
  const assets = { schemaVersion: 1, projectId: 'demo', assets: [
    { key: 'episode-01-pptx', kind: 'pptx', status: 'ready', relativePath: '.cache/video-studio/demo/episode-01/episode.pptx', driveFileId: 'fixture-pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', sizeBytes: pptxBytes.length, sha256: sha(pptxBytes), episodeId: 'episode-01', slideIndex: 1, pptxSha256: sha(pptxBytes) },
    ...images,
  ] };
  return { root, repoRoot: root, cache, project, episode, assets, audioBySceneId };
}

test('renderEpisode resolves assets by scene IDs and returns the rendered video checksum', async () => {
  const state = fixture();
  try {
    const outputPath = path.join(state.cache, 'candidate.mp4');
    const result = await renderEpisode({
      ...state, outputPath, mode: 'preview',
      render: async ({ timeline, sceneMedia, outputLocation }) => {
        assert.deepEqual(timeline.scenes.map(({ sceneId }) => sceneId), ['scene-01', 'scene-02']);
        assert.deepEqual(sceneMedia.map(({ sceneId }) => sceneId), ['scene-01', 'scene-02']);
        writeFileSync(outputLocation, Buffer.from('synthetic mp4 bytes'));
      },
    });
    assert.equal(result.outputPath, outputPath);
    assert.equal(result.durationMs, 2000);
    assert.equal(result.width, 108);
    assert.equal(result.height, 192);
    assert.equal(result.sha256, sha(readFileSync(outputPath)));
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('renderEpisode rejects planned or stale PNG exports before invoking the renderer', async () => {
  const state = fixture();
  try {
    let calls = 0;
    state.assets.assets.find(({ kind }) => kind === 'png').status = 'planned';
    await assert.rejects(renderEpisode({
      ...state, outputPath: path.join(state.cache, 'candidate.mp4'), mode: 'preview',
      render: async () => { calls += 1; },
    }), (error) => error.code === 'MEDIA_NOT_READY' && /scene-01/.test(error.message));
    assert.equal(calls, 0);

    state.assets.assets.find(({ kind }) => kind === 'png').status = 'ready';
    state.episode.scenes[0].visual.exportSha256 = 'f'.repeat(64);
    await assert.rejects(renderEpisode({
      ...state, outputPath: path.join(state.cache, 'candidate.mp4'), mode: 'preview',
      render: async () => { calls += 1; },
    }), (error) => error.code === 'STALE_PNG_EXPORT');
    assert.equal(calls, 0);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('renderEpisode rejects corrupt media and a failed renderer leaves no candidate output', async () => {
  const state = fixture();
  try {
    const image = path.join(state.root, state.assets.assets.find(({ kind }) => kind === 'png').relativePath);
    writeFileSync(image, 'not a PNG');
    await assert.rejects(renderEpisode({
      ...state, outputPath: path.join(state.cache, 'corrupt.mp4'), mode: 'preview', render: async () => {},
    }), (error) => error.code === 'PNG_INVALID');

    writeFileSync(image, png(108, 192));
    const outputPath = path.join(state.cache, 'failed.mp4');
    await assert.rejects(renderEpisode({
      ...state, outputPath, mode: 'final',
      render: async ({ outputLocation }) => {
        writeFileSync(outputLocation, 'partial');
        throw new Error('Remotion worker exited 1');
      },
    }), (error) => error.code === 'RENDER_FAILED' && /Remotion worker/.test(error.message));
    assert.equal(existsSync(outputPath), false);
    assert.deepEqual((await import('node:fs')).readdirSync(state.cache).filter((name) => name.endsWith('.partial.mp4')), []);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('renderEpisode rejects missing or damaged scene audio before starting a render', async () => {
  const state = fixture();
  try {
    state.audioBySceneId['scene-02'].outputPath = path.join(state.cache, 'missing.wav');
    await assert.rejects(renderEpisode({
      ...state, outputPath: path.join(state.cache, 'missing-audio.mp4'), mode: 'preview', render: async () => {},
    }), (error) => error.code === 'AUDIO_FILE_NOT_FOUND');
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});
